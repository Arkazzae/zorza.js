// GPU check of the WGSL ray queries (shaders/ray-query.wgsl.ts) against the TypeScript traversal they transliterate
// (src/gi/trace/traverse.ts): a million seeded rays on two scenes, closest and any hit, the hard rays, deterministic
// shadow, leak and stack fixtures, instance moves, and rays per second of both. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/gpu-rays-check/index.html --mode plain --frames 5 --timeout 300
// `--url-params "rays=100000"` shortens it. With `backend=webgl2` it checks the refusal. A failed check sets
// __zorza.error.

import { createGpuRays, type GpuRays, type TraceScene } from '../../src/gi/rays.ts';
import { STACK_SIZE } from '../../src/gi/trace/layout.ts';
import { check, fail, finishChecks, harness } from '../lifecycle/harness.ts';
import { compare, expected, type Comparison } from './compare.ts';
import { fixtures } from './fixtures.ts';
import { buildScene, DESCRIPTIONS, hardRays, uniformRays, type Description } from './scenes.ts';
import type { WorkerJob, WorkerResult } from './worker.ts';

const params = new URLSearchParams(location.search);
const RAYS = Number(params.get('rays') ?? 1_000_000);
const HARD_RAYS = Math.round(RAYS / 10);

const round = (v: number): number => Math.round(v * 1000) / 1000;

async function refusal(): Promise<void> {
  const gl = document.createElement('canvas').getContext('webgl2');
  let message = '';
  try {
    await createGpuRays(gl as unknown as GPUDevice, buildScene(DESCRIPTIONS.interior()));
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  check('WebGL 2 is refused with a message that says why', /WebGPU device.*WebGL 2/.test(message), { message });
}

async function inWorker(job: WorkerJob): Promise<WorkerResult> {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise<WorkerResult>((resolve, reject) => {
      worker.onmessage = event => resolve(event.data as WorkerResult);
      worker.onerror = event => reject(new Error(event.message || 'the worker failed to start'));
      worker.postMessage(job);
    });
  } finally {
    worker.terminate();
  }
}

/** Submissions timed together, so the wait for the queue to report back is a small part of the time. */
const SUBMITS = 16;

