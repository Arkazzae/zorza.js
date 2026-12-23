// GPU check of createGpuDiffuseGi (zorzajs/gi/gpu) against the CPU producer and the worker producer of zorzajs/gi:
// probe fields, relocation and bounces on the GI room, probes on surfaces, a closed shell for leaks, setters against a
// fresh bake and both fields drawn by the engine. With `part=throughput` it times the sweeps against worker pools. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/gi-probe-check/index.html --mode origin --frames 5 --timeout 300
// With `backend=webgl2` the engine draws on WebGL 2; where that browser gives no WebGPU adapter beside WebGL 2, it
// draws the CPU field. A failed check sets __zorza.error.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { PROBE_FIELD_FLOATS, PROBE_RESULT_VECTORS, PathProbeStruct } from '../../src/gi/path/probe-records.ts';
import {
  createDiffuseGi, createWorkerDiffuseGi, type DiffuseGiGrid, type DiffuseGiOptions,
} from '../../src/gi/index.ts';
import { createGpuDiffuseGi, type GpuDiffuseGi } from '../../src/gi/gpu.ts';
import { check, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { corner, room, shell } from './room.ts';

const round = (v: number): number => Number(v.toPrecision(4));
const SKY = [0.2, 0.3, 0.45];

/** RMS and largest difference over the reference's RMS and largest value. */
function difference(a: Float32Array, b: Float32Array): { rms: number; max: number } {
  let sum = 0, scale = 0, worst = 0, top = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
    scale += b[i] * b[i];
    worst = Math.max(worst, Math.abs(d));
    top = Math.max(top, Math.abs(b[i]));
  }
  return { rms: round(Math.sqrt(sum / (scale || 1))), max: round(worst / (top || 1)) };
}

function compare(gpu: DiffuseGiGrid, cpu: DiffuseGiGrid): Record<string, number> {
  const probes = cpu.visibility.length / 12;
  let moved = 0, offsets = 0, invalid = 0;
  for (let p = 0; p < probes; p++) {
    if ([0, 1, 2].some(a => cpu.offsets![p * 3 + a] !== 0)) moved++;
    if ([0, 1, 2].some(a => cpu.offsets![p * 3 + a] !== gpu.offsets![p * 3 + a])) offsets++;
    if ((gpu.visibility[p * 12 + 1] === 0) !== (cpu.visibility[p * 12 + 1] === 0)) invalid++;
  }
  const field = difference(gpu.irradiance, cpu.irradiance), depth = difference(gpu.visibility, cpu.visibility);
  return { probes, moved, differingOffsets: offsets, differingValidity: invalid,
    irradianceRms: field.rms, irradianceMax: field.max, visibilityRms: depth.rms, visibilityMax: depth.max };
}

async function fields(device: GPUDevice): Promise<void> {
  for (const bounces of [0, 2]) {
    const options: DiffuseGiOptions = { ...room(192), sky: SKY, bounces };
    const cpu = createDiffuseGi(options).bake();
    const producer = await createGpuDiffuseGi(device, options);
    const gpu = await producer.bake();
    const result = compare(gpu, cpu);
    harness.stats[`room${bounces}`] = result;
    check(`the room's field matches the CPU producer, ${bounces} bounces`, result.irradianceRms < 0.01
      && result.visibilityRms < 0.01 && result.differingOffsets <= result.probes * 0.01
      && result.differingValidity <= result.probes * 0.01 && producer.pendingProbes === 0, result);
    producer.destroy();
  }
}

/** The field at several ray counts: the two producers trace the same directions, so they converge alike. */
async function rayCounts(device: GPUDevice): Promise<void> {
  const rows: Record<string, number>[] = [];
  for (const rays of [16, 64, 256, 1024]) {
    const options = { ...room(rays), sky: SKY, bounces: 1 };
    const producer = await createGpuDiffuseGi(device, options);
    const gpu = await producer.bake(), cpu = createDiffuseGi(options).bake();
    const reference = createDiffuseGi({ ...options, raysPerProbe: 1024 }).bake();
    rows.push({ rays, againstCpu: difference(gpu.irradiance, cpu.irradiance).rms,
      gpuAgainst1024: difference(gpu.irradiance, reference.irradiance).rms,
      cpuAgainst1024: difference(cpu.irradiance, reference.irradiance).rms });
    producer.destroy();
  }
  harness.stats.rayCounts = rows;
  check('the field converges with the ray count as the CPU producer\'s does',
    rows.every(r => r.againstCpu < 0.01 && Math.abs(r.gpuAgainst1024 - r.cpuAgainst1024) < 0.01), { rows: JSON.stringify(rows) });
}

