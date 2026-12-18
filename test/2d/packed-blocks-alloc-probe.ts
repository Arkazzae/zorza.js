import { addMany2D, createEngine2D } from '../../src/2d/index.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

// Both backends gather the same stream. The fake driver records calls in arrays,
// so the measured loop ends at the upload boundary.
const canvas = new FakeCanvas(createFakeGl().gl, 1000, 1000).canvas;
const engine = await createEngine2D(canvas, { backend: 'webgl2' });
const scene = engine.createScene({ spriteCapacity: 10000 }) as DrawScene;
const blocks = [0, 1].map(() => addMany2D(scene, engine.createTexture({ width: 6, height: 4 }), 5000, { anchor: 0.5 }));
await scene.ready;
// With 100-frame windows and inlining disabled, V8 can tier up changed()
// inside the 1,000 sampled frames. Warm both blocks through that tier first.
await checkExactHeap('10,000 moving sprites with distinct rotations', frames => {
  for (let frame = 0; frame < frames; frame++) {
    for (let k = 0; k < blocks.length; k++) {
      const block = blocks[k], poses = block.poses;
      for (let i = 0; i < block.capacity; i++) {
        const index = i + k * block.capacity;
        poses[i * 3] = 5 + 10 * (i % 100) + (frame & 1);
        poses[i * 3 + 1] = 5 + 10 * Math.floor(index / 100) - (frame & 1);
        poses[i * 3 + 2] = index * 0.0001 + (frame & 15);
      }
      block.changed();
    }
    scene.prepare(0, 0, 1000, 1000);
  }
}, 2_000, null);
if (scene.packed?.bytes !== 120256 || scene.visible !== 10000) throw new Error('incomplete pose stream');
engine.destroy();
