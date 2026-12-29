// Run by alloc.test.ts in a process of its own: the bytes that steady steps of cloth allocate, hanging free and in
// front of a wall of a physics world.
import { createClothWorld, type ClothWorld } from '../../src/cloth/index.ts';
import { boxShape, World } from '../../src/physics/index.ts';
import { fakeScene } from './scene.ts';

/** Four curtains 3 cm in front of a wall, or free in a wind, and a capsule that stands in one. */
function curtains(wall: 'none' | 'box'): ClothWorld {
  const physics = wall === 'none' ? undefined : new World();
  physics?.createBody({ type: 'static', position: [4.5, 1.5, -0.13], shape: boxShape(20, 6, 0.2) });
  const world = createClothWorld({ world: physics, wind: [1, 0, 2] }), scene = fakeScene();
  for (let i = 0; i < 4; i++) world.add({ columns: 12, rows: 16, width: 2, height: 2.6, position: [i * 3, 2.8, 0] }).draw(scene, 0);
  world.addCapsule([0, 0.3, 0], [0, 1.6, 0], 0.3);
  return world;
}

function run(world: ClothWorld, steps: number): void {
  for (let i = 0; i < steps; i++) {
    world.fixedStep();
    world.write();
  }
}

const gc = (globalThis as { gc?: () => void }).gc!;
const out: Record<string, number> = {};
for (const wall of ['none', 'box'] as const) {
  const world = curtains(wall);
  run(world, 900);
  let least = Infinity;
  for (let batch = 0; batch < 6; batch++) {
    gc();
    const before = process.memoryUsage().heapUsed;
    run(world, 300);
    least = Math.min(least, (process.memoryUsage().heapUsed - before) / 300);
  }
  out[wall] = least;
}
console.log(JSON.stringify(out));
