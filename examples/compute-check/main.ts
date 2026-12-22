// GPU check of compute passes (zorzajs/compute). A particle update runs on the GPU and, over the same initial
// bytes, on the CPU in f32 (particles.ts); buffers are read back and compared after 1, 60 and 600 steps. A second pass
// that reads the particles writes point records, which a line set draws without a copy through the CPU, and a third
// places one mark from a live parameter. Then writes, the GPU time, the frame capture and memory owners of the devtools,
// and what createCompute refuses and releases. ?backend=webgl2 checks what WebGL 2 does: refusal, 'skip' and the CPU
// function. ?timing=1 adds preliminary timings for 1k, 10k and 100k particles. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/compute-check/index.html --frames 3

import { createEngine, type Engine, type Scene } from '../../src/index.ts';
import { createCompute, type Compute, type ComputeDesc, type ComputeView } from '../../src/compute/index.ts';
import { createFrameDebugger, inspectMemory } from '../../src/devtools/index.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { initialParticles, PARTICLE, UPDATE_WGSL, updateCpu, updatePass } from './particles.ts';

const W = 640, H = 320, COUNT = 4096;
const URL_PARAMS = new URLSearchParams(location.search);
const BACKEND = URL_PARAMS.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const DT = Math.fround(1 / 60), GRAVITY = Math.fround(-9.81), RESTITUTION = Math.fround(0.6);
const RECORD: ComputeDesc['buffers'][number]['fields'] = { position: 'vec3f', color: 'vec4f' };
const FIELDS = ['position', 'velocity', 'life'] as const;

/**
 * Largest absolute difference from the CPU allowed after each step count. WGSL lets a driver fuse a multiplication
 * and the addition after it into one rounding, which the CPU side cannot do, so the last bits may differ and add up.
 */
const TOLERANCE: Readonly<Record<number, number>> = { 1: 1e-6, 60: 2e-5, 600: 5e-5 };

const PLOT = `fn compute(c: ComputeIn) {
  let p = particles[c.index];
  dots[c.index].position = p.position;
  dots[c.index].color = vec4f(0.0, 1.0, 0.0, 1.0);
}`;
const MARK = `fn compute(c: ComputeIn) {
  marks[c.index].position = c.params.at;
  marks[c.index].color = vec4f(1.0, 0.0, 0.0, 1.0);
}`;

/** The passes, the reader listed before its writer. `compat` picks what WebGL 2 does with them. */
function computeDesc(count: number, compat: 'cpu' | 'skip' | 'refuse'): ComputeDesc {
  return {
    buffers: [
      { name: 'particles', fields: PARTICLE, count, data: initialParticles(count) },
      { name: 'dots', fields: RECORD, count },
      { name: 'marks', fields: RECORD, count: 1 },
    ],
    passes: [
      {
        name: 'plot', buffers: { particles: 'read', dots: 'read-write' }, wgsl: PLOT,
        compat: compat !== 'cpu' ? compat : (c) => {
          const p = c.buffers.particles, d = c.buffers.dots;
          for (let i = 0; i < c.count; i++) {
            for (let k = 0; k < 3; k++) d.f32[i * d.stride + k] = p.f32[i * p.stride + k];
            d.f32.set([0, 1, 0, 1], i * d.stride + d.offsets.color);
          }
        },
      },
      {
        name: 'step', buffers: { particles: 'read-write' }, wgsl: UPDATE_WGSL,
        params: { dt: 'f32', gravity: 'f32', restitution: 'f32' }, values: { dt: DT, gravity: GRAVITY, restitution: RESTITUTION },
        compat: compat === 'cpu' ? updatePass : compat,
      },
      {
        name: 'mark', buffers: { marks: 'read-write' }, wgsl: MARK, params: { at: 'vec3f' }, values: { at: [-2, 0, 0] },
        compat: compat !== 'cpu' ? compat : (c) => {
          const m = c.buffers.marks;
          m.f32.set(c.params.at, 0);
          m.f32[m.offsets.color] = 1; m.f32[m.offsets.color + 3] = 1;
        },
      },
    ],
  };
}

