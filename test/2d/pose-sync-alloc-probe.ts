// Run by pose-sync.test.ts in a process of its own: placing 1,000 sprites from a buffer of y-up poses, and one sprite
// at a time from y-up arguments, allocates nothing per call on the WebGL 2 engine. The single-sprite arguments are
// heap numbers already (arrays of generic elements), as a caller's own values are: a caller that unboxes a double
// and passes it to a call it did not inline boxes it again, which is the caller's allocation, not the engine's.

import { createEngine2D } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};
const count = 1000;
const { gl } = createFakeGl();
const { canvas } = new FakeCanvas(gl, 640, 360);
const engine = await createEngine2D(canvas, { backend: 'webgl2' });
const scene = engine.createScene({ spriteCapacity: count, lineCapacity: 0 });
const texture = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
const sprites = new Uint32Array(count);
for (let i = 0; i < count; i++) sprites[i] = scene.addSprite({ texture, width: 12, height: 6, pivotX: 0.5, pivotY: 0.5 });
const poses = new Float64Array(count * 3);
for (let i = 0; i < count; i++) {
  poses[i * 3] = (i % 50) * 0.4 - 10; poses[i * 3 + 1] = Math.floor(i / 50) * 0.3 - 3; poses[i * 3 + 2] = i * 0.013;
}
const xs = generic(Array.from({ length: 64 }, (_, i) => i * 0.37 - 11.5));
const angles = generic(Array.from({ length: 64 }, (_, i) => i * 0.11 - 3.1));
const scale = generic([32])[0], originX = generic([320.5])[0], originY = generic([180.25])[0];

// A window of 400 calls places 400,000 sprites; as for the packed shape probe, the exact sampler is the measure.
await checkExactHeap('setSpritePosesYUp, 1,000 sprites', frames => {
  for (let n = 0; n < frames; n++) {
    poses[(n % count) * 3 + 2] = n * 0.001;
    scene.setSpritePosesYUp(sprites, poses, count, scale, originX, originY);
  }
}, 400, null);
await checkExactHeap('setSpritePoseYUp', frames => {
  for (let n = 0; n < frames; n++) scene.setSpritePoseYUp(sprites[n % count], xs[n & 63], xs[(n + 5) & 63], angles[n & 63], scale, originX, originY);
});
engine.render(scene, engine.createCamera({ x: 320, y: 180 }));
if (engine.stats.visibleItems === 0) throw new Error('no sprite was placed in view');
engine.destroy();