/** Probes on faces, edges and corners, against the CPU producer and for light through the walls. */
async function surfaces(device: GPUDevice): Promise<void> {
  for (const bounces of [0, 2]) {
    const sun = { ...corner(256), bounces };
    const lamp = { kind: 'point' as const, position: [0.3, 0.9, 0.2], intensity: 2 };
    const options = { ...sun, lights: [...sun.lights, lamp] };
    const producer = await createGpuDiffuseGi(device, options);
    const grid = await producer.bake(), cpu = createDiffuseGi(options).bake();
    const result: Record<string, number> = { ...compare(grid, cpu), brightest: round(cpu.irradiance.reduce((a, b) => Math.max(a, b))) };
    harness.stats[`surfaces${bounces}`] = result;
    check(`probes on surfaces match the CPU producer, ${bounces} bounces`, result.brightest > 0.01
      && result.irradianceRms < 0.01 && result.irradianceMax < 0.01 && result.visibilityRms < 0.01, result);
    producer.setLight(1, { ...lamp, intensity: 0 });
    const dark = (await producer.bake()).irradiance.reduce((a, b) => Math.max(a, b));
    check(`no sun passes the walls a probe lies on, ${bounces} bounces`, dark === 0, { brightest: dark });
    producer.destroy();
  }
}

/** Probes inside a closed shell under a bright sky and sun: any light they hold came through a crack. */
async function leaks(device: GPUDevice): Promise<void> {
  const options = shell(1024);
  const count = (grid: DiffuseGiGrid): { litValues: number; max: number } => {
    let lit = 0, max = 0;
    for (const v of grid.irradiance) {
      if (v !== 0) lit++;
      max = Math.max(max, v);
    }
    return { litValues: lit, max: round(max) };
  };
  const producer = await createGpuDiffuseGi(device, options);
  const gpu = count(await producer.bake()), cpu = count(createDiffuseGi(options).bake());
  producer.destroy();
  harness.stats.leaks = `${JSON.stringify({ primaryRaysPerSweep: 512 * 1024, sweeps: 3, gpu, cpu })}`;
  // The sky is 100 and a lobe holds about 500 rays: one leaked ray would show as about 0.2.
  check('a closed shell stays dark', gpu.max < 0.01, { litValues: gpu.litValues, max: gpu.max, cpuMax: cpu.max });
}

async function drain(producer: GpuDiffuseGi, budget: number): Promise<number> {
  let updates = 0;
  do {
    producer.update(budget);
    updates++;
    await producer.settle();
  } while (producer.pendingProbes > 0 && updates < 100_000);
  return updates;
}

/** Changes made through the setters, published in budgeted batches, against a fresh bake of the changed scene. */
async function setters(device: GPUDevice): Promise<void> {
  const before: DiffuseGiOptions = { ...room(128), sky: SKY, bounces: 1 };
  const after = { ...room(128, true), sky: [0.5, 0.2, 0.1], bounces: 1 };
  after.meshes[1] = { ...after.meshes[1], emission: [0.3, 0.1, 0] };
  const producer = await createGpuDiffuseGi(device, before);
  await producer.bake();
  producer.setLight(0, after.lights[0]);
  after.meshes.forEach((mesh, i) => producer.setMeshTransform(i, mesh.position!));
  producer.setSky(after.sky!);
  producer.setMeshEmission(1, [0.3, 0.1, 0]);
  const updates = await drain(producer, 64);
  const result: Record<string, number> = { updates, ...compare(producer.grid, createDiffuseGi(after).bake()) };
  harness.stats.setters = result;
  check('budgeted updates after changes reach the changed scene\'s field',
    producer.pendingProbes === 0 && result.irradianceRms < 0.01 && result.visibilityRms < 0.01, result);
  // A light that changes every update must not starve any probe.
  let published = 0;
  const seen = new Set<number>();
  for (let frame = 0; frame < 40; frame++) {
    producer.setLight(0, { ...after.lights[0], intensity: 20 + frame });
    const update = producer.update(64);
    for (let p = update.start; p < update.start + update.count; p++) seen.add(p);
    published += update.count;
    await producer.settle();
  }
  const probes = producer.grid.visibility.length / 12;
  check('a light that changes every frame starves no probe', seen.size === probes, { probes, seen: seen.size, published });
  producer.destroy();
  let refused = false;
  try {
    producer.update(8);
  } catch {
    refused = true;
  }
  check('a destroyed producer refuses updates', refused, { refused });
}

const median = (values: readonly number[]): number => round([...values].sort((a, b) => a - b)[values.length >> 1]);

/** Rays of one sweep that traces everything, primary and shadow: what a producer's first bake reports. */
function sweepRays(options: DiffuseGiOptions): number {
  const producer = createDiffuseGi(options);
  let rays = 0, update;
  do {
    update = producer.update(512);
    rays += update.rays;
  } while (!update.complete);
  return rays;
}

