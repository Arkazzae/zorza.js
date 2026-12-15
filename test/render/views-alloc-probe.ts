// Measures steady temporal view frames on the fake WebGPU, its per-frame calls made inert, against the same views
// without the resolve: each view's resolve, depth copy and previous-pose copy must allocate nothing (review finding 9).
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { measureFrameAllocations, sampleAllocations } from '../support/frame-allocations.ts';
import { installFakeWebGpu } from './fakes.ts';

const fake = installFakeWebGpu({ timestamps: false, width: 96, height: 64 });
const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high', fixedDt: 1 / 60, onError: (m) => { throw new Error(m); } });
const triangle = buildMesh({ name: 'triangle', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
const scene = await engine.createScene({
  textures: [{ usage: 'baseColor', target: { width: 64, height: 32 } }],
  meshes: [triangle], materials: [{ unlit: true }, { unlit: true, baseColorTexture: 0 }],
});
const mover = scene.spawn(0, { visibility: 1 });
scene.spawn(0, { visibility: 2, materials: [1] });
const portal = engine.createCamera(), camera = engine.createCamera();
lookAt(portal, 0, 0, 4, 0, 0, 0); lookAt(camera, 0, 1, 5, 0, 0, 0);
const views = await engine.prepareViews(scene, [
  { camera: portal, destination: 0, mask: 1, temporalScale: 0.5 },
  { camera, mask: 2, temporalScale: 1 },
]);
const plain = await engine.prepareViews(scene, [{ camera: portal, destination: 0, mask: 1 }, { camera, mask: 2 }]);
let now = 0;
// Move every frame using integer arguments. Boxing a fractional argument before the caller inlines setPosition
// can add 14 B/frame to the first measurement alone, enough to conceal a boxed scale in the temporal resolve.
const draw = (list: typeof views) => (frames: number): void => {
  for (let n = 0; n < frames; n++) { scene.setPosition(mover, n & 1, 0, 0); engine.frameViews(scene, list, now += 16); }
};
draw(plain)(16);
draw(views)(16);
assert.ok(views.temporal(0)!.historyFrames > 8 && views.temporal(1)!.historyFrames > 8, 'both views resolve');

// The device's per-frame calls answer fixed objects and record nothing, so only the engine's own code is measured.
const device = fake.device() as unknown as Record<string, unknown> & { queue: Record<string, unknown> };
const noop = (): void => {};
const pass = { setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop, draw: noop, drawIndexed: noop, setViewport: noop,
  setScissorRect: noop, setBlendConstant: noop, executeBundles: noop, end: noop };
const commands = {};
const encoder = { beginRenderPass: () => pass, copyBufferToBuffer: noop, copyTextureToTexture: noop, copyTextureToBuffer: noop, resolveQuerySet: noop,
  finish: () => commands };
let made = 0;
device.createCommandEncoder = () => encoder;
device.createBindGroup = () => { made++; return {}; };
device.queue.submit = noop; device.queue.writeBuffer = noop; device.queue.writeTexture = noop;
const view = {}, texture = { createView: () => view };
(fake.canvas.getContext('webgpu') as unknown as Record<string, unknown>).getCurrentTexture = () => texture;
performance.now = () => 0;

// The same two views without the resolve set the bar: what a view's frame allocates is not the temporal views' work.
const options = { frames: 2_000, settleMs: 15_000 };
// Train the same draw callbacks for both lists before taking either measurement. A late compile on the first
// list can otherwise inflate the relative allowance or interrupt the exact allocation sample.
const drawPlain = draw(plain), drawTemporal = draw(views);
drawPlain(8 * options.frames);
drawTemporal(8 * options.frames);
const without = measureFrameAllocations(drawPlain, 64, options);
if (!without.settled) {
  assert.fail(`views without the resolve did not settle below 64 B/frame (${without.perFrame.toFixed(2)})${sampleAllocations(drawPlain, options.frames)}`);
}
made = 0;
const temporal = measureFrameAllocations(drawTemporal, without.perFrame + 8, options);
console.log(`two views: ${without.perFrame.toFixed(2)} B/frame, with temporal resolves ${temporal.perFrame.toFixed(2)} B/frame in window ${temporal.window} of ${temporal.windows}`);
if (!temporal.settled) {
  const sites = sampleAllocations(drawTemporal, options.frames);
  assert.fail(`the temporal views' work allocates ${(temporal.perFrame - without.perFrame).toFixed(2)} B/frame${sites}`);
}
// The comparison alone cannot see a regression shared by both variants of the frame loop.
await checkExactHeap('temporal WebGPU views', drawTemporal, options.frames, 8);
assert.equal(made, 0, 'bind groups made in steady frames');
