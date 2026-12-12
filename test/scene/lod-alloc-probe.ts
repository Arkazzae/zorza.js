// Run by lod.test.ts in a process of its own: choosing the levels of many objects allocates nothing, as the camera
// moves, levels change and the projection switches; first with the camera outside every object, the usual case, then
// inside one of them as well.

import { createCamera, lookAt } from '../../src/scene-contract/camera.ts';
import { createLodPolicy, createLodState, selectLevels } from '../../src/scene/lod.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const policy = createLodPolicy({ switchDown: [200, 60, 20], switchUp: [240, 72, 24] });
const n = 64, centres = new Float32Array(n * 3), radii = new Float32Array(n).fill(2);
for (let i = 0; i < n; i++) centres.set([(i % 8) * 8, 0, Math.floor(i / 8) * 8 + 100], i * 3);
const state = createLodState(n), changed = new Int32Array(n);
const cam = createCamera();
const run = (frames: number): void => {
  for (let k = 0; k < frames; k++) {
    cam.projection = (k & 255) === 0 ? 'orthographic' : 'perspective';
    cam.height = 10 + (k % 300);
    lookAt(cam, 28, 10, 20 + (k % 400), 28, 0, 100);
    selectLevels(policy, cam, 1080, centres, radii, n, state, changed);
  }
};
// A boxed height costs 16 bytes an object, 1 KiB a frame. The camera outside every object comes first: a height boxed
// only while no object holds the camera no longer shows once the inside case has been seen.
checkFrameAllocations('selectLevels, camera outside every object', run, 4);
centres.set([28, 10, 220], 0); // on the camera's path: inside object 0 for some frames
checkFrameAllocations('selectLevels, camera inside an object', run, 4);
