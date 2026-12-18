import assert from 'node:assert/strict';
import { createCamera, updateCameraSize } from '../../src/scene-contract/camera.ts';
import { createOrbit } from '../../src/scene/orbit.ts';
import { checkExactHeap } from './exact-heap.ts';

const width = 960, height = 640;
const safeArea = { x: 0, y: 120, width, height };
const camera = createCamera({ projection: 'orthographic', near: 0.1, far: 100, safeArea });
const motion = createOrbit(camera, null, { yaw: 0.6, pitch: 0.55, distance: 37 });
await checkExactHeap('moving safe-area projection', frames => {
  for (let frame = 0; frame < frames; frame++) {
    camera.projection = frame % 2 === 0 ? 'perspective' : 'orthographic';
    motion.yaw = 0.6 + Math.sin(frame * 0.02) * 0.3;
    motion.update(0);
    safeArea.width = width * (0.88 + 0.12 * Math.cos((frame + 15) * 0.045));
    safeArea.height = height * (0.94 + 0.06 * Math.cos((frame + 15) * 0.06));
    updateCameraSize(camera, width, height);
  }
});
assert.ok(safeArea.width < width && safeArea.height < height);