/** The CPU reference: its own copy of the initial bytes in the buffer's layout. */
function reference(compute: Compute, count: number): ComputeView {
  const layout = compute.layout('particles');
  const stride = layout.stride / 4, data = new ArrayBuffer(layout.stride * count);
  const f32 = new Float32Array(data), u32 = new Uint32Array(data);
  const offsets = Object.fromEntries(Object.entries(layout.fields).map(([name, f]) => [name, f.offset / 4]));
  const initial = initialParticles(count);
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) {
      f32[i * stride + offsets.position + k] = initial.position[i * 3 + k];
      f32[i * stride + offsets.velocity + k] = initial.velocity[i * 3 + k];
    }
    f32[i * stride + offsets.life] = initial.life[i];
    u32[i * stride + offsets.seed] = initial.seed[i];
  }
  return { count, stride, f32, u32, i32: new Int32Array(data), offsets };
}

/** The largest difference per field, how many words differ at all and how many generator states. */
function compare(gpu: ArrayBuffer, cpu: ComputeView): { max: number; differing: number; seeds: number; worst: string } {
  const f32 = new Float32Array(gpu), u32 = new Uint32Array(gpu);
  let max = 0, differing = 0, seeds = 0, worst = '';
  for (let i = 0; i < cpu.count; i++) {
    const o = i * cpu.stride;
    if (u32[o + cpu.offsets.seed] !== cpu.u32[o + cpu.offsets.seed]) seeds++;
    for (const field of FIELDS) {
      for (let k = 0; k < (field === 'life' ? 1 : 3); k++) {
        const at = o + cpu.offsets[field] + k, d = Math.abs(f32[at] - cpu.f32[at]);
        if (u32[at] !== cpu.u32[at]) differing++;
        if (d > max) { max = d; worst = `${field}[${k}] of ${i}`; }
      }
    }
  }
  return { max, differing, seeds, worst };
}

/** Red and green pixels, and the mean column of the red ones. */
function colours(pixels: Uint8ClampedArray): { red: number; green: number; redColumn: number } {
  let red = 0, green = 0, column = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i] - Math.max(pixels[i + 1], pixels[i + 2]) > 80) { red++; column += (i / 4) % W; }
    else if (pixels[i + 1] - Math.max(pixels[i], pixels[i + 2]) > 80) green++;
  }
  return { red, green, redColumn: red === 0 ? -1 : column / red };
}

async function rejection(make: () => Promise<unknown>): Promise<string> {
  try { await make(); return ''; } catch (e) { return e instanceof Error ? e.message : String(e); }
}

