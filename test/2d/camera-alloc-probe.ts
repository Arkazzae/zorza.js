// Run by camera.test.ts in a process of its own: fitting, zooming at a point, clamping, and picking
// allocate nothing per call, on a pixel-snapped camera and a smooth one, at a fractional device pixel ratio. The
// pointer positions, zooms and world points are heap numbers already (arrays of generic elements), as event
// coordinates are: a caller that unboxes a double and passes it to a call it did not inline boxes it again, which is
// the caller's allocation, not the engine's.

import { createEngine2D, fitCamera } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};
const width = 391, height = 739;
const { gl } = createFakeGl();
const { canvas } = new FakeCanvas(gl, width, height);
const engine = await createEngine2D(canvas, { backend: 'webgl2' });
engine.resize(width, height, 1.35);
const bounds = { x: 0.25, y: 0, width: 448, height: 252.5 };
const fit = { mode: 'cover' as const };
const zooms = generic(Array.from({ length: 64 }, (_, i) => 2.95 + i * 0.075));
const pointerX = generic([width * 0.63, width * 0.21, width * 0.5 + 0.25, 17.3]);
const pointerY = generic([height * 0.71, height * 0.33, 4.5, height - 1.75]);
const world = generic(Array.from({ length: 64 }, (_, i) => i * 7.25 + 0.5));
const point = { x: 0, y: 0 };

for (const pixelSnap of [true, false]) {
  const camera = engine.createCamera({ pixelSnap });
  const kind = pixelSnap ? 'snapped' : 'smooth';
  await checkExactHeap(`fitCamera, ${kind}`, frames => {
    for (let n = 0; n < frames; n++) fitCamera(engine, camera, bounds, fit);
  });
  await checkExactHeap(`zoomCameraAt and clampCamera, ${kind}`, frames => {
    for (let n = 0; n < frames; n++) {
      engine.zoomCameraAt(camera, pointerX[n & 3], pointerY[n & 3], zooms[n & 63]);
      engine.clampCamera(camera, bounds);
    }
  });
  await checkExactHeap(`screenToWorld and worldToScreen, ${kind}`, frames => {
    for (let n = 0; n < frames; n++) {
      engine.screenToWorld(camera, pointerX[n & 3], pointerY[n & 3], point);
      engine.worldToScreen(camera, world[n & 63], world[(n + 7) & 63], point);
    }
  });
}
if (point.x % 1 === 0) throw new Error(`degenerate projection: x ${point.x}`);
engine.destroy();
