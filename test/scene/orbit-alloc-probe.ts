// Run by orbit.test.ts in processes of its own, under each inlining flag set: updateOrbit and applyOrbit allocate
// nothing per frame while input, a glide, a focus ease and zoom to the cursor all move the orbit.
import { applyOrbit, attachOrbit, createOrbit, focusOrbit, updateOrbit, type Orbit } from '../../src/scene/orbit.ts';
import { createCamera } from '../../src/scene-contract/camera.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

/** The element attachOrbit listens on: listeners, pointer capture, size and style. */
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

const steps: number[] = [{} as unknown as number]; // tagged numbers: the harness must not box (see test/input/alloc-probe.ts)
steps.length = 0;
for (let i = 0; i < 1000; i++) steps.push(1 / 60 + (i % 3) * 1e-4);
const cam = createCamera();
const frames = (o: Orbit) => (n: number): void => {
  for (let i = 0; i < n; i++) {
    const m = o.motion;
    m[0] = 0.01; m[2] = 0.001; m[3] = 0.01; m[7] = 0.01; m[14] = 0.001; m[19] = 0.5; // input, glide, focus, cursor
    updateOrbit(o, steps[i % 1000]);
    applyOrbit(o, cam);
  }
};
const o = createOrbit(0, 0, 10, { damping: 0.1, inertia: 0.4, zoomToCursor: true });
attachOrbit(o, new FakeElement() as unknown as Parameters<typeof attachOrbit>[1]);
await checkExactHeap('updateOrbit and applyOrbit', frames(o));

// Orbits of other shapes through the same code first, one with a damping that is not a number (JavaScript can set
// one): V8 then kept each block's time constant boxed, a heap number a call in updateOrbit, as CI saw it in the test
// file's own process, where many orbits had gone through updateOrbit before this loop (48 B a frame).
const others = [createOrbit(), createOrbit(0, 0, 10, { damping: 0.1 }), createOrbit(0, 0, 10, { inertia: 0.3 }), createOrbit(0, 0, 10, { damping: 0.05, inertia: 0.4 })];
focusOrbit(others[0], 1, 2, 3, 5, 0.2);
(others[1] as unknown as { damping: unknown }).damping = undefined;
for (const p of others) frames(p)(20_000);
const q = createOrbit(0, 0, 10, { damping: 0.1, inertia: 0.4, zoomToCursor: true });
await checkExactHeap('updateOrbit and applyOrbit after orbits of other shapes', frames(q));
