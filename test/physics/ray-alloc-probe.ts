// Run by queries.test.ts in a process of its own: ray casts that hit boxes, rounded boxes, spheres, capsules,
// cylinders, triangle meshes and heightfields allocate nothing.

import assert from 'node:assert/strict';
import { World } from '../../src/physics/world.ts';
import { RayHit, QueryFilter } from '../../src/physics/queries.ts';
import { boxShape, capsuleShape, cylinderShape, sphereShape, type Shape } from '../../src/physics/shapes.ts';
import { heightfield } from '../../src/physics/mesh-builder.ts';
import { triangleMesh } from '../../src/physics/mesh-builder.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const at = (shape: Shape, position: number[] = [0, 0, 3]): World => {
  const w = new World({ gravity: [0, 0, 0] });
  w._createBody({ type: 'static', shape, position });
  return w;
};
// A 5 m step in the ground from z = 3 on.
const heights = new Float64Array(21 * 21);
for (let row = 13; row < 21; row++) heights.fill(5, row * 21, row * 21 + 21);
const worlds = [
  at(boxShape(4, 4, 0.2)), at(boxShape(4, 4, 0.4, 0.1)), at(sphereShape(1)), at(capsuleShape(1, 2)), at(cylinderShape(1, 2)),
  at(triangleMesh([-4, -4, 3, 4, -4, 3, 4, 6, 3, -4, 6, 3], [0, 1, 2, 0, 2, 3]), [0, 0, 0]),
  at(heightfield(21, 21, heights, 1, 1), [-10, -1, -10]),
];
const hit = new RayHit(), filter = new QueryFilter();
for (const w of worlds) assert.ok(w.rayCast(0.1, 0.2, 0.3, 0.05, 0.03, 0.99, 8, hit, filter), 'every ray hits');
checkFrameAllocations('rayCast hits', frames => {
  for (let f = 0; f < frames; f++) for (let i = 0; i < worlds.length; i++) worlds[i].rayCast(0.1, 0.2, 0.3, 0.05, 0.03, 0.99, 8, hit, filter);
}, 4);
