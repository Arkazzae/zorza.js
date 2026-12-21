// Run by controls.test.ts under each inlining flag set: update of the three controls allocates nothing while input is
// still easing and keys and a gamepad are held.
import { createArcball, createFlight, createMapControls, type FlightGamepad } from '../../src/scene/controls.ts';
import { createCamera } from '../../src/scene-contract/camera.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { FakeCanvas } from './fake-canvas.ts';

const steps: number[] = [{} as unknown as number]; // tagged numbers: the harness must not box
steps.length = 0;
for (let i = 0; i < 1000; i++) steps.push(1 / 60 + (i % 3) * 1e-4);
const motion = (o: object): Float64Array => (o as { motion: Float64Array }).motion;

const axes = [0.6, -0.8, 0.4, 0.3];
const buttons = Array.from({ length: 16 }, () => ({ value: 0.25, pressed: false }));
const pads: FlightGamepad[] = [{ connected: true, axes, buttons }];
for (const upright of [true, false]) {
  const flight = createFlight(createCamera(), new FakeCanvas().element, { damping: 0.1, upright, gamepads: () => pads });
  (flight as unknown as { held: number }).held = 1;
  await checkExactHeap(`flight.update upright ${upright}`, n => {
    const m = motion(flight);
    for (let i = 0; i < n; i++) { m[0] = 0.01; m[1] = 0.02; m[3] = 0.01; flight.update(steps[i % 1000]); }
  });
}

for (const projection of ['perspective', 'orthographic'] as const) {
  const camera = createCamera({ projection, near: 0.5, far: 300 });
  const map = createMapControls(camera, new FakeCanvas().element, { damping: 0.1 });
  await checkExactHeap(`map.update ${projection}`, n => {
    const m = motion(map);
    for (let i = 0; i < n; i++) { m[0] = 0.01; m[1] = -0.01; m[2] = 0.001; m[3] = 0.01; m[4] = 0.001; m[5] = 0.5; map.update(steps[i % 1000]); }
  });
  const ball = createArcball(camera, new FakeCanvas().element, { damping: 0.1 });
  await checkExactHeap(`arcball.update ${projection}`, n => {
    const m = motion(ball);
    for (let i = 0; i < n; i++) {
      m[0] = 0.01; m[1] = 0.01; m[2] = 0; m[3] = 1; m[4] = 0.01; m[7] = i & 1 ? 0.001 : -0.001;
      ball.update(steps[i % 1000]);
    }
  });
}
