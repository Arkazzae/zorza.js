// Run by pick.test.ts through checkAllocationProbe: on a picking scene of 2,000 sprites, a frame that moves 10 of them
// (refitting or reinserting their leaves), then runs 16 point picks, 4 pickAll and 2 pickRect queries, allocates
// nothing, on the WebGL 2 engine. Moves are field writes on sprite objects made before the measured frames; the
// first pick of a frame places them. The query coordinates are heap numbers already (arrays of generic elements), as a
// caller's own values are: a caller that unboxes a double and passes it to a call it did not inline boxes it again.

import { createEngine2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import type { Sprite2D } from '../../src/2d/sprite-objects.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};
const count = 2000;
const { gl } = createFakeGl();
const { canvas } = new FakeCanvas(gl, 640, 360);
const engine = await createEngine2D(canvas, { backend: 'webgl2' });
const scene = engine.createScene({ spriteCapacity: count, lineCapacity: 0, picking: true });
await scene.ready;
const pixels = new Uint8Array(4 * 4 * 4).fill(255);
pixels[3] = 0;
const texture = engine.createTexture({ width: 4, height: 4, data: pixels });
scene.setHitMask(texture, pixels);
const sprites: Sprite2D[] = [];
for (let i = 0; i < count; i++) {
  sprites.push(scene.addSprite({ texture, x: (i % 50) * 13, y: Math.floor(i / 50) * 9, width: 16, height: 12, rotation: i * 0.1,
    anchor: 0.5, layer: i % 3 }));
}
const xs = generic(Array.from({ length: 256 }, (_, i) => (i * 37) % 650 + 0.25));
const ys = generic(Array.from({ length: 256 }, (_, i) => (i * 53) % 360 + 0.5));
const moves = generic(Array.from({ length: 64 }, (_, i) => (i % 9) - 4 + 0.125));
const out = Array<Sprite2D | null>(64).fill(null);
let found = 0;

const run = (frames: number): void => {
  for (let n = 0; n < frames; n++) {
    for (let k = 0; k < 10; k++) {
      const i = (n * 10 + k) % count;
      const s = sprites[i];
      s.x = xs[i & 255]; s.y = ys[(i + n) & 255]; s.rotation = moves[(i + n) & 63];
    }
    for (let k = 0; k < 16; k++) found += scene.pick(xs[(n + k) & 255], ys[(n * 3 + k) & 255]) === null ? 0 : 1;
    for (let k = 0; k < 4; k++) found += scene.pickAll(xs[(n + k) & 255], ys[k & 255], out);
    for (let k = 0; k < 2; k++) found += scene.pickRect(xs[k], ys[k], xs[k + 9], ys[k + 9], out);
  }
};
// Run through a complete move sequence before the measured windows. The first long run trains V8's loop counters.
run(5_000);
// Repeating the observer's short batches can trigger a new optimization of moved() and run().
// Exercise those batches even when a busy host fits few of them in the observer window.
for (let i = 0; i < 80; i++) run(50);
// Rectangle queries are less frequent. Warm their public entry point before the profiler starts.
for (let i = 0; i < 30_000; i++) scene.pickRect(0, 0, 1, 1, out);
await checkExactHeap('moves and picks on 2,000 sprites', run, 50, null);
const tree = (scene as DrawScene).pickIndex!.check();
if (!tree.valid || tree.leaves !== count || found === 0) throw new Error(`pick probe: ${JSON.stringify(tree)}, ${found} hits`);
engine.destroy();
