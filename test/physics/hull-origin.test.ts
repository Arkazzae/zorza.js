// A convex hull's frame origin may lie anywhere: at a model's foot, or well outside the hull. Every "which side of
// this surface is the shape on" decision has to be taken from a point inside the shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S, run, pos, rot, axisAngle, slot } from './helpers.ts';
import { MS, M_COUNT, M_POINTS, PS } from '../../src/physics/store.ts';
import { heightfield, triangleMesh } from '../../src/physics/mesh-builder.ts';
import { LOCK_RX, LOCK_RY, LOCK_RZ } from '../../src/physics/store.ts';
import { continuousCollision } from '../../src/physics/ccd.ts';
import { ShapeHit } from '../../src/physics/queries.ts';
import type { Shape } from '../../src/physics/shapes.ts';

/** Corners of a block 0.3 × height × 0.2 whose lowest face is at y = bottom in its own frame. */
function block(bottom: number, height = 0.2): number[] {
  const points: number[] = [];
  for (const x of [-0.15, 0.15]) for (const y of [bottom, bottom + height]) for (const z of [-0.1, 0.1]) points.push(x, y, z);
  return points;
}

/** A level 6 × 6 m floor at y = 0, as a mesh and as a heightfield, with the position that centres it. */
const floors: [string, () => Shape, number[]][] = [
  ['mesh', () => triangleMesh([-3, 0, -3, -3, 0, 3, 3, 0, 3, 3, 0, -3], [0, 1, 2, 0, 2, 3]), [0, 0, 0]],
  ['heightfield', () => heightfield(13, 13, new Float64Array(169), 0.5, 0.5), [-3, 0, -3]],
];

/** World height of the lowest of the shape-frame points on body b. */
function lowest(w: World, b: number, points: number[], offset = 0): number {
  const [x, y, z, s] = rot(w, b);
  let least = Infinity;
  for (let i = 0; i < points.length; i += 3) {
    const px = points[i], py = points[i + 1] + offset, pz = points[i + 2];
    least = Math.min(least, 2 * (x * y + s * z) * px + (1 - 2 * (x * x + z * z)) * py + 2 * (y * z - s * x) * pz);
  }
  return pos(w, b)[1] + least;
}

for (const [kind, floor, at] of floors) {
  // Bottom face at the origin (a model with its origin at the foot), and the origin half a metre below the block.
  for (const bottom of [0, 0.5]) {
    test(`a hull that starts ${bottom} m above its origin rests on a ${kind}`, () => {
      const w = new World();
      w._createBody({ type: 'static', shape: floor(), position: at });
      const points = block(bottom);
      const body = w._createBody({ shape: S.convexHull(points), position: [0, 1 - bottom, 0], quaternion: axisAngle(0.6, 0, 0.8, 0.8) });
      run(w, 180);
      const y = lowest(w, body, points);
      assert.ok(y > -0.005 && y < 0.005, `lowest corner at y = ${y}`);
    });
  }

  test(`a shape cast of a hull whose origin is under a ${kind} still hits it`, () => {
    const w = new World();
    w._createBody({ type: 'static', shape: floor(), position: at });
    const hit = new ShapeHit();
    // Block from y = 0.3 to 0.5, origin at y = −0.2.
    assert.ok(w.shapeCast(S.convexHull(block(0.5)), [0.2, -0.2, 0.1], [0, 0, 0, 1], 0, -1, 0, 1, hit), 'the cast missed');
    assert.ok(Math.abs(hit.distance - 0.3) < 0.001, `distance ${hit.distance}`);
    assert.ok(hit.normal[1] > 0.999, `normal ${hit.normal[1]}`);
  });
}

