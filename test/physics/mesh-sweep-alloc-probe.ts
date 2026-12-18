// Run by mesh-sweep.test.ts in a process of its own under each inlining flag set (checkAllocationProbe): shape casts
// of every convex probe and closest points against a triangle mesh and a heightfield, hits, misses and starting
// overlaps, allocate nothing a frame.

import assert from 'node:assert/strict';
import { World } from '../../src/physics/world.ts';
import { PointHit, QueryFilter, ShapeHit } from '../../src/physics/queries.ts';
import { boxShape, capsuleShape, convexHull, cylinderShape, sphereShape } from '../../src/physics/shapes.ts';
import { heightfield, triangleMesh } from '../../src/physics/mesh-builder.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const w = new World({ gravity: [0, 0, 0] });
const heights = new Float64Array(41 * 41);
for (let i = 0; i < heights.length; i++) heights[i] = 0.3 * Math.sin(i * 0.37);
w.createBody({ type: 'static', shape: heightfield(41, 41, heights, 0.5, 0.5), position: [-10, -2, -10] });
const v: number[] = [], idx: number[] = [];
for (let k = 0; k <= 20; k++) for (let i = 0; i <= 20; i++) v.push(i * 0.4 - 4, 0.1 * Math.sin(i + k), k * 0.4 - 4);
for (let k = 0; k < 20; k++) for (let i = 0; i < 20; i++) { const a = k * 21 + i; idx.push(a, a + 21, a + 22, a, a + 22, a + 1); }
w.createBody({ type: 'kinematic', shape: triangleMesh(v, idx), position: [0, 1, 0], quaternion: [0, 0.0998, 0, 0.995] });

const probes = [sphereShape(0.3), capsuleShape(0.3, 1), boxShape(0.6, 0.4, 0.5), cylinderShape(0.3, 0.6),
  convexHull([0, 0, 0, 0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.5, 0.35, 0.35, 0.35])];
const rot = [0, 0, 0.0998, 0.995];
const hit = new ShapeHit(), point = new PointHit(), filter = new QueryFilter();
// From above the mesh, from above the field beside it, and from inside the mesh's floor.
const from = [[0.3, 3, 0.2], [-7, 2, -6], [1.1, 1.2, 0.7]];
// Each window covers every start and every probe equally. The two empty windows
// must match its allocation count exactly, then the sampler must find zero bytes.
const windowFrames = 6_000;
let n = 0;
for (const p of probes) for (const f of from) assert.ok(w.shapeCast(p, f, rot, 0.1, -1, 0.2, 6, hit, filter), 'every cast hits');
await checkExactHeap('shape casts against a mesh and a heightfield', frames => {
  for (let k = 0; k < frames; k++) {
    for (let i = 0; i < probes.length; i++) {
      const f = from[(n + i) % 3];
      w.shapeCast(probes[i], f, rot, 0.1, -1, 0.2, 6, hit, filter);
      w.shapeCast(probes[i], f, rot, 1, 0, 0.3, 4, hit, null);
    }
    n++;
  }
}, windowFrames, 'empty');
await checkExactHeap('closest points on a mesh and a heightfield', frames => {
  for (let k = 0; k < frames; k++) {
    w.closestPoint(0.3, 3, 0.2, 5, point, filter);
    w.closestPoint(-7, 0, -6, 5, point, null);
    w.closestPoint(-3.9, 1.3, 2.2, 0.5, point, filter);
  }
}, windowFrames, 'empty');
