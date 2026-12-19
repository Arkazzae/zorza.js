import { addRenderGroup, createEngine2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const engine = await createEngine2D(new FakeCanvas(createFakeGl().gl, 1024, 1024).canvas, { backend: 'webgl2' });
const scene = engine.createScene({ spriteCapacity: 10000 }) as DrawScene;
const root = addRenderGroup(scene), texture = engine.createTexture({ width: 4, height: 4 });
for (let i = 0; i < 10000; i++) root.addSprite({ texture, x: (i % 100) * 6 - 299, y: Math.floor(i / 100) * 6 - 299 });
await scene.ready;
scene.prepare(-512, -512, 512, 512);
// The fixture supplies precomputed poses. Keep fractions boxed like the audio probe so
// disabling V8 inlining does not charge the caller's number conversions to the setter.
const values: number[] = [{} as unknown as number];
values.length = 0;
for (let i = 0; i < 256; i++) values.push(i * Math.PI / 128, 0.975 + 0.075 * Math.cos(i * Math.PI / 128));
await checkExactHeap('render group movement', frames => {
  for (let i = 0; i < frames; i++) {
    root.x = i & 15;
    root.rotation = values[(i & 255) * 2];
    root.scale = values[(i & 255) * 2 + 1];
    if (scene.prepareView()) throw new Error('unexpected child upload');
  }
}, 100000, null);
engine.destroy();