test('every contact point of an off-origin hull on a bumpy mesh lies by the hull', () => {
  // A 0.3 × 0.2 × 0.24 m block, its origin 0.86 m from its middle, posed at random just above 2 cm bumps. Where a
  // triangle's face finds nothing to clip against, the narrow phase places a point of its own.
  const middle = [0.4, -0.7, 0.3], half = [0.15, 0.1, 0.12], points: number[] = [], v: number[] = [], t: number[] = [];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) points.push(middle[0] + x * half[0], middle[1] + y * half[1], middle[2] + z * half[2]);
  for (let j = 0; j <= 12; j++) for (let i = 0; i <= 12; i++) v.push((i - 6) / 4, ((i * 3 + j * 5) % 7) * 0.003, (j - 6) / 4);
  for (let j = 0; j < 12; j++) for (let i = 0; i < 12; i++) { const a = j * 13 + i; t.push(a, a + 13, a + 1, a + 1, a + 13, a + 14); }
  const floor = triangleMesh(v, t), hull = S.convexHull(points);
  let seed = 7, seen = 0;
  const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let n = 0; n < 40; n++) {
    const q = [random() - 0.5, random() - 0.5, random() - 0.5, random() - 0.5], l = Math.hypot(...q);
    const [x, y, z, s] = q.map((c) => c / l);
    const at = [random() - 0.5, 0.12 + 0.1 * random(), random() - 0.5];
    // The body's origin that puts the block's middle at `at`.
    const tx = 2 * (y * middle[2] - z * middle[1]), ty = 2 * (z * middle[0] - x * middle[2]), tz = 2 * (x * middle[1] - y * middle[0]);
    const origin = [at[0] - (middle[0] + s * tx + y * tz - z * ty), at[1] - (middle[1] + s * ty + z * tx - x * tz), at[2] - (middle[2] + s * tz + x * ty - y * tx)];
    const w = new World({ gravity: [0, 0, 0] });
    w._createBody({ type: 'static', shape: floor });
    const b = w.slotOf(w._createBody({ shape: hull, position: origin, quaternion: [x, y, z, s] }));
    w.fixedStep();
    const K = w.contacts, M = K.mdata;
    for (let e = w.bodies.contactHead[b]; e >= 0; e = K.edgeNext[e]) {
      for (let m = K.manifold[e >> 1]; m >= 0; m = K.mnext[m]) {
        for (let j = 0; j < M[m * MS + M_COUNT]; j++, seen++) {
          const o = m * MS + M_POINTS + j * PS;
          const away = Math.hypot(M[o] - at[0], M[o + 1] - at[1], M[o + 2] - at[2]);
          assert.ok(away < 0.3, `pose ${n}: a contact point ${away} m from the middle of the hull`);
        }
      }
    }
  }
  assert.ok(seen > 40, `only ${seen} contact points`);
});

test('a compound child rests on a mesh while the centre of mass of its body hangs below it', () => {
  const w = new World();
  // A shelf that ends at x = 0, a plate lying on it, and a heavy weight of the same body hanging past the end.
  w._createBody({ type: 'static', shape: triangleMesh([-3, 0, -3, -3, 0, 3, 0, 0, 3, 0, 0, -3], [0, 1, 2, 0, 2, 3]) });
  const plate = block(0.5, 0.1);
  const body = w._createBody({
    shape: S.compound([
      // The plate's own origin is half a metre under it, and its child frame is moved down by as much.
      { shape: S.convexHull(plate), position: [-0.6, -0.5, 0], density: 100 },
      { shape: S.boxShape(0.1, 0.1, 0.1), position: [0.4, -0.5, 0], density: 4000 },
    ]),
    position: [0, 0.001, 0],
    // Held level: the test is about the contact, not about the balance.
    locks: LOCK_RX | LOCK_RY | LOCK_RZ,
  });
  run(w, 60);
  const y = pos(w, body)[1];
  assert.ok(Math.abs(y) < 0.005, `plate bottom at y = ${y}`);
});

for (const ground of ['mesh', 'box'] as const) {
  test(`CCD rewinds a hull that goes on into a ${ground} it overlaps, with its origin under the surface`, () => {
    const w = new World({ gravity: [0, 0, 0] });
    if (ground === 'mesh') w._createBody({ type: 'static', shape: floors[0][1]() });
    else w._createBody({ type: 'static', shape: S.boxShape(6, 1, 6), position: [0, -0.5, 0] });
    // Block from y = −0.02 to 0.18, origin at y = −0.52.
    const body = w._createBody({ shape: S.convexHull(block(0.5)), position: [0, -0.52, 0], ccd: true });
    const b = w.slotOf(body), B = w.bodies;
    B.prevPos.set(B.pos.subarray(3 * b, 3 * b + 3), 3 * b);
    B.prevRot.set(B.rot.subarray(4 * b, 4 * b + 4), 4 * b);
    B.pos[3 * b + 1] -= 0.4;
    w.syncBody(b);
    continuousCollision(w);
    assert.equal(B.pos[3 * b + 1], B.prevPos[3 * b + 1]);
  });
}

test('the reach of a hull is measured from the centre of mass, wherever its origin is', () => {
  const w = new World();
  const far = (x: number) => block(-0.15, 0.3).map((v, i) => (i % 3 === 1 ? v + x : v));
  const reach = (type: 'dynamic' | 'kinematic', offset: number, quaternion = [0, 0, 0, 1]) => {
    const b = w._createBody({ type, shape: S.convexHull(far(offset)), position: [0, 5, 0], quaternion });
    return w.bodies.extent[slot(w, b)];
  };
  const centred = reach('dynamic', 0);
  for (const offset of [0.45, -3]) {
    const off = reach('dynamic', offset, axisAngle(1, 0, 1, 1.1));
    assert.ok(Math.abs(off - centred) < 1e-9, `offset ${offset}: ${off}, centred ${centred}`);
  }
  // A kinematic body turns about its origin, so the offset is part of its reach.
  assert.ok(reach('kinematic', 0.45) > centred + 0.3);
});
