// Run by screen-effects-alloc.test.ts in a process of its own: steady frames of one screen effect chain (the second
// argument: fxaa, smaa or blur) on one backend's fake (the first: webgpu or webgl2), its per-frame calls made inert.
// Several windows are measured and the smallest compared with the limit: a window where V8 recompiles something shows
// bytes the settled loop does not allocate. The same scene without the chain shows that the chain draws.
import assert from 'node:assert/strict';
import { GCProfiler, getHeapStatistics } from 'node:v8';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type ScreenPassDesc } from '../../src/index.ts';
import { antialias, motionBlur } from '../../src/screen-effects/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const [backend, chain] = process.argv.slice(2) as ['webgpu' | 'webgl2', 'fxaa' | 'smaa' | 'blur'];
const gc = (globalThis as unknown as { gc: () => void }).gc;
const noop = (): void => {};
performance.now = () => 0;

/** The two scenes of a case in `engine`, each with a mover, and a frame loop for one of them. */
async function scenes(engine: Engine) {
  engine.post.taa = chain === 'blur';
  // The scene without a chain draws the same way the chain's scene does: into a scene colour, then the output pass.
  engine.post.directOutput = false;
  const content = {
    materials: [{ name: 'white', unlit: true }],
    meshes: [buildMesh({ name: 'triangle', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] })],
  };
  const screen: ScreenPassDesc[] = chain === 'blur' ? motionBlur() : antialias({ method: chain });
  const camera = engine.createCamera();
  lookAt(camera, 0, 1, 5, 0, 0, 0);
  let now = 0;
  const loop = async (options: { screen?: ScreenPassDesc[] }) => {
    const scene = await engine.createScene(content, options);
    const mover = scene.add(0, { position: [0, 0, 0] });
    return (frames: number): void => {
      for (let n = 0; n < frames; n++) { mover.position.set(n & 1, 0, 0); engine.frame(scene, camera, now += 16); }
    };
  };
  return { plain: await loop({}), filtered: await loop({ screen }) };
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

let plain: (frames: number) => void, filtered: (frames: number) => void;
/** Draws of one frame of each loop, counted before the calls go inert. */
let draws: { plain: number; filtered: number };
/** Bind groups made after the loops were warm (WebGPU). */
let made = 0;

if (backend === 'webgpu') {
  const fake = installFakeWebGpu({ timestamps: false, width: 96, height: 64 });
  const engine = await createEngine(fake.canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: (m) => { throw new Error(m); } });
  ({ plain, filtered } = await scenes(engine));
  plain(16); filtered(16);
  const device = fake.device() as unknown as Record<string, unknown> & { queue: Record<string, unknown> };
  let count = 0;
  const draw = (): void => { count++; };
  const pass = { setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop, draw, drawIndexed: draw, setViewport: noop,
    setScissorRect: noop, setBlendConstant: noop, executeBundles: noop, end: noop };
  const commands = {};
  const encoder = { beginRenderPass: () => pass, copyBufferToBuffer: noop, copyTextureToTexture: noop, copyTextureToBuffer: noop, resolveQuerySet: noop,
    finish: () => commands };
  device.createCommandEncoder = () => encoder;
  device.createBindGroup = () => { made++; return {}; };
  device.queue.submit = noop; device.queue.writeBuffer = noop; device.queue.writeTexture = noop;
  const view = {}, texture = { createView: () => view };
  (fake.canvas.getContext('webgpu') as unknown as Record<string, unknown>).getCurrentTexture = () => texture;
  const counted = (run: (frames: number) => void): number => { run(2); count = 0; run(1); return count; };
  draws = { plain: counted(plain), filtered: counted(filtered) };
  made = 0;
} else {
  const options = { backend, tier: 'low', fixedDt: 1 / 60, onError: (m: string) => { throw new Error(m); } } as const;
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  // These programs have no custom vertex hooks. Real GL returns null for the absent uniform.
  const getUniformLocation = fake.gl.getUniformLocation;
  fake.gl.getUniformLocation = (program, name) => name === 'shadowHook' ? null : getUniformLocation(program, name);
  const recording = await createEngine(new FakeCanvas(fake.gl, 96, 64).canvas, options);
  const first = await scenes(recording);
  first.plain(16); first.filtered(16);
  fake.calls.length = 0;
  first.plain(2);
  let mark = fake.calls.length;
  first.plain(1);
  const plainDraws = fake.calls.slice(mark).filter((c) => String(c[0]).startsWith('draw')).length;
  first.filtered(2);
  mark = fake.calls.length;
  first.filtered(1);
  draws = { plain: plainDraws, filtered: fake.calls.slice(mark).filter((c) => String(c[0]).startsWith('draw')).length };
  const names = new Set(fake.calls.map((c) => c[0]));
  recording.destroy();
  // The warmed context copied without its recording proxy, then every call a frame makes made inert.
  const gl = Object.defineProperties({} as WebGL2RenderingContext, Object.getOwnPropertyDescriptors(fake.gl));
  const engine = await createEngine(new FakeCanvas(gl, 96, 64).canvas, options);
  ({ plain, filtered } = await scenes(engine));
  plain(16); filtered(16);
  for (const name of names) {
    assert.doesNotMatch(name, /^(create|compile|link|delete|get|check)/);
    Object.defineProperty(gl, name, { value: noop });
  }
}

assert.ok(draws.filtered > draws.plain, `the chain draws: ${draws.filtered} draws a frame against ${draws.plain}`);
// Both loops run in turn before the measurement: the frame loop is one piece of code, and V8 compiles it for both.
for (let k = 0; k < 3; k++) { plain(4 * FRAMES); filtered(4 * FRAMES); }
const { least, rates } = smallest(filtered);
// What the frame allocates without a chain, on these fakes: nothing on WebGPU, 48 B with the temporal resolve on
// (renderFrame, sampled), and 16 B on WebGL 2. The limit leaves 8 B over that.
const limit = backend === 'webgl2' ? 24 : chain === 'blur' ? 56 : 8;
console.log(JSON.stringify({ backend, chain, draws, smallest: least, limit }));
assert.ok(least < limit, `${backend} ${chain}: ${least.toFixed(2)} B/frame, limit ${limit} (windows: ${rates.map((r) => r.toFixed(1)).join(', ')})`);
assert.equal(made, 0, 'bind groups made in steady frames');
