// Run by queries.test.ts in a process of its own under each inlining flag set (checkAllocationProbe): ray casts and
// overlap queries through bodies of every shape, after hits and filters of other shapes went through the same code,
// allocate nothing a frame.

import assert from 'node:assert/strict';
import { World } from '../../src/physics/world.ts';
import { RayHit, QueryFilter, type QueryFilterOptions } from '../../src/physics/queries.ts';
import { boxShape, capsuleShape, compound, convexHull, cylinderShape, sphereShape, type Shape } from '../../src/physics/shapes.ts';
import { heightfield, triangleMesh } from '../../src/physics/mesh-builder.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const w = new World({ gravity: [0, 0, 0] });
const heights = new Float64Array(21 * 21);
for (let i = 0; i < heights.length; i++) heights[i] = 0.3 * Math.sin(i * 0.7);
w.createBody({ type: 'static', shape: heightfield(21, 21, heights, 1, 1), position: [-10, -2, -10] });
w.createBody({ type: 'static', shape: triangleMesh([-4, -1, -4, 4, -1, -4, 4, -1, 4, -4, -1, 4], [0, 2, 1, 0, 3, 2]), position: [0, 0, 0] });
const shapes: Shape[] = [
  boxShape(1, 1, 1), boxShape(1, 0.5, 1, 0.1), sphereShape(0.5), capsuleShape(0.3, 1), cylinderShape(0.4, 1),
  convexHull([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0.7, 0.7, 0.7]),
  compound([{ shape: sphereShape(0.3), position: [0, 0.4, 0] }, { shape: boxShape(0.5, 0.5, 0.5), position: [0, -0.3, 0] }]),
];
const bodies = shapes.map((shape, i) => w.createBody({ type: i % 2 ? 'dynamic' : 'kinematic', shape, position: [2 * i - 6, 0.5, 0] }));
w.createBody({ type: 'static', shape: boxShape(1, 1, 1), sensor: true, position: [0, 3, 0] });

const hit = new RayHit(), filter = new QueryFilter();
filter.excludeBody = bodies[3];
const masked: QueryFilterOptions = { mask: 0x7fffffff, includeSensors: true };
const out = new Int32Array(64);

// Hits and filters of other shapes first, as a game's other calls bring them: object literals, the object form.
const others: QueryFilterOptions[] = [{}, { mask: 1 }, { excludeStatic: true }, { includeSensors: true, excludeDynamic: true }, { excludeBody: bodies[0], mask: 0xffffffff }];
for (let k = 0; k < 500; k++) {
  const f = others[k % others.length];
  w.rayCast({ from: [2 * (k % 7) - 6, 5, 0.1], to: [2 * (k % 7) - 6, -5, 0.1], filter: f });
  w.rayCast(2 * (k % 7) - 6, 5, 0.1, 0, -1, 0, 10, hit, f);
  w.overlapAabb(-1, -1, -1, 1, 1, 1, out, f);
  w.overlapAabb({ min: [-1, -1, -1], max: [1, 1, 1], filter: f });
}
for (let i = 0; i < 7; i++) assert.ok(w.rayCast(2 * i - 6, 5, 0.1, 0, -1, 0, 10, hit, null), `the ray down at ${i} hits`);

// The rays' x as a game holds its own values: heap numbers already (an array of generic elements). A fraction the
// loop computed and passed to a call that is not inlined would be boxed by the caller, which is no cost of the query.
const xs: number[] = [];
for (let i = 0; i < 56; i++) xs.push(2 * (i >> 3) - 6 + 0.01 * ((i & 7) - 3));
xs.push(null as unknown as number); xs.pop();
let n = 0;
await checkExactHeap('rays down through every shape, filtered and not', frames => {
  for (let f = 0; f < frames; f++) {
    // One ray a shape, the three filters and two directions in turn: every pairing within six frames.
    for (let i = 0; i < 7; i++) {
      const x = xs[8 * i + (n & 7)], k = (n++ + i) % 6;
      if (k === 0) w.rayCast(x, 5, 0.1, 0, -1, 0, 10, hit, null);
      else if (k === 1) w.rayCast(x, 5, 0.1, 0.01, -1, 0.02, 10, hit, filter);
      else if (k === 2) w.rayCast(x, 5, 0.1, 0, -1, 0, 10, hit, masked);
      else if (k === 3) w.rayCast(x, 0.5, -3, 0, 0, 1, 10, hit, null);
      else if (k === 4) w.rayCast(x, 0.5, -3, 0, 0, 1, 10, hit, filter);
      else w.rayCast(x, 0.5, -3, 0, 0, 1, 10, hit, masked);
    }
    w.rayCast(-9.5, 3, -9.5, 0.3, -1, 0.2, 20, hit, null);
  }
});
await checkExactHeap('overlapAabb through every shape, filtered and not', frames => {
  for (let f = 0; f < frames; f++) {
    w.overlapAabb(-7, -3, -1, 7, 2, 1, out, null);
    w.overlapAabb(-7, -3, -1, 7, 2, 1, out, filter);
    w.overlapAabb(-7, -3, -1, 7, 4, 1, out, masked);
  }
});

