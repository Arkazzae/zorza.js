// Bodies that come to rest on uneven triangles. A group of contacts from several triangles has points at different
// heights; the four the solver keeps have to be the ones the body stands on, or it drops, rocks and never sleeps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S, run, slot } from './helpers.ts';
import { BF_AWAKE, MS, M_COUNT, M_POINTS, P_SEP, PS } from '../../src/physics/store.ts';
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

test('a wide cylinder on a bumpy mesh is not pushed by triangles it is not over', () => {
  const w = new World();
  const n = 20, cell = 0.4, vertices: number[] = [], triangles: number[] = [];
  for (let k = 0; k <= n; k++) for (let i = 0; i <= n; i++) vertices.push(i * cell - 4, ((i * 3 + k * 5) % 7) * 0.0007, k * cell - 4);
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) {
    const a = k * (n + 1) + i;
    triangles.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2);
  }
  w._createBody({ type: 'static', shape: triangleMesh(vertices, triangles) });
  const body = w._createBody({ shape: S.cylinderShape(0.45, 0.2), position: [1, 0.6, -2] });
  run(w, 300);
  // The floor rises 4.2 mm, so nothing on it is deeper than that; a resting contact is within contactSlop.
  let deepest = 0;
  const K = w.contacts;
  for (let s = 0; s < 120; s++) {
    w.step(1 / 60);
    for (let k = 0; k < K.live.length; k++) {
      if (!K.live[k]) continue;
      for (let m = K.manifold[k]; m >= 0; m = K.mnext[m]) {
        for (let i = 0; i < K.mdata[m * MS + M_COUNT]; i++) deepest = Math.max(deepest, -K.mdata[m * MS + M_POINTS + i * PS + P_SEP]);
      }
    }
  }
  assert.ok(deepest < 0.001, `a contact ${(deepest * 1000).toFixed(2)} mm deep`);
  assert.equal(w.bodies.flags[slot(w, body)] & BF_AWAKE, 0, 'still awake');
});
