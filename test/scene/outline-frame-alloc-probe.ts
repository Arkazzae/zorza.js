// Run by outline.test.ts in a process of its own: steady frames of an outlined selection (an object, and a static whose
// hidden parts are told apart) on one backend's fake (the argument: webgpu or webgl2), its per-frame calls made inert.
// As test/render/screen-effects-alloc-probe.ts measures a screen chain: the smallest of several windows, against the
// same scene without a selection.
import assert from 'node:assert/strict';
import { GCProfiler, getHeapStatistics } from 'node:v8';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine } from '../../src/index.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const backend = process.argv[2] as 'webgpu' | 'webgl2';
const gc = (globalThis as unknown as { gc: () => void }).gc;
const noop = (): void => {};
performance.now = () => 0;

/** The same scene without and with a selection, each with a mover, and a frame loop for each. */
async function scenes(engine: Engine) {
  engine.post.directOutput = false;
  const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
  const camera = engine.createCamera();
  lookAt(camera, 0, 1, 5, 0, 0, 0);
  let now = 0;
  const loop = async (outlined: boolean) => {
    const scene = await engine.createScene(
      { materials: [{ name: 'white', unlit: true }], meshes: [{ ...panel, pick: true }], statics: [{ mesh: 0, position: [2, 0, 0] }] },
      { keepMergedSources: true },
    );
    const mover = scene.add(0, { position: [0, 0, 0] });
    if (outlined) {
      const set = (await createOutline(scene)).createSet();
      set.add(mover);
      set.add({ staticIndex: 0 });
    }
    return (frames: number): void => {
      for (let n = 0; n < frames; n++) { mover.position.set(n & 1, 0, 0); engine.frame(scene, camera, now += 16); }
    };
  };
  return { plain: await loop(false), outlined: await loop(true) };
}

// V8 settles the frame loop late on the WebGPU fake: tens of thousands of frames, so there are many windows.
const FRAMES = 2_000, WINDOWS = 40;

/** Bytes a frame of the smallest of the windows without a full collection. */
function smallest(run: (frames: number) => void): { least: number; rates: number[] } {
  gc(); gc();
  run(1);
  const profiler = new GCProfiler(), rates: number[] = [];
  for (let w = 0; w < WINDOWS; w++) {
    profiler.start();
    const before = getHeapStatistics().used_heap_size;
    run(FRAMES);
    const after = getHeapStatistics().used_heap_size;
    let freed = 0, full = false;
    for (const c of profiler.stop()?.statistics ?? []) {
      freed += c.beforeGC.heapStatistics.usedHeapSize - c.afterGC.heapStatistics.usedHeapSize;
      full ||= c.gcType !== 'Scavenge' && c.gcType !== 'MinorMarkSweep';
    }
    const rate = (after - before + freed) / FRAMES;
    if (!full && rate >= 0) rates.push(rate);
  }
  assert.ok(rates.length >= 3, `only ${rates.length} clean windows`);
  return { least: Math.min(...rates), rates };
}

let plain: (frames: number) => void, outlined: (frames: number) => void;
/** Draws of one frame of each loop, counted before the calls go inert. */
let draws: { plain: number; outlined: number };
/** Bind groups made after the loops were warm (WebGPU). */
let made = 0;

if (backend === 'webgpu') {
  const fake = installFakeWebGpu({ timestamps: false, width: 96, height: 64 });
  const engine = await createEngine(fake.canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: (m) => { throw new Error(m); } });
  ({ plain, outlined } = await scenes(engine));
  plain(16); outlined(16);
  const device = fake.device() as unknown as Record<string, unknown> & { queue: Record<string, unknown> };
  let count = 0;
  const draw = (): void => { count++; };
  const pass = { setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop, draw, drawIndexed: draw, setViewport: noop,
    setScissorRect: noop, setBlendConstant: noop, setStencilReference: noop, executeBundles: noop, end: noop };
  const commands = {};
  const encoder = { beginRenderPass: () => pass, copyBufferToBuffer: noop, copyTextureToTexture: noop, copyTextureToBuffer: noop, resolveQuerySet: noop,
    finish: () => commands };
  device.createCommandEncoder = () => encoder;
  device.createBindGroup = () => { made++; return {}; };
  device.queue.submit = noop; device.queue.writeBuffer = noop; device.queue.writeTexture = noop;
  const view = {}, texture = { createView: () => view };
  (fake.canvas.getContext('webgpu') as unknown as Record<string, unknown>).getCurrentTexture = () => texture;
  const counted = (run: (frames: number) => void): number => { run(2); count = 0; run(1); return count; };
  draws = { plain: counted(plain), outlined: counted(outlined) };
  made = 0;
} else {
  const options = { backend, tier: 'low', fixedDt: 1 / 60, onError: (m: string) => { throw new Error(m); } } as const;
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  // These programs have no custom vertex hooks. Real GL returns null for the absent uniform.
  const getUniformLocation = fake.gl.getUniformLocation;
  fake.gl.getUniformLocation = (program, name) => name === 'shadowHook' ? null : getUniformLocation(program, name);
  const recording = await createEngine(new FakeCanvas(fake.gl, 96, 64).canvas, options);
  const first = await scenes(recording);
  first.plain(16); first.outlined(16);
  fake.calls.length = 0;
  first.plain(2);
  let mark = fake.calls.length;
  first.plain(1);
  const plainDraws = fake.calls.slice(mark).filter((c) => String(c[0]).startsWith('draw')).length;
  first.outlined(2);
  mark = fake.calls.length;
  first.outlined(1);
  draws = { plain: plainDraws, outlined: fake.calls.slice(mark).filter((c) => String(c[0]).startsWith('draw')).length };
  const names = new Set(fake.calls.map((c) => c[0]));
  recording.destroy();
  // The warmed context copied without its recording proxy, then every call a frame makes made inert.
  const gl = Object.defineProperties({} as WebGL2RenderingContext, Object.getOwnPropertyDescriptors(fake.gl));
  const engine = await createEngine(new FakeCanvas(gl, 96, 64).canvas, options);
  ({ plain, outlined } = await scenes(engine));
  plain(16); outlined(16);
  for (const name of names) {
    assert.doesNotMatch(name, /^(create|compile|link|delete|get|check)/);
    Object.defineProperty(gl, name, { value: noop });
  }
}

assert.ok(draws.outlined > draws.plain, `the outline draws: ${draws.outlined} draws a frame against ${draws.plain}`);
// Both loops run in turn before the measurement: the frame loop is one piece of code, and V8 compiles it for both.
for (let k = 0; k < 3; k++) { plain(4 * FRAMES); outlined(4 * FRAMES); }
const without = smallest(plain).least, { least, rates } = smallest(outlined);
console.log(JSON.stringify({ backend, draws, plain: without, outlined: least }));
assert.ok(least < without + 8, `${backend}: the outlined frame allocates ${least.toFixed(2)} B, the plain one ${without.toFixed(2)} B (windows: ${rates.map((r) => r.toFixed(1)).join(', ')})`);
assert.equal(made, 0, 'bind groups made in steady frames');