/** Rays per second of the compute pass alone: the median of five rounds of SUBMITS batches, after one warm-up. */
async function gpuRate(device: GPUDevice, host: GpuRays, rays: Float32Array, any: boolean): Promise<number> {
  const count = rays.length / 8;
  const rayBuffer = device.createBuffer({ size: rays.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const hitBuffer = device.createBuffer({ size: count * 32, usage: GPUBufferUsage.STORAGE });
  device.queue.writeBuffer(rayBuffer, 0, rays as Float32Array<ArrayBuffer>);
  const times: number[] = [];
  for (let i = 0; i < 6; i++) {
    await device.queue.onSubmittedWorkDone();
    const batches = Array.from({ length: SUBMITS }, () => {
      const encoder = device.createCommandEncoder();
      host.encode(encoder, rayBuffer, hitBuffer, count, { any, originFront: !any });
      return encoder.finish();
    });
    const start = performance.now();
    for (const batch of batches) device.queue.submit([batch]);
    await device.queue.onSubmittedWorkDone();
    if (i > 0) times.push((performance.now() - start) / SUBMITS);
  }
  rayBuffer.destroy();
  hitBuffer.destroy();
  times.sort((a, b) => a - b);
  return count / times[2] * 1000;
}

const summary = (c: Comparison): Record<string, unknown> => ({ ...c, agreement: Math.floor(c.agreement * 1e7) / 1e5 });

async function scenes(device: GPUDevice): Promise<void> {
  const report: Record<string, unknown> = {};
  harness.stats.scenes = report;
  for (const [name, describe] of Object.entries(DESCRIPTIONS)) {
    const description: Description = describe();
    const scene = buildScene(description), host = await createGpuRays(device, scene);
    const entry: Record<string, unknown> = {
      instances: scene.instanceCount, triangles: scene.triangleWords.length / 12,
    };
    report[name] = entry;
    const main = uniformRays(description, RAYS, 1), hard = hardRays(description, HARD_RAYS, 2);
    // Origins anywhere in the box, inside the crates too, where their bottoms and the floor tie.
    const anywhere = description.solids ? uniformRays(description, HARD_RAYS, 4, true) : null;
    const sets: [string, Float32Array][] = [['uniform', main], ['hard', hard]];
    if (anywhere) sets.push(['anywhere', anywhere]);
    for (const [set, rays] of sets) {
      for (const any of [false, true]) {
        const start = performance.now();
        const hits = await host.trace(rays, { any, originFront: !any });
        const roundTrip = performance.now() - start;
        const truth = expected(scene, rays, any);
        const c = compare(scene, rays, truth, hits.words, hits.floats, any);
        const label = `${name}, ${set}, ${any ? 'any hit' : 'closest'}`;
        entry[`${set} ${any ? 'any' : 'closest'}`] = { ...summary(c), uploadAndReadbackMs: round(roundTrip) };
        const unexplained = c.classes.unexplained ?? 0;
        check(`${label}: no unexplained mismatch`, unexplained === 0, { unexplained, examples: JSON.stringify(c.examples) });
        check(`${label}: sides agree, grazing rays aside`, c.sideUnexplained === 0, { sideUnexplained: c.sideUnexplained });
        if (set === 'uniform') check(`${label}: 99.9% agreement`, c.agreement >= 0.999, { agreement: c.agreement });
      }
    }
    for (const any of [false, true]) {
      const gpu = await gpuRate(device, host, main, any);
      const worker = await inWorker({ scene: name, rays: main, any });
      const typescript = RAYS / worker.milliseconds * 1000;
      entry[`rays per second, ${any ? 'any' : 'closest'}`] = {
        gpuMillion: round(gpu / 1e6), oneWorkerMillion: round(typescript / 1e6), ratio: round(gpu / typescript),
      };
    }
    await moves(scene, host, description, entry);
    host.destroy();
  }
}

/** Moves a third of the instances: only they and the top tree go up, and the queries see the new poses. */
async function moves(scene: TraceScene, host: GpuRays, description: Description, entry: Record<string, unknown>): Promise<void> {
  const idle = host.update();
  description.instances.forEach((instance, i) => {
    if (i % 3 === 1) scene.setTransform(i, [instance.position[0] + 0.5, instance.position[1] + 0.25, instance.position[2] - 0.5], instance.rotation, instance.scale);
  });
  const bytes = host.update(), all = scene.instanceCount * 64 + (scene.nodes.length - scene.topRoot * 8) * 4;
  const rays = uniformRays(description, Math.min(RAYS, 100_000), 3);
  const hits = await host.trace(rays, { originFront: true });
  const c = compare(scene, rays, expected(scene, rays, false), hits.words, hits.floats, false);
  entry.moved = { idleBytes: idle, bytes, everythingWouldBe: all, ...summary(c) };
  check(`${description.name}, after a move: nothing is uploaded when nothing moved`, idle === 0, { idle });
  check(`${description.name}, after a move: less than the whole top level goes up`, bytes > 0 && bytes <= all, { bytes, all });
  check(`${description.name}, after a move: agreement`, c.agreement >= 0.999 && !c.classes.unexplained, { agreement: c.agreement });
}

/** The fixtures: the same answer, the same side, and on the same trees the same nodes visited and triangles tested. */
async function exact(device: GPUDevice): Promise<void> {
  const report: Record<string, unknown> = {};
  harness.stats.fixtures = report;
  let deepest = 0;
  for (const fixture of fixtures()) {
    const { name, scene, rays, any, sealed, ties } = fixture;
    const host = await createGpuRays(device, scene, { stats: true });
    const hits = await host.trace(rays, { any, originFront: !any });
    const truth = expected(scene, rays, any, true);
    const count = rays.length / 8;
    let differ = 0, tied = 0, misses = 0, truthMisses = 0, blocker = 0, visits = 0, tests = 0, worst = 0, stack = 0;
    for (let i = 0; i < count; i++) {
      const at = i * 8, instance = hits.words[at + 3] | 0, record = hits.words[at + 4];
      if (instance < 0) misses++;
      if (truth.instance[i] < 0) truthMisses++;
      if ((instance < 0) !== (truth.instance[i] < 0)) differ++;
      else if (instance >= 0 && !any && (instance !== truth.instance[i] || record !== truth.record[i] || hits.words[at + 6] !== truth.front[i])) {
        if (ties) tied++;
        else differ++;
      }
      else if (instance >= 0 && any && (instance !== truth.instance[i] || record !== truth.record[i])) blocker++;
      if (instance >= 0 && !any) worst = Math.max(worst, Math.abs(hits.floats[at] - truth.distance[i]) / Math.max(1, truth.distance[i]));
      if (hits.stats![i * 4] !== truth.work![i * 2]) visits++;
      if (hits.stats![i * 4 + 1] !== truth.work![i * 2 + 1]) tests++;
      stack = Math.max(stack, hits.stats![i * 4 + 2]);
    }
    deepest = Math.max(deepest, stack);
    report[name] = { rays: count, differ, tied, misses, truthMisses, otherBlocker: blocker, visitsDiffer: visits, testsDiffer: tests, stack, worstDistance: worst };
    check(`${name}: the answers of TypeScript`, differ === 0 && worst < 1e-5, { differ, worst });
    // Where surfaces tie, the order of the pops follows the winner, so only untied traversals visit alike.
    if (!ties) check(`${name}: the same nodes visited and triangles tested`, visits === 0 && tests === 0, { visits, tests });
    if (sealed) check(`${name}: no ray leaks`, misses === 0 && truthMisses === 0, { misses, truthMisses });
    host.destroy();
  }
  harness.stats.deepestStack = deepest;
  check('the deepest stack stays within its bound and the deep trees use most of it', deepest > 40 && deepest <= STACK_SIZE, { deepest, bound: STACK_SIZE });
}

async function main(): Promise<void> {
  if (params.get('backend') === 'webgl2') {
    harness.stats.backend = 'webgl2';
    await refusal();
  } else {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('no WebGPU adapter');
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxBufferSize: adapter.limits.maxBufferSize, maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      },
    });
    const errors: string[] = [];
    device.addEventListener('uncapturederror', event => errors.push((event as GPUUncapturedErrorEvent).error.message));
    harness.stats.backend = 'webgpu';
    harness.stats.adapter = `${adapter.info.vendor} ${adapter.info.architecture} ${adapter.info.description}`;
    await exact(device);
    await scenes(device);
    check('no GPU errors', errors.length === 0, { errors: errors.join('; ') });
    device.destroy();
  }
  document.getElementById('report')!.textContent = JSON.stringify(harness.stats, null, 1);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void main().catch(error => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
