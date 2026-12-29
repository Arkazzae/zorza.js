// Measures steady frames of two canvas views on the fake WebGPU, its per-frame calls made inert, with values of their own
// (view-values.ts) against the same views without: putting them in and back must allocate nothing.
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { measureFrameAllocations, sampleAllocations } from '../support/frame-allocations.ts';
import { installFakeWebGpu } from './fakes.ts';

const fake = installFakeWebGpu({ timestamps: false, width: 96, height: 64 });
const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high', fixedDt: 1 / 60, onError: (m) => { throw new Error(m); } });
const triangle = buildMesh({ name: 'triangle', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
const scene = await engine.createScene({
  meshes: [triangle], materials: [{ hook: 'lit' }], statics: [{ mesh: 0, position: [0, 0, 0] }],
} as unknown as SceneContent, {
  hooks: [{ name: 'lit', shared: { gain: 'f32', tint: 'vec3f' }, wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = s.globals.tint * s.globals.gain; return o; }' }],
  screen: [{ name: 'tint', params: { amount: 1 }, hook: { name: 'tinted', params: { amount: 'f32' }, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.amount; }' } }],
} as unknown as SceneOptions);
const camera = engine.createCamera();
lookAt(camera, 0, 1, 5, 0, 0, 0);
const rect = (x: number) => ({ x, y: 0, width: 48, height: 64 });
// Fractions wherever a number lands in a field or an array the engine knows. A lone fraction of hookShared or
// screenParams is read by a name the engine cannot know before, which boxes it (16 B, as setHookShared does).
const tint = [0.5, 0.25, 0.75];
const plain = await engine.prepareViews(scene, [{ camera, rect: rect(0) }, { camera, rect: rect(48) }]);
const own = await engine.prepareViews(scene, [
  { camera, rect: rect(0), exposure: 2, hookShared: { gain: 3, tint }, screenParams: { tint: { amount: 2 } }, post: { vignette: 0.7, focusDistance: 2.5 } },
  { camera, rect: rect(48), exposure: 0.3, hookShared: { gain: 5 } },
]);
let now = 0;
const draw = (list: typeof own) => (frames: number): void => { for (let n = 0; n < frames; n++) engine.frameViews(scene, list, now += 16); };
draw(plain)(16);
draw(own)(16);

const device = fake.device() as unknown as Record<string, unknown> & { queue: Record<string, unknown> };
const noop = (): void => {};
const pass = { setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop, draw: noop, drawIndexed: noop, setViewport: noop,
  setScissorRect: noop, setBlendConstant: noop, executeBundles: noop, end: noop };
const commands = {};
const encoder = { beginRenderPass: () => pass, copyBufferToBuffer: noop, copyTextureToTexture: noop, finish: () => commands };
device.createCommandEncoder = () => encoder;
device.queue.submit = noop; device.queue.writeBuffer = noop; device.queue.writeTexture = noop;
const view = {}, texture = { createView: () => view };
(fake.canvas.getContext('webgpu') as unknown as Record<string, unknown>).getCurrentTexture = () => texture;
performance.now = () => 0;

const options = { frames: 2_000, settleMs: 15_000 };
const drawPlain = draw(plain), drawOwn = draw(own);
drawPlain(8 * options.frames);
drawOwn(8 * options.frames);
const without = measureFrameAllocations(drawPlain, 64, options);
if (!without.settled) assert.fail(`views without values did not settle (${without.perFrame.toFixed(2)})${sampleAllocations(drawPlain, options.frames)}`);
const withValues = measureFrameAllocations(drawOwn, without.perFrame + 8, options);
console.log(`two views: ${without.perFrame.toFixed(2)} B/frame, with values of their own ${withValues.perFrame.toFixed(2)} B/frame`);
if (!withValues.settled) assert.fail(`values by view allocate ${(withValues.perFrame - without.perFrame).toFixed(2)} B/frame${sampleAllocations(drawOwn, options.frames)}`);
