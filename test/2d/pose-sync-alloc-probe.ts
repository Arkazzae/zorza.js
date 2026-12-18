// Run by pose-sync.test.ts in a process of its own: placing 1,000 sprites from a buffer of y-up poses, and one sprite
// at a time from y-up arguments, allocates nothing per call on the WebGL 2 engine. Each pose is three field writes on a
// sprite made before the measured frames (x * k + ox, oy - y * k, -angle); flushObjects places the marked quads, as the
// next render or pick would. The single-sprite arguments are
// heap numbers already (arrays of generic elements), as a caller's own values are: a caller that unboxes a double
// and passes it to a call it did not inline boxes it again, which is the caller's allocation, not the engine's.

import { createEngine2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import type { Sprite2D } from '../../src/2d/sprite-objects.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkEarlyFrames, checkExactHeap } from '../allocations/exact-heap.ts';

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
const sprites: Sprite2D[] = [];
for (let i = 0; i < count; i++) sprites.push(scene.addSprite({ texture, width: 12, height: 6, anchor: 0.5 }));
const draw = scene as DrawScene;
const poses = new Float64Array(count * 3);
for (let i = 0; i < count; i++) {
  poses[i * 3] = (i % 50) * 0.4 - 10; poses[i * 3 + 1] = Math.floor(i / 50) * 0.3 - 3; poses[i * 3 + 2] = i * 0.013;
}
const xs = generic(Array.from({ length: 64 }, (_, i) => i * 0.37 - 11.5));
const angles = generic(Array.from({ length: 64 }, (_, i) => i * 0.11 - 3.1));
const scale = generic([32])[0], originX = generic([320.5])[0], originY = generic([180.25])[0];
// The single-sprite poses in screen space, as heap numbers made here: a loop that computed x * k + ox below TurboFan
// would box each result itself, which is the caller's arithmetic, not the setters'.
const screenX = generic(xs.map(x => x * scale + originX));
const screenY = generic(xs.map(y => originY - y * scale));
const screenRotation = generic(angles.map(a => -a));

let batches = 0, singles = 0;
const placeAll = (frames: number): void => {
  for (const end = batches + frames; batches < end; batches++) {
    poses[(batches % count) * 3 + 2] = batches * 0.001;
    for (let i = 0; i < count; i++) {
      const s = sprites[i];
      s.x = poses[i * 3] * scale + originX; s.y = originY - poses[i * 3 + 1] * scale; s.rotation = -poses[i * 3 + 2];
    }
    draw.flushObjects();
  }
};
const placeOne = (frames: number): void => {
  for (const end = singles + frames; singles < end; singles++) {
    const n = singles;
    const s = sprites[n % count];
    s.x = screenX[n & 63]; s.y = screenY[(n + 5) & 63]; s.rotation = screenRotation[n & 63];
    draw.flushObjects();
  }
};
// A window of 400 calls places 400,000 sprites; as for the packed shape probe, the exact sampler is the measure.
await checkExactHeap('y-up pose writes, 1,000 sprites', placeAll, 400, null);
// A single sprite's first writes, with the placing it shares with the batch optimized by now: a game moving one sprite
// a few times a frame runs its setters below TurboFan for minutes.
await checkEarlyFrames('y-up pose write, one sprite', placeOne);
await checkExactHeap('y-up pose write, one sprite', placeOne);
engine.render(scene, engine.createCamera({ x: 320, y: 180 }));
if (engine.stats.visibleItems === 0) throw new Error('no sprite was placed in view');
engine.destroy();