/** Preliminary wall-clock cost of one step, GPU (submits and one final readback) against the CPU function. */
async function timings(engine: Engine): Promise<void> {
  const rows: Record<string, string> = {};
  for (const count of [1000, 10_000, 100_000]) {
    const scene = await engine.createScene({ meshes: [], materials: [{ unlit: true }] }, { lines: true });
    const compute = await createCompute(scene, computeDesc(count, 'cpu'));
    const steps = 200, cpu = reference(compute, count);
    const onCpu = (): number => {
      const start = performance.now();
      for (let i = 0; i < steps; i++) updateCpu(cpu, count, DT, GRAVITY, RESTITUTION);
      return (performance.now() - start) / steps;
    };
    const onGpu = async (): Promise<number> => {
      const start = performance.now();
      for (let i = 0; i < steps; i++) compute.run('step');
      await compute.read('marks');
      return (performance.now() - start) / steps;
    };
    onCpu();
    if (BACKEND === 'webgpu') await onGpu();
    rows[count] = BACKEND === 'webgpu' ? `cpu ${onCpu().toFixed(4)} ms, gpu ${(await onGpu()).toFixed(4)} ms` : `cpu ${onCpu().toFixed(4)} ms`;
    scene.destroy();
  }
  harness.stats.preliminaryTimings = rows;
}

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const inspector = inspectMemory();
  const engine = await createEngine(canvas, { backend: BACKEND, fixedDt: 1 / 60 });
  const debug = createFrameDebugger(engine);
  engine.post.dither = 0;
  const content = { meshes: [], materials: [{ unlit: true }] };
  const camera = engine.createCamera({ projection: 'orthographic', height: 6 });
  lookAt(camera, 0, 1, 8, 0, 1, 0);
  let now = 0;

  const make = async (desc: ComputeDesc): Promise<{ scene: Scene; compute: Compute }> => {
    const scene = await engine.createScene(content, { lines: true });
    return { scene, compute: await createCompute(scene, desc) };
  };
  if (BACKEND === 'webgl2') {
    const plain = await engine.createScene(content, { lines: true });
    const refused = await rejection(() => createCompute(plain, computeDesc(16, 'refuse')));
    check('refuse: createCompute names the pass', /compute pass plot: WebGL 2 has no compute/.test(refused), { refused });
    // A refusal leaves the scene free for another description.
    const skipped = await createCompute(plain, computeDesc(16, 'skip'));
    const before = new Uint32Array(await skipped.read('particles'));
    engine.frame(plain, camera, now += 16);
    const after = new Uint32Array(await skipped.read('particles'));
    check('skip: the passes leave the data', before.every((v, i) => v === after[i]), { words: after.length });
    plain.destroy();
  }

  // Buffers come back to the byte.
  (await engine.createScene(content, { lines: true })).destroy();
  const bytes = engine.stats.bufferBytes;

  const scene = await engine.createScene(content, { lines: true });
  // After a frame: a load step all the same, so nothing counts as late.
  engine.frame(scene, camera, now += 16);
  const compute = await createCompute(scene, computeDesc(COUNT, 'cpu'));
  const dots = compute.lines('dots', { size: 3 });
  const marks = compute.lines('marks', { size: 16 });
  const cpu = reference(compute, COUNT), fused = reference(compute, COUNT);
  let done = 0, updated = 0;
  const measured: Record<string, string> = {};
  for (const steps of [1, 60, 600]) {
    // The first step is the frame's; the others are explicit calls.
    if (done === 0) { engine.frame(scene, camera, now += 16); done = 1; }
    for (; done < steps; done++) compute.run('step');
    for (; updated < done; updated++) {
      updateCpu(cpu, COUNT, DT, GRAVITY, RESTITUTION);
      updateCpu(fused, COUNT, DT, GRAVITY, RESTITUTION, true);
    }
    const bytes = await compute.read('particles'), result = compare(bytes, cpu);
    // Informational: 0 here says the whole difference above is fused multiply-adds.
    measured[`${steps} with fused multiply-add`] = `${compare(bytes, fused).differing} words differ`;
    measured[steps] = `max ${result.max.toExponential(2)} (${result.worst}), ${result.differing} words differ, ${result.seeds} seeds differ`;
    const limit = BACKEND === 'webgl2' ? 0 : TOLERANCE[steps];
    check(`${steps} step(s) match the CPU`, result.max <= limit && result.seeds === 0, { max: result.max, limit, differing: result.differing, seeds: result.seeds });
  }
  harness.stats.comparison = measured;
  const respawned = new Uint32Array(await compute.read('particles'));
  const initialSeeds = initialParticles(COUNT).seed;
  let changed = 0;
  for (let i = 0; i < COUNT; i++) if (respawned[i * cpu.stride + cpu.offsets.seed] !== initialSeeds[i]) changed++;
  check('particles lived and started again', changed > COUNT / 2, { changed });

  // The line set draws what the pass wrote: the plot pass runs in the frame, after the step it reads.
  marks.visible = false;
  engine.frame(scene, camera, now += 16);
  const plotted = colours(readCanvas(canvas));
  check('the particles are drawn from the buffer', plotted.green > 2000, { green: plotted.green });
  const states = new Float32Array(await compute.read('particles')), records = new Float32Array(await compute.read('dots'));
  let apart = 0;
  for (let i = 0; i < COUNT; i++) for (let k = 0; k < 3; k++) if (states[i * 8 + k] !== records[i * 8 + k]) apart++;
  check('the reader ran after the writer, whatever the list said', apart === 0, { apart });

  dots.visible = false;
  marks.visible = true;
  engine.frame(scene, camera, now += 16);
  const left = colours(readCanvas(canvas));
  compute.pass('mark').params.at = [2, 0, 0];
  engine.frame(scene, camera, now += 16);
  const right = colours(readCanvas(canvas));
  // 6 m over 320 rows: 2 m are 106.7 columns from the middle.
  check('a live parameter moves the mark', left.red > 100 && Math.abs(left.redColumn - 213.3) < 4 && Math.abs(right.redColumn - 426.7) < 4,
    { pixels: left.red, left: left.redColumn, right: right.redColumn });
  dots.visible = true;
  engine.frame(scene, camera, now += 16);
  check('nothing compiled late', engine.stats.lateCompiles === 0, { late: engine.stats.lateCompiles });

  // A reset: the initial particles written back, by field, then two records from element 1 as bytes.
  const initial = initialParticles(COUNT);
  compute.write('particles', initial);
  const reset = compare(await compute.read('particles'), reference(compute, COUNT));
  check('write by fields resets the buffer', reset.differing === 0 && reset.seeds === 0, { differing: reset.differing });
  compute.write('dots', new Float32Array([7, 8, 9, 0, 1, 1, 1, 1, 4, 5, 6, 0, 1, 1, 1, 1]), 1);
  const written = new Float32Array(await compute.read('dots'));
  check('write bytes lands at its element', written[8] === 7 && written[18] === 6, { at1: written[8], at2: written[18] });

  const captured = debug.capture(() => engine.frame(scene, camera, now += 16)).recording;
  const passes = captured.passes.filter((p) => p.type === 'compute').map((p) => `${p.label}: ${p.operations.join(', ')}`);
  // WebGL 2 has no passes of its own to list, and holds the buffers as typed arrays: only its line sets are GPU memory.
  if (BACKEND === 'webgpu') check('a frame capture names each pass', ['compute step', 'compute plot', 'compute mark'].every((n) => passes.some((p) => p.startsWith(`${n}:`))), { passes: passes.join('; ') });
  const owned = inspector.snapshot().resources.filter((r) => r.label.startsWith('compute '));
  check('the memory inspector gives the buffers to the scene', owned.length >= (BACKEND === 'webgpu' ? 6 : 4) && owned.every((r) => /^scene \d+$/.test(r.owner)),
    { resources: owned.map((r) => `${r.owner}: ${r.label}`).join('; ') });
  if (BACKEND === 'webgpu' && compute.gpu !== null) {
    const gpu = compute.gpu;
    for (let i = 0; i < 30; i++) { engine.frame(scene, camera, now += 16); await new Promise(requestAnimationFrame); }
    harness.stats.computeGpu = { spanMs: gpu.spanMs, samples: gpu.samples, passMs: { ...gpu.passMs } };
    check('the passes are timed', gpu.samples > 10 && gpu.spanMs > 0 && gpu.passMs.step > 0, { samples: gpu.samples, spanMs: gpu.spanMs, step: gpu.passMs.step });
  } else check('no GPU time without timestamps', compute.gpu === null, {});

  const again = await rejection(() => createCompute(scene, computeDesc(16, 'cpu')));
  check('a second createCompute is refused', /already has compute passes/.test(again), { again });
  compute.remove();
  compute.remove();
  engine.frame(scene, camera, now += 16);
  const removed = await rejection(async () => compute.run('step'));
  check('remove: the handle refuses, the line sets are gone', /were removed/.test(removed) && colours(readCanvas(canvas)).green === 0, { removed });
  const second = await createCompute(scene, computeDesc(COUNT, 'cpu'));
  engine.frame(scene, camera, now += 16);
  second.lines('dots');
  // Destroyed with its passes still in place.
  scene.destroy();
  check('the buffers are released', engine.stats.bufferBytes === bytes, { before: bytes, after: engine.stats.bufferBytes });

  const gone = await engine.createScene(content, { lines: true });
  const pending = rejection(() => createCompute(gone, computeDesc(16, 'cpu')));
  gone.destroy();
  const during = await pending;
  check('a scene destroyed while it loads', /destroyed while the compute passes were prepared/.test(during), { during });
  const late = await rejection(() => createCompute(gone, computeDesc(16, 'cpu')));
  check('a destroyed scene is refused', /the scene was destroyed/.test(late), { late });
  check('nothing is left of either', engine.stats.bufferBytes === bytes, { before: bytes, after: engine.stats.bufferBytes });

  if (BACKEND === 'webgpu') {
    const broken = await engine.createScene(content);
    const refused = await rejection(() => createCompute(broken, {
      buffers: [{ name: 'a', fields: { v: 'f32' }, count: 1 }], passes: [{ name: 'bad', buffers: { a: 'read-write' }, wgsl: 'fn compute(c: ComputeIn) {\n  a[c.index].v = 1u;\n}' }],
    }));
    broken.destroy();
    check('a WGSL error names the pass and the line', /compute pass bad: WebGPU refuses it: 2:/.test(refused), { refused });
  }
  if (URL_PARAMS.get('timing') === '1') await timings(engine);

  // A picture to look at.
  debug.detach();
  const { scene: shown, compute: show } = await make(computeDesc(COUNT, 'cpu'));
  show.lines('dots', { size: 3 });
  show.lines('marks', { size: 16 });
  finishChecks();
  const tick = (): void => { engine.frame(shown, camera, now += 16); harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
