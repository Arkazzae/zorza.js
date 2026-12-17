// Run by follow-camera.test.ts in a process of its own: updateFollowCamera with cameraObstruction allocates nothing
// per frame while a box wall, a triangle-mesh panel and a heightfield step each stand in the arm's way.

import assert from 'node:assert/strict';
import { createCamera } from '../../src/scene-contract/camera.ts';
import { createFollowCamera, updateFollowCamera } from '../../src/scene/follow-camera.ts';
import { World, boxShape, cameraObstruction, heightfield, triangleMesh } from '../../src/physics/index.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const zero = { gravity: [0, 0, 0] as [number, number, number] };
const wall = new World(zero);
wall._createBody({ type: 'static', shape: boxShape(8, 8, 0.2), position: [0, 0, 3] });
const panel = new World(zero);
panel._createBody({ type: 'static', shape: triangleMesh([-4, -4, 3, 4, -4, 3, 4, 6, 3, -4, 6, 3], [0, 1, 2, 0, 2, 3]) });
// A 5 m step in the ground from z = 3 on.
const heights = new Float64Array(21 * 21);
for (let row = 13; row < 21; row++) heights.fill(5, row * 21, row * 21 + 21);
const ridge = new World(zero);
ridge._createBody({ type: 'static', shape: heightfield(21, 21, heights, 1, 1), position: [-10, 0, -10] });
const probes = [wall, panel, ridge].map(world => cameraObstruction(world, { radius: 0.25 }));
const camera = createCamera(), rigs = probes.map(() => createFollowCamera({ turnWithTarget: true }));
// Turned 0.3 rad about +y.
const pose = new Float64Array([0, 0, 0, 0, Math.sin(0.15), 0, Math.cos(0.15)]);
for (let i = 0; i < 3; i++) {
  updateFollowCamera(rigs[i], camera, pose, 1 / 60, probes[i]);
  assert.ok(rigs[i].distance < 4, `rig ${i}: arm ${rigs[i].distance}`);
}
checkFrameAllocations('updateFollowCamera with cameraObstruction', frames => {
  for (let f = 0; f < frames; f++) {
    pose[0] = (f % 100) * 0.01;
    for (let i = 0; i < 3; i++) updateFollowCamera(rigs[i], camera, pose, 1 / 60, probes[i]);
  }
}, 4);
