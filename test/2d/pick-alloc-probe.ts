// Run by pick.test.ts in a process of its own: on a picking scene of 2,000 sprites, a frame that moves 100 of them
// (refitting or reinserting their leaves), then runs 200 point picks, 20 pickAll and 5 pickRect queries, allocates
// nothing, on the WebGL 2 engine. The query coordinates are heap numbers already (arrays of generic elements), as a
// caller's own values are: a caller that unboxes a double and passes it to a call it did not inline boxes it again.

import { createEngine2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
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
const engine = await createEngine2D(canvas, { backend: 'webgl2', picking: true });
const scene = engine.createScene({ spriteCapacity: count, lineCapacity: 0, picking: true });
const pixels = new Uint8Array(4 * 4 * 4).fill(255);
pixels[3] = 0;
const texture = engine.createTexture({ width: 4, height: 4, data: pixels });
scene.setHitMask(texture, pixels);
const sprites = new Uint32Array(count);
for (let i = 0; i < count; i++) {
  sprites[i] = scene.addSprite({ texture, x: (i % 50) * 13, y: Math.floor(i / 50) * 9, width: 16, height: 12, angle: i * 0.1,
    pivotX: 0.5, pivotY: 0.5, layer: i % 3 });
}
const xs = generic(Array.from({ length: 256 }, (_, i) => (i * 37) % 650 + 0.25));
const ys = generic(Array.from({ length: 256 }, (_, i) => (i * 53) % 360 + 0.5));
const moves = generic(Array.from({ length: 64 }, (_, i) => (i % 9) - 4 + 0.125));
const out = new Uint32Array(64);
let found = 0;

const run = (frames: number): void => {
  for (let n = 0; n < frames; n++) {
    for (let k = 0; k < 100; k++) {
      const i = (n * 100 + k) % count;
      scene.setSpritePose(sprites[i], xs[i & 255], ys[(i + n) & 255], moves[(i + n) & 63]);
    }
    for (let k = 0; k < 200; k++) found += scene.pick(xs[(n + k) & 255], ys[(n * 3 + k) & 255]) & 1;
    for (let k = 0; k < 20; k++) found += scene.pickAll(xs[(n + k) & 255], ys[k & 255], out);
    for (let k = 0; k < 5; k++) found += scene.pickRect(xs[k], ys[k], xs[k + 9], ys[k + 9], out);
  }
};
// Run through a complete move sequence before the measured windows. The first long run trains V8's loop counters.
run(1_000);
// Rectangle queries are less frequent. Warm their public entry point before the profiler starts.
for (let i = 0; i < 30_000; i++) scene.pickRect(0, 0, 1, 1, out);
await checkExactHeap('moves and picks on 2,000 sprites', run, 50, null);
const tree = (scene as DrawScene).pickIndex!.check();
if (!tree.valid || tree.leaves !== count || found === 0) throw new Error(`pick probe: ${JSON.stringify(tree)}, ${found} hits`);
engine.destroy();
