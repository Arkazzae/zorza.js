// Run by alloc.test.ts in a process of its own: the bytes that steady frames of cloth allocate.
import { createClothWorld } from '../../src/cloth/index.ts';
import { fakeScene } from './scene.ts';

// Without a physics world: its queries box their fractions as any call of them does (docs/guides/cloth.md).
const world = createClothWorld({ wind: [1, 0, 2] }), scene = fakeScene();
for (let i = 0; i < 4; i++) world.add({ columns: 12, rows: 16, width: 2, height: 2.6, position: [i * 3, 2.4, 0] }).draw(scene, 0);
const player = world.addCapsule([0, 0.3, 0], [0, 1.6, 0], 0.3);
let frame = 0;
function run(frames: number): void {
  for (let i = 0; i < frames; i++, frame++) {
    // Whole numbers only: a fraction kept in a variable of the probe would be a number on the heap.
    const z = (frame % 120) >> 6;
    player.set(0, 1, z, 0, 2, z);
    world.fixedStep();
    world.write();
  }
}
run(600);
const gc = (globalThis as { gc?: () => void }).gc!;
let least = Infinity;
for (let batch = 0; batch < 6; batch++) {
  gc();
  const before = process.memoryUsage().heapUsed;
  run(100);
  least = Math.min(least, (process.memoryUsage().heapUsed - before) / 100);
}
console.log(JSON.stringify({ bytesPerFrame: least }));
