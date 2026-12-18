// Run by camera.test.ts in a process of its own: updateCamera allocates nothing per frame under either
// projection, switching between them every frame, with an orbit driving the orthographic camera's height.

import { createCamera, updateCamera, updateCameraSize } from '../../src/scene-contract/camera.ts';
import { createOrbit } from '../../src/scene/orbit.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const cam = createCamera({ projection: 'orthographic', near: 0.5, far: 300 }), orbit = createOrbit(cam, null, { yaw: 0.7, pitch: 0.5, distance: 12 });
checkFrameAllocations('updateCamera and orbit.update under both projections', frames => {
  for (let n = 0; n < frames; n++) {
    cam.projection = (n & 1) === 0 ? 'orthographic' : 'perspective';
    orbit.distance = 4 + (n & 1023) * 1e-2;
    orbit.update(0);
    updateCamera(cam, 1.5);
  }
}, 4);

const area = { x: 0, y: 120, width: 800, height: 600 };
cam.safeArea = area;
checkFrameAllocations('updateCameraSize with an animated safe area under both projections', frames => {
  for (let n = 0; n < frames; n++) {
    cam.projection = (n & 1) === 0 ? 'orthographic' : 'perspective';
    area.x = n & 255;
    orbit.update(0);
    updateCameraSize(cam, 1280, 800);
  }
}, 4);