// Grids of the throughput measurement: the GI room's own, then larger ones. `size=i` measures one of them.
const FIELDS = [
  { size: [13, 6, 9], rays: 192 }, { size: [24, 12, 14], rays: 256 }, { size: [16, 16, 16], rays: 1024 },
] as const;
// One more pose change than the producer keeps: a probe then knows nothing about its cached hits and traces them all.
const FORGET = 17;

/**
 * The same sweep on the GPU and on 1, 2 and 4 workers running the CPU producer, at equal work: every mesh changes pose
 * more often than the producer remembers, so the workers trace every ray, as the GPU does. The rays they report are
 * checked against a fresh bake's. A sweep after a change of light alone is timed beside it: there the workers replay
 * their cached primary hits and the GPU does not.
 */
async function throughput(device: GPUDevice, fields: readonly (typeof FIELDS)[number][]): Promise<void> {
  const rows: Record<string, number>[] = [];
  for (const { size, rays } of fields) {
    const options = { ...room(rays), size, sky: SKY };
    const probes = size[0] * size[1] * size[2], allRays = sweepRays(options);
    const producer = await createGpuDiffuseGi(device, options);
    await producer.bake();
    const pools = await Promise.all([1, 2, 4].map(async count => {
      const ports = Array.from({ length: count },
        () => new Worker(new URL('../../src/gi/worker.ts', import.meta.url), { type: 'module' }));
      const pool = createWorkerDiffuseGi(options, ports);
      await pool.bake();
      pool.update(probes);
      return { count, ports, pool, light: [] as number[], full: [] as number[], traced: [] as number[] };
    }));
    type Target = Pick<GpuDiffuseGi, 'setLight' | 'setMeshTransform'>;
    const changes: Record<'light' | 'full', (target: Target, round: number) => void> = {
      light: (target, round) => target.setLight(0, { ...options.lights[0], intensity: 30 + round % 2 }),
      full: (target, round) => options.meshes.forEach((mesh, i) => {
        const p = mesh.position!;
        for (let k = FORGET - 1; k >= 0; k--) target.setMeshTransform(i, [p[0] + (k + round % 2) * 1e-6, p[1], p[2]]);
      }),
    };
    const gpu = { light: [] as number[], full: [] as number[] };
    // Rounds alternate between the GPU and each pool, so a change of load falls on all of them; round 1 warms up.
    for (let i = 1; i <= 8; i++) {
      for (const kind of ['light', 'full'] as const) {
        changes[kind](producer, i);
        let start = performance.now();
        await drain(producer, probes);
        if (i > 1) gpu[kind].push(performance.now() - start);
        for (const entry of pools) {
          changes[kind](entry.pool, i);
          start = performance.now();
          await entry.pool.settle();
          if (i > 1) entry[kind].push(performance.now() - start);
          const traced = entry.pool.update(probes).rays;
          if (kind === 'full') entry.traced.push(traced);
        }
      }
    }
    // One update of 32 probes after a light change, from the call that submits it to the one that publishes it.
    const batch: number[] = [];
    for (let i = 0; i < 21; i++) {
      producer.setLight(0, { ...options.lights[0], intensity: 30 + i % 2 });
      const start = performance.now();
      producer.update(32);
      await producer.settle();
      producer.update(0);
      batch.push(performance.now() - start);
    }
    producer.destroy();
    for (const entry of pools) {
      entry.pool.dispose();
      entry.ports.forEach(port => port.terminate());
      rows.push({ probes, rays, workers: entry.count, sweepRays: allRays,
        workerRaysOverSweep: round(median(entry.traced) / allRays),
        gpuMs: median(gpu.full), gpuBestMs: round(Math.min(...gpu.full)), workerMs: median(entry.full),
        workerBestMs: round(Math.min(...entry.full)), ratio: round(median(entry.full) / median(gpu.full)),
        bestAgainstBest: round(Math.min(...entry.full) / Math.min(...gpu.full)),
        gpuLightMs: median(gpu.light), workerLightMs: median(entry.light),
        lightRatio: round(median(entry.light) / median(gpu.light)), batchOf32Ms: median(batch),
        uploadBytesPer32: 32 * 8 * 4 + PathProbeStruct.size, readbackBytesPer32: 32 * PROBE_RESULT_VECTORS * 16,
        bounceUploadBytesPerGeneration: probes * PROBE_FIELD_FLOATS * 4, gridBytes: probes * (18 + 12 + 3) * 4 });
    }
  }
  harness.stats.throughput = rows;
  check('the workers traced every ray of the sweep', rows.every(r => Math.abs(r.workerRaysOverSweep - 1) < 0.01),
    { rows: JSON.stringify(rows.map(r => [r.probes, r.workers, r.workerRaysOverSweep])) });
  check('at equal work the GPU is at least 10 times faster than one worker, on every field',
    rows.filter(r => r.workers === 1).every(r => r.ratio >= 10),
    { rows: JSON.stringify(rows.map(r => [r.probes, r.rays, r.workers, r.ratio, r.lightRatio])) });
}

