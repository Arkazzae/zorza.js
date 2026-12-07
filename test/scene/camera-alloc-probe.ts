// Run by camera.test.ts in a process of its own: updateCamera allocates nothing per frame under either
// projection, switching between them every frame, with an orbit driving the orthographic camera's height.

import { createCamera, updateCamera } from '../../src/scene/camera.ts';
import { applyOrbit, createOrbit } from '../../src/scene/orbit.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const cam = createCamera({ projection: 'orthographic', near: 0.5, far: 300 }), orbit = createOrbit(0.7, 0.5, 12);
checkFrameAllocations('updateCamera and applyOrbit under both projections', frames => {
  for (let n = 0; n < frames; n++) {
    cam.projection = (n & 1) === 0 ? 'orthographic' : 'perspective';
    orbit.distance = 4 + (n & 1023) * 1e-2;
    applyOrbit(orbit, cam);
    updateCamera(cam, 1.5);
  }
}, 4);
