// Run by orbit.test.ts in processes of its own, under each inlining flag set: orbit.update allocates nothing per frame
// while input, a glide, a focus ease and zoom to the cursor all move the orbit and it writes the camera.
import { createOrbit, type Orbit } from '../../src/scene/orbit.ts';
import { createCamera } from '../../src/scene-contract/camera.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

/** The canvas createOrbit listens on: listeners, pointer capture, size and style. */
class FakeElement {
  readonly listeners = new Map<string, Set<(e: object) => void>>();
  clientWidth = 800;
  clientHeight = 600;
  readonly style = { touchAction: 'auto' };
  readonly captured = new Set<number>();
  addEventListener(type: string, fn: (e: object) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: object) => void): void { this.listeners.get(type)?.delete(fn); }
  setPointerCapture(id: number): void { this.captured.add(id); }
  releasePointerCapture(id: number): void { this.captured.delete(id); }
  hasPointerCapture(id: number): boolean { return this.captured.has(id); }
}
type Canvas = NonNullable<Parameters<typeof createOrbit>[1]>;

const steps: number[] = [{} as unknown as number]; // tagged numbers: the harness must not box (see test/input/alloc-probe.ts)
steps.length = 0;
for (let i = 0; i < 1000; i++) steps.push(1 / 60 + (i % 3) * 1e-4);
const frames = (o: Orbit) => (n: number): void => {
  // The motion block beside the public fields (layout at the top of src/scene/orbit.ts): input, glide, focus, cursor.
  const m = (o as unknown as { motion: Float64Array }).motion;
  for (let i = 0; i < n; i++) {
    m[0] = 0.01; m[2] = 0.001; m[3] = 0.01; m[7] = 0.01; m[14] = 0.001; m[19] = 0.5;
    o.update(steps[i % 1000]);
  }
};
const o = createOrbit(createCamera(), new FakeElement() as unknown as Canvas, { yaw: 0, pitch: 0, distance: 10, damping: 0.1, inertia: 0.4, zoomToCursor: true });
await checkExactHeap('orbit.update', frames(o));

// Orbits of other shapes through the same code first, one with a damping that is not a number (JavaScript can set
// one): V8 then kept each block's time constant boxed, a heap number a call in update, as CI saw it in the test
// file's own process, where many orbits had gone through update before this loop (48 B a frame). One camera is
// orthographic, so both branches of the camera write have run.
const at = { yaw: 0, pitch: 0, distance: 10 };
const others = [
  createOrbit(createCamera(), null),
  createOrbit(createCamera(), null, { ...at, damping: 0.1 }),
  createOrbit(createCamera({ projection: 'orthographic', near: 0.5, far: 300 }), null, { ...at, inertia: 0.3 }),
  createOrbit(createCamera(), null, { ...at, damping: 0.05, inertia: 0.4 }),
];
others[0].focus([1, 2, 3], { distance: 5, time: 0.2 });
(others[1] as unknown as { damping: unknown }).damping = undefined;
for (const p of others) frames(p)(20_000);
const q = createOrbit(createCamera(), new FakeElement() as unknown as Canvas, { ...at, damping: 0.1, inertia: 0.4, zoomToCursor: true });
await checkExactHeap('orbit.update after orbits of other shapes', frames(q));
