// Run by primitive-picking.test.ts in a process of its own: picking points, segments and a strip allocates nothing,
// as the cursor moves and hits change, in both projections.

import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { createPrimitiveHit, pickPrimitives, type PickPrimitiveSet } from '../../src/scene/primitive-picking.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const n = 64, positions = new Float32Array(n * 3);
for (let i = 0; i < n; i++) positions.set([(i % 8) - 4, Math.floor(i / 8) - 4, -10 - (i % 5)], i * 3);
const indices = new Uint16Array(n);
for (let i = 0; i < n; i++) indices[i] = (i * 7) % n;
const sets: PickPrimitiveSet[] = [
  { handle: 1, kind: 'points', positions, indices: null, first: 0, count: n, world, size: 6 },
  { handle: 2, kind: 'segments', positions, indices, first: 0, count: n, world, size: 3 },
  { handle: 3, kind: 'strip', positions, indices: null, first: 0, count: n, world, size: 2 },
];
const view = { x: 0, y: 0, width: 800, height: 600 };
const cam = createCamera({ near: 0.5, far: 100 });
lookAt(cam, 0, 0, 2, 0, 0, -10);
const hit = createPrimitiveHit();
let hits = 0;
checkFrameAllocations('pickPrimitives', frames => {
  for (let k = 0; k < frames; k++) {
    cam.projection = (k & 63) === 0 ? 'orthographic' : 'perspective';
    updateCamera(cam, 800 / 600);
    if (pickPrimitives(cam, view, (k * 13) % 800, (k * 7) % 600, sets, 3, hit, 1)) hits++;
  }
}, 4);
if (hits === 0) throw new Error('the probe never hit anything');
