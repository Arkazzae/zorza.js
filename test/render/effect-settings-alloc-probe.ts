// Run by effect-settings-alloc.test.ts in processes of its own, one case each (the first argument):
//   writes            changing fractions written to engine.post.bloom after the first frame issued every effect
//   writes-unwatched  the same to engine.post.focusDistance, a setting without pipelines of its own
//   frames            frames with bloom at 0.35, auto exposure and depth of field
// Under --allow-natives-syntax it also prints whether engine.post keeps fast properties.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { installFakeWebGpu } from './fakes.ts';

const which = process.argv[2] ?? 'writes';
const fast: ((o: object) => boolean) | null = process.execArgv.includes('--allow-natives-syntax')
  ? new Function('o', 'return %HasFastProperties(o)') as (o: object) => boolean : null;

const fake = installFakeWebGpu({ timestamps: false, width: 96, height: 64 });
const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'high', fixedDt: 1 / 60, onError: (m) => { throw new Error(m); } });
if (fast) console.log(JSON.stringify({ fastProperties: fast(engine.post), at: 'createEngine' }));
const triangle = buildMesh({ name: 'triangle', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
const scene = await engine.createScene({ meshes: [triangle], materials: [{ unlit: true }] });
scene.spawn(0);
const camera = engine.createCamera();
lookAt(camera, 0, 1, 5, 0, 0, 0);
const post = engine.post;
// Fractions that change each write, none of them a small integer V8 could keep untagged.
const bloomWrites = (n: number): void => { for (let i = 0; i < n; i++) post.bloom = 0.05 + (i & 63) * 0.0137; };
const focusWrites = (n: number): void => { for (let i = 0; i < n; i++) post.focusDistance = 2.05 + (i & 63) * 0.0137; };

{
  let now = 0;
  post.bloom = 0.35;
  post.autoExposure = true;
  post.depthOfField = true;
  engine.frame(scene, camera, now += 16);
  if (fast) console.log(JSON.stringify({ fastProperties: fast(engine.post), at: 'first frame' }));
  // The effects' pipelines settle as load work; the frames below draw with them.
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 1));

  // The device's per-frame calls answer fixed objects and record nothing, so only the engine's own code is measured.
  const device = fake.device() as unknown as Record<string, unknown> & { queue: Record<string, unknown> };
  const noop = (): void => {};
  const pass = { setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop, draw: noop, drawIndexed: noop, setViewport: noop,
    setScissorRect: noop, setBlendConstant: noop, executeBundles: noop, end: noop };
  const commands = {};
  const encoder = { beginRenderPass: () => pass, copyBufferToBuffer: noop, copyTextureToTexture: noop, copyTextureToBuffer: noop, resolveQuerySet: noop,
    finish: () => commands };
  device.createCommandEncoder = () => encoder;
  device.queue.submit = noop; device.queue.writeBuffer = noop; device.queue.writeTexture = noop;
  const view = {}, texture = { createView: () => view };
  (fake.canvas.getContext('webgpu') as unknown as Record<string, unknown>).getCurrentTexture = () => texture;
  performance.now = () => 0;

  if (which === 'writes') {
    bloomWrites(8_000);
    await checkExactHeap('post.bloom writes of changing fractions', bloomWrites);
  } else if (which === 'writes-unwatched') {
    focusWrites(8_000);
    await checkExactHeap('post.focusDistance writes of changing fractions', focusWrites);
  } else {
    post.bloom = 0.35;
    const frames = (n: number): void => { for (let i = 0; i < n; i++) engine.frame(scene, camera, now += 16); };
    frames(8_000);
    await checkExactHeap('frames with bloom 0.35, auto exposure and depth of field', frames);
  }
}
scene.destroy();
engine.destroy();
fake.restore();
