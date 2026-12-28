// Bodies that come to rest on uneven triangles. A group of contacts from several triangles has points at different
// heights; the four the solver keeps have to be the ones the body stands on, or it drops, rocks and never sleeps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S, run } from './helpers.ts';
import { heightfield, triangleMesh } from '../../src/physics/mesh-builder.ts';
import type { Shape } from '../../src/physics/shapes.ts';

// A 8 × 8 m floor of 0.4 m cells with bumps of up to 4.2 mm.
const N = 20, CELL = 0.4, heights: number[] = [], corners: number[] = [], triangles: number[] = [];
for (let k = 0; k <= N; k++) {
  for (let i = 0; i <= N; i++) {
    heights.push(((i * 3 + k * 5) % 7) * 0.0007);
    corners.push(i * CELL - 4, heights[heights.length - 1], k * CELL - 4);
  }
}
for (let k = 0; k < N; k++) {
  for (let i = 0; i < N; i++) {
    const a = k * (N + 1) + i;
    triangles.push(a, a + N + 1, a + 1, a + 1, a + N + 1, a + N + 2);
  }
}

const floors: [string, () => Shape, number[]][] = [
  ['mesh', () => triangleMesh(corners, triangles), [0, 0, 0]],
  ['heightfield', () => heightfield(N + 1, N + 1, heights, CELL, CELL), [-4, 0, -4]],
];

const cube: number[] = [];
for (const x of [-0.25, 0.25]) for (const y of [-0.25, 0.25]) for (const z of [-0.25, 0.25]) cube.push(x, y, z);

for (const [kind, floor, at] of floors) {
  test(`cubes dropped on a bumpy ${kind} fall asleep and stay where they are`, () => {
    const w = new World();
    w._createBody({ type: 'static', shape: floor(), position: at });
    const shape = S.convexHull(cube);
    const bodies = Array.from({ length: 16 }, (_, n) => w.createBody({
      shape,
      position: [(n % 4 - 1.5) * 1.3 + 0.07, 0.3, (Math.floor(n / 4) - 1.5) * 1.3 + 0.03],
      quaternion: [0, Math.sin(n * 0.2), 0, Math.cos(n * 0.2)],
    }));
    run(w, 600);
    assert.deepEqual(bodies.flatMap((b, n) => b.awake ? [n] : []), [], 'cubes still awake after 10 s');
    for (const b of bodies) assert.ok(b.position.y > 0.249 && b.position.y < 0.26, `a cube rests at y = ${b.position.y}`);
    const before = bodies.map((b) => [b.position.x, b.position.y, b.position.z]);
    run(w, 600);
    bodies.forEach((b, n) => assert.deepEqual([b.position.x, b.position.y, b.position.z], before[n], `cube ${n} crept`));
  });
}