/** Loads each producer's field into a scene and reads the picture back. */
/** Draws both fields; without a device, which only a WebGL 2 page may lack, the CPU field alone. */
async function render(device: GPUDevice | null, backend: 'webgpu' | 'webgl2'): Promise<void> {
  const options = { ...room(192), sky: SKY, bounces: 2 };
  const producer = device ? await createGpuDiffuseGi(device, options) : null;
  const gpu = producer && await producer.bake(), cpu = createDiffuseGi(options).bake();
  const canvas = document.createElement('canvas');
  canvas.width = 480; canvas.height = 300;
  canvas.style.cssText = 'width:480px;height:300px';
  document.body.prepend(canvas);
  const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60, onError: fail });
  engine.post.autoExposure = false;
  engine.post.taa = false;
  engine.post.dither = 0;
  const camera = engine.createCamera({ position: [0.5, 1.6, 8], target: [0, 0.6, 0] });
  const scene = await engine.createScene({
    meshes: options.meshes.map((m, i) => buildMesh({ positions: Array.from(m.positions), indices: Array.from(m.indices), name: `part-${i}`, material: i })),
    materials: options.meshes.map(m => ({ color: Array.from(m.albedo!) as [number, number, number], metallic: 0, roughness: 0.9 })),
    statics: options.meshes.map((m, mesh) => ({ mesh, position: Array.from(m.position!) as [number, number, number] })),
    lights: [],
  }, { ambient: { intensity: 0 }, irradianceGrid: cpu });
  scene.envIntensity = 0;
  const draw = (grid: DiffuseGiGrid): Uint8ClampedArray => {
    scene.updateIrradianceGrid({ irradiance: grid.irradiance, visibility: grid.visibility, offsets: grid.offsets });
    engine.frame(scene, camera, 16);
    engine.frame(scene, camera, 33);
    return readCanvas(canvas);
  };
  const one = draw(cpu), two = gpu ? draw(gpu) : one;
  let total = 0, lit = 0;
  for (let i = 0; i < one.length; i += 4) {
    for (let c = 0; c < 3; c++) total += Math.abs(one[i + c] - two[i + c]);
    if (two[i] + two[i + 1] + two[i + 2] > 30) lit++;
  }
  const measured = { meanDifference: round(total / (one.length / 4 * 3)), litPixels: lit };
  harness.stats.render = measured;
  check(producer ? 'the GPU field loads and lights the scene like the CPU field' : 'the CPU field loads and lights the scene',
    measured.meanDifference < 0.5 && lit > 2000, measured);
  producer?.destroy();
}

async function run(): Promise<void> {
  const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  {
    const gl = document.createElement('canvas').getContext('webgl2');
    let message = '';
    try {
      await createGpuDiffuseGi(gl as never, room(64));
    } catch (error) {
      message = String(error);
    }
    check('a WebGL 2 context is refused by name', message.includes('createGpuDiffuseGi needs a WebGPU device'), { message });
  }
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter && backend === 'webgl2') {
    harness.stats.backend = backend;
    harness.stats.adapter = 'no WebGPU adapter: the CPU field alone';
    return render(null, backend);
  }
  if (!adapter) return fail('no WebGPU adapter');
  const device = await adapter.requestDevice();
  let errors = 0;
  device.addEventListener('uncapturederror', event => {
    errors++;
    console.error((event as GPUUncapturedErrorEvent).error.message);
  });
  harness.stats.backend = backend;
  harness.stats.adapter = `${adapter.info.vendor} ${adapter.info.architecture} ${adapter.info.description}`;
  // With backend=webgl2 the engine draws the GPU field on WebGL 2; the rays still run on WebGPU. The timings are a part
  // of their own (part=throughput), run with the card to themselves.
  const params = new URLSearchParams(location.search);
  if (params.get('part') === 'throughput') {
    const one = params.get('size');
    await throughput(device, one === null ? FIELDS : [FIELDS[Number(one)]]);
  } else await render(device, backend);
  if (params.get('part') !== 'throughput' && backend === 'webgpu') {
    await fields(device);
    await rayCounts(device);
    await surfaces(device);
    await leaks(device);
    await setters(device);
  }
  await device.queue.onSubmittedWorkDone();
  check('no GPU errors', errors === 0, { errors });
}

try {
  await run();
} catch (error) {
  fail(error instanceof Error ? error.stack ?? error.message : String(error));
}
document.getElementById('report')!.textContent = JSON.stringify(harness.stats, null, 1);
finishChecks();
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);
