// Run by upscale-alloc.test.ts on fake WebGPU with inert per-frame calls. The plain case moves an instance beside a
// static at half scale with no temporal resolve or occlusion. The others exercise native TAA and temporal upscaling.
// Compare the smallest steady window to keep a late V8 recompilation out of the result.
import assert from 'node:assert/strict';
import { GCProfiler, getHeapStatistics } from 'node:v8';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { installFakeWebGpu } from './fakes.ts';

const kind = process.argv[2] as 'plain' | 'taa' | 'upscale';
const gc = (globalThis as unknown as { gc: () => void }).gc;
const noop = (): void => {};
performance.now = () => 0;

const fake = installFakeWebGpu({ timestamps: false, width: 96, height: 64 });
const engine = await createEngine(fake.canvas, { tier: 'high', msaa: 1, fixedDt: 1 / 60, onError: (m) => { throw new Error(m); } });
Object.assign(engine.post, kind === 'taa' ? { taa: true } : { renderScale: 0.5 });
const scene = await engine.createScene({
  statics: kind === 'plain' ? [{ mesh: 0, position: [1, 0, -3], merge: false }] : [],
  materials: [{ name: 'white', unlit: true }],
  meshes: [buildMesh({ name: 'triangle', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] })],
});
const upscaler = kind === 'upscale' ? await createUpscaler(scene) : null;
const mover = scene.add(0, { position: [0, 0, 0] });
const camera = engine.createCamera();
lookAt(camera, 0, 1, 5, 0, 0, 0);
let now = 0;
const run = (frames: number): void => {
  for (let n = 0; n < frames; n++) { mover.position.set(n & 1, 0, 0); engine.frame(scene, camera, now += 16); }
};
run(16);
assert.equal(upscaler?.active ?? false, kind === 'upscale');
if (kind === 'plain') {
  assert.equal(engine.stats.taa.historyFrames, 0);
  assert.ok(engine.stats.staticDraws > 0 && engine.stats.dynamicDraws > 0);
}

const device = fake.device() as unknown as Record<string, unknown> & { queue: Record<string, unknown> };
const pass = { setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop, draw: noop, drawIndexed: noop, setViewport: noop,
  setScissorRect: noop, setBlendConstant: noop, executeBundles: noop, dispatchWorkgroups: noop, end: noop };
const commands = {};
const encoder = { beginRenderPass: () => pass, beginComputePass: () => pass, copyBufferToBuffer: noop, copyTextureToTexture: noop,
  copyTextureToBuffer: noop, resolveQuerySet: noop, finish: () => commands };
let made = 0;
device.createCommandEncoder = () => encoder;
device.createBindGroup = () => { made++; return {}; };
device.queue.submit = noop; device.queue.writeBuffer = noop; device.queue.writeTexture = noop;
const view = {}, texture = { createView: () => view };
(fake.canvas.getContext('webgpu') as unknown as Record<string, unknown>).getCurrentTexture = () => texture;

// V8 settles the frame loop late on the WebGPU fake: tens of thousands of frames, so there are many windows.
const FRAMES = 2_000, WINDOWS = 40;
for (let k = 0; k < 3; k++) run(4 * FRAMES);
made = 0;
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
const least = Math.min(...rates);
// The temporal resolve's own frame allocates 48 B here (renderFrame), and the upscaler may add nothing to it.
const limit = kind === 'plain' ? 8 : 56;
if (kind === 'plain') assert.ok(rates.some((n, i) => n < limit && rates[i + 1] < limit), 'two quiet windows for the ordinary frame');
console.log(JSON.stringify({ kind, smallest: least, limit }));
assert.ok(least < limit, `${kind}: ${least.toFixed(2)} B/frame, limit ${limit} (windows: ${rates.map((r) => r.toFixed(1)).join(', ')})`);
assert.equal(made, 0, 'bind groups made in steady frames');
