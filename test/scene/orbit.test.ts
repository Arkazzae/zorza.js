import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOrbit, type Orbit, type OrbitOptions } from '../../src/scene/orbit.ts';
import { createCamera, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { clamp } from '../../src/core/math/scalar.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

// --- A fake element: listeners, pointer capture, size and style, and plain-object events --------------

type Listener = (e: object) => void;

class FakeTarget {
  readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, fn: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: Listener): void { this.listeners.get(type)?.delete(fn); }
  get listenerCount(): number { let n = 0; for (const s of this.listeners.values()) n += s.size; return n; }
  dispatch(type: string, init: Record<string, unknown> = {}): { defaultPrevented: boolean } {
    const e = { type, defaultPrevented: false, preventDefault(): void { e.defaultPrevented = true; }, timeStamp: 0, ...init };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
    return e;
  }
}

class FakeElement extends FakeTarget {
  clientWidth = 800;
  clientHeight = 600;
  readonly style = { touchAction: 'auto' };
  readonly captured = new Set<number>();
  setPointerCapture(id: number): void { this.captured.add(id); }
  releasePointerCapture(id: number): void { this.captured.delete(id); }
  hasPointerCapture(id: number): boolean { return this.captured.has(id); }
}

type Element = NonNullable<Parameters<typeof createOrbit>[1]>;
const asElement = (e: FakeElement): Element => e as unknown as Element;

/** An orbit on a fresh perspective camera (or `camera`), listening on `el` when one is given. */
const orbitOn = (el: FakeElement | null, options: OrbitOptions = {}, camera: Camera = createCamera()): Orbit =>
  createOrbit(camera, el === null ? null : asElement(el), options);
/** The motion block an orbit keeps beside its public fields (layout at the top of src/scene/orbit.ts). */
const motionOf = (o: Orbit): Float64Array => (o as unknown as { motion: Float64Array }).motion;
/** The pose numbers, for comparing two orbits. */
const pose = (o: Orbit): number[] => [o.yaw, o.pitch, o.distance, ...o.target];

/** A pointer at (x, y) on an element whose top-left corner is at client (0, 0). */
const at = (x: number, y: number, more: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ clientX: x, clientY: y, offsetX: x, offsetY: y, pointerId: 1, pointerType: 'mouse', button: 0, ...more });

/** Drags pointer 1 from (x0, y0) by (dx, dy) in `n` moves, 1/60 s apart from `t0` ms; releases unless `hold`. */
function drag(el: FakeElement, x0: number, y0: number, dx: number, dy: number, more: Record<string, unknown> = {}, n = 1, t0 = 0, hold = false): number {
  el.dispatch('pointerdown', at(x0, y0, { timeStamp: t0, ...more }));
  let t = t0;
  for (let i = 1; i <= n; i++) {
    t = t0 + (i * 1000) / 60;
    el.dispatch('pointermove', at(x0 + (dx * i) / n, y0 + (dy * i) / n, { timeStamp: t, ...more }));
  }
  if (!hold) el.dispatch('pointerup', at(x0 + dx, y0 + dy, { timeStamp: t, ...more }));
  return t;
}

/** Window coordinates in CSS pixels of world point p, through the orbit's camera as a perspective one. */
function project(o: Orbit, p: ArrayLike<number>, w = 800, h = 600): [number, number] {
  const cam = o.camera, projection = cam.projection;
  cam.projection = 'perspective';
  o.update(0);
  updateCamera(cam, w / h);
  cam.projection = projection;
  const m = cam.viewProj;
  const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
  const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  return [((x / cw + 1) / 2) * w, ((1 - y / cw) / 2) * h];
}

const near = (a: number, b: number, eps: number, what: string): void => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} vs ${b}`);

// --- Defaults, creation and the camera ---------------------------------------------------------------

/** Where the orbit's formula puts a perspective camera. */
const expected = (o: Orbit): Float32Array => {
  const cp = Math.cos(o.pitch);
  return new Float32Array([o.target[0] + Math.sin(o.yaw) * cp * o.distance, o.target[1] + Math.sin(o.pitch) * o.distance, o.target[2] + Math.cos(o.yaw) * cp * o.distance]);
};

test('orbit: defaults, and the pose is in the camera from creation on', () => {
  const camera = createCamera((40 * Math.PI) / 180);
  const o = createOrbit(camera, null);
  assert.ok(o.camera === camera);
  assert.equal(o.yaw, 0.6); assert.equal(o.pitch, 0.35); assert.equal(o.distance, 6);
  assert.equal(o.minDistance, 0.5); assert.equal(o.maxDistance, 100);
  assert.equal(o.minPitch, -1.45); assert.equal(o.maxPitch, 1.45);
  assert.equal(o.damping, 0); assert.equal(o.inertia, 0); assert.equal(o.enableKeys, false); assert.equal(o.zoomToCursor, false);
  assert.deepEqual([...camera.position], [...expected(o)], 'written on creation, before any update');
  assert.deepEqual([...camera.target], [0, 0, 0]);
  o.target.set([1, 2, 3]); o.yaw = -2.1; o.pitch = 0.7; o.distance = 9.3;
  assert.deepEqual([...camera.target], [0, 0, 0], 'fields reach the camera at the next update');
  assert.equal(o.update(1 / 60), false);
  assert.deepEqual([...camera.position], [...expected(o)]);
  assert.deepEqual([...camera.target], [1, 2, 3]);
  const opts = orbitOn(null, { yaw: 0.1, pitch: 0.2, distance: 4, damping: 0.1, target: [5, 6, 7], minTarget: [0, 0, 0], maxPitch: 1 });
  assert.equal(opts.yaw, 0.1); assert.equal(opts.pitch, 0.2); assert.equal(opts.distance, 4);
  assert.equal(opts.damping, 0.1); assert.deepEqual([...opts.target], [5, 6, 7]); assert.deepEqual([...opts.minTarget], [0, 0, 0]); assert.equal(opts.maxPitch, 1);
  assert.deepEqual([...opts.camera.position], [...expected(opts)], 'options reach the camera on creation');
});

test('orbit: update writes the camera for any dt, also with nothing in motion', () => {
  for (const dt of [0, -1, NaN, 1 / 60]) {
    const o = orbitOn(null);
    o.yaw = 1.1; o.distance = 3;
    o.camera.position.fill(0);
    assert.equal(o.update(dt), false);
    assert.deepEqual([...o.camera.position], [...expected(o)], `dt ${dt}`);
  }
});

test('orbit: the old call shapes throw and name the new one', () => {
  const call = createOrbit as unknown as (...args: unknown[]) => Orbit;
  assert.throws(() => call(), /createOrbit\(camera, canvas, options\) takes the camera first/);
  assert.throws(() => call(0.6, 0.35, 12, { damping: 0.1 }), /createOrbit\(camera, canvas, options\) takes the camera first/);
  assert.throws(() => call(createCamera(), { damping: 0.1 }), /canvas must be an element or null; pass the options third/);
});

test('orbit: without a canvas no listener is added, keyTarget included', () => {
  const keys = new FakeTarget();
  const o = orbitOn(null, { enableKeys: true, keyTarget: keys as unknown as EventTarget });
  assert.equal(keys.listenerCount, 0);
  o.remove(); o.remove();
  o.focus([1, 2, 3], { distance: 4, time: 0 });
  o.update(0);
  assert.deepEqual([...o.camera.target], [1, 2, 3], 'code still moves the camera');
});

test('orbit: a pointer that is already gone cannot be captured, and the drag goes on without the capture', () => {
  class Gone extends FakeElement {
    override setPointerCapture(): void { throw new DOMException('no active pointer', 'NotFoundError'); }
  }
  const el = new Gone(), o = orbitOn(el);
  const yaw = o.yaw;
  assert.doesNotThrow(() => drag(el, 100, 100, 50, 0));
  assert.notEqual(o.yaw, yaw, 'the moves after the press turned the view');
});

test('orbit: without damping a drag and the wheel move the pose in the handler, exactly as before', () => {
  const el = new FakeElement(), o = orbitOn(el);
  o.yaw = 0.25; o.pitch = 1.4; o.distance = 80; // written directly, as the viewer's cam= does
  drag(el, 100, 100, 37, 21);
  assert.equal(o.yaw, 0.25 - 37 * 0.005);
  assert.equal(o.pitch, clamp(1.4 + 21 * 0.005, -1.45, 1.45));
  let d = o.distance;
  for (const dy of [120, -53, 4000]) {
    el.dispatch('wheel', { deltaY: dy, deltaMode: 0, offsetX: 10, offsetY: 10 });
    d = clamp(d * Math.exp(dy * 0.001), 0.5, 100);
    assert.equal(o.distance, d);
  }
  assert.equal(o.distance, 100);
  assert.equal(o.update(1 / 60), false, 'nothing left for update');
});

test('orbit: update with nothing in motion changes no pose, whatever dt', () => {
  const o = orbitOn(null, { yaw: 1.234567, pitch: -0.4, distance: 150 }); // a distance outside the limits is not clamped by update
  o.target.set([0.1, 0.2, 0.3]);
  const before = pose(o);
  for (const dt of [0, -1, NaN, 1e-9, 1 / 60, 10, Infinity]) assert.equal(o.update(dt), false);
  assert.deepEqual(pose(o), before);
});

// --- Damping and inertia -----------------------------------------------------------------------------

test('orbit: damping eases input in, the same for any split of dt, and converges', () => {
  /** An orbit after the same rotate and wheel input, released long after: no glide. */
  const made = (): Orbit => {
    const el = new FakeElement(), o = orbitOn(el, { yaw: 0, pitch: 0, distance: 10, damping: 0.1 });
    drag(el, 100, 100, 200, 40, {}, 1, 0, true);
    el.dispatch('wheel', { deltaY: 300, deltaMode: 0, offsetX: 400, offsetY: 300 });
    el.dispatch('pointerup', at(300, 140, { timeStamp: 1000 }));
    return o;
  };
  const o = made();
  assert.equal(o.yaw, 0, 'nothing moves before update');
  const runs = [[0.1], Array<number>(100).fill(0.001), [0.013, 0.05, 0.007, 0.03]].map(steps => {
    const c = made();
    for (const dt of steps) c.update(dt);
    return c;
  });
  const k = 1 - Math.exp(-1);
  for (const c of runs) {
    near(c.yaw, -200 * 0.005 * k, 1e-12, 'yaw after 0.1 s');
    near(c.pitch, 40 * 0.005 * k, 1e-12, 'pitch after 0.1 s');
    near(c.distance, 10 * Math.exp(0.3 * k), 1e-11, 'distance after 0.1 s');
  }
  let frames = 0;
  while (o.update(1 / 60)) frames++;
  assert.ok(frames > 30 && frames < 200, `settles (${frames} frames)`);
  near(o.yaw, -1, 1e-6, 'yaw at rest'); near(o.pitch, 0.2, 1e-6, 'pitch at rest'); near(o.distance, 10 * Math.exp(0.3), 1e-5, 'distance at rest');
});

test('orbit: inertia glides a released flick on, slowing down; a drag held still does not glide', () => {
  /** An orbit after a 120 px flick, 10 px per frame at 60 Hz, released at once. */
  const flicked = (): [Orbit, number] => {
    const el = new FakeElement(), o = orbitOn(el, { yaw: 0, pitch: 0, distance: 10, inertia: 0.3 });
    return [o, drag(el, 100, 100, 120, 0, {}, 12)];
  };
  const [o, t] = flicked();
  near(o.yaw, -120 * 0.005, 1e-12, 'the drag itself moves the pose at once');
  const speed = (10 * 60) * 0.005;                                // rad/s of the drag
  const [a] = flicked(), [b] = flicked();
  a.update(0.2);
  for (let i = 0; i < 40; i++) b.update(0.005);
  near(a.yaw, b.yaw, 1e-12, 'glide independent of the step');
  const released = o.yaw;
  while (o.update(1 / 60));
  near(o.yaw - released, -speed * 0.3, speed * 0.3 * 0.1, 'glide ≈ release speed × inertia');
  // A drag that stops before it is released does not glide.
  const el2 = new FakeElement(), p = orbitOn(el2, { yaw: 0, pitch: 0, distance: 10, inertia: 0.3 });
  drag(el2, 100, 100, 120, 0, {}, 12, 0, true);
  el2.dispatch('pointerup', at(220, 100, { timeStamp: t + 250 }));
  assert.equal(p.update(1 / 60), false);
  // A new grab stops a glide.
  const el3 = new FakeElement(), q = orbitOn(el3, { yaw: 0, pitch: 0, distance: 10, inertia: 0.3 });
  drag(el3, 100, 100, 120, 0, {}, 12);
  q.update(1 / 60);
  el3.dispatch('pointerdown', at(0, 0, { timeStamp: 5000 }));
  const held = q.yaw;
  assert.equal(q.update(1 / 60), false);
  assert.equal(q.yaw, held);
});

test('orbit: with damping and longer inertia the speed carries over the release', () => {
  const el = new FakeElement(), o = orbitOn(el, { yaw: 0, pitch: 0, distance: 10, damping: 0.05, inertia: 0.4 });
  el.dispatch('pointerdown', at(0, 0, { timeStamp: 0 }));
  for (let i = 1; i <= 30; i++) { el.dispatch('pointermove', at(i * 10, 0, { timeStamp: i * 1000 / 60 })); o.update(1 / 60); }
  const y0 = o.yaw; o.update(1 / 600); const before = (o.yaw - y0) * 600;
  el.dispatch('pointerup', at(300, 0, { timeStamp: 500 }));
  const y1 = o.yaw; o.update(1 / 600); const after = (o.yaw - y1) * 600;
  near(after, before, Math.abs(before) * 0.02, 'pose speed across the release');
  while (o.update(1 / 60));
  assert.ok(o.yaw < -300 * 0.005 - 0.5, `glides past the dragged amount (${o.yaw})`);
});

// --- Pan, zoom and limits ---------------------------------------------------------------------------

test('orbit: right-drag and Shift-drag pan in the view plane; the point under the cursor follows it', () => {
  const el = new FakeElement(), o = orbitOn(el, { yaw: 0, pitch: 0, distance: 10 });
  o.camera.fovY = 0.73; // A change after creation must affect the very next pan.
  const fov = o.camera.fovY, perPixel = (2 * 10 * Math.tan(fov / 2)) / 600;
  drag(el, 400, 300, 100, 0, { button: 2 });
  near(o.target[0], -100 * perPixel, 1e-6, 'drag right moves the target left (yaw 0)');
  near(o.target[1], 0, 1e-7, 'no vertical move'); near(o.target[2], 0, 1e-7, 'no depth move');
  drag(el, 400, 300, 0, 50, { shiftKey: true });
  near(o.target[1], 50 * perPixel, 1e-6, 'drag down moves the target up');
  // Pan scales with distance, and follows yaw: at yaw π/2 screen right is -Z.
  const el2 = new FakeElement(), far = orbitOn(el2, { yaw: Math.PI / 2, pitch: 0, distance: 20 });
  far.camera.fovY = fov;
  drag(el2, 400, 300, 100, 0, { button: 2 });
  near(far.target[2], 100 * 2 * perPixel, 1e-5, 'twice as far, twice the pan; along +Z');
  near(far.target[0], 0, 1e-6, 'no x');
  // Grab: a world point under the cursor stays under it, at any yaw and pitch.
  const el3 = new FakeElement(), g = orbitOn(el3, { yaw: 0.7, pitch: 0.5, distance: 12 });
  const p = [g.target[0], g.target[1], g.target[2]];
  drag(el3, 400, 300, -90, 35, { button: 2 });
  const [sx, sy] = project(g, p);
  near(sx, 400 - 90, 1e-2, 'screen x'); near(sy, 300 + 35, 1e-2, 'screen y');
  // A right-drag with pan off does nothing (and is not captured).
  g.enablePan = false;
  const t0 = [...g.target];
  drag(el3, 400, 300, 50, 50, { button: 2, pointerId: 7 });
  assert.deepEqual([...g.target], t0);
});

test('orbit: limits on distance, pitch, yaw and target; motion stops at a limit', () => {
  const el = new FakeElement(), o = orbitOn(el, { yaw: 0, pitch: 0, distance: 5, minYaw: -0.5, maxYaw: 0.5, minPitch: -0.2, maxPitch: 3, maxTarget: [1, 1, 1] });
  el.dispatch('wheel', { deltaY: -1e5, deltaMode: 0, offsetX: 400, offsetY: 300 });
  assert.equal(o.distance, 0.5);
  el.dispatch('wheel', { deltaY: 1e5, deltaMode: 0, offsetX: 400, offsetY: 300 });
  assert.equal(o.distance, 100);
  drag(el, 0, 0, -1000, -1000);
  assert.equal(o.yaw, 0.5); assert.equal(o.pitch, -0.2);
  drag(el, 0, 0, 1000, 2000);
  assert.equal(o.yaw, -0.5); assert.equal(o.pitch, Math.PI / 2 - 1e-3, 'pitch never reaches straight down');
  drag(el, 0, 0, -1e5, 1e5, { button: 2 });
  assert.ok(o.target[0] <= 1 && o.target[1] <= 1 && o.target[2] <= 1, 'target inside its box');
  // With damping, a channel that hits a limit stops (no motion left to push against it).
  const el2 = new FakeElement(), d = orbitOn(el2, { yaw: 0, pitch: 0, distance: 5, damping: 0.1 });
  drag(el2, 0, 0, 0, 5000);
  d.update(0.05);
  assert.equal(d.pitch, 1.45);
  assert.equal(motionOf(d)[1], 0);
});

test('orbit: zoom to the cursor keeps the point under it, and stays put at a distance limit', () => {
  const el = new FakeElement(), o = orbitOn(el, { yaw: 0.4, pitch: 0.3, distance: 10, zoomToCursor: true });
  // The world point under (600, 150) at the target's depth.
  const h = Math.tan(o.camera.fovY / 2) * 10, nx = 2 * 600 / 800 - 1, ny = 1 - 2 * 150 / 600;
  const sy = Math.sin(o.yaw), cy = Math.cos(o.yaw), sp = Math.sin(o.pitch), cp = Math.cos(o.pitch);
  const w = h * (800 / 600) * nx, u = h * ny;
  const p = [o.target[0] + cy * w - sy * sp * u, o.target[1] + cp * u, o.target[2] - sy * w - cy * sp * u];
  const [x0, y0] = project(o, p);
  near(x0, 600, 1e-3, 'set-up x'); near(y0, 150, 1e-3, 'set-up y');
  el.dispatch('wheel', { deltaY: -400, deltaMode: 0, offsetX: 600, offsetY: 150 });
  assert.ok(o.distance < 10);
  const [x1, y1] = project(o, p);
  near(x1, 600, 1e-2, 'after zoom x'); near(y1, 150, 1e-2, 'after zoom y');
  o.distance = o.minDistance;
  const t = [...o.target];
  el.dispatch('wheel', { deltaY: -400, deltaMode: 0, offsetX: 600, offsetY: 150 });
  assert.deepEqual([...o.target], t, 'no shift without a distance change');
  // Lines (Firefox) count as 16 pixels.
  const el2 = new FakeElement(), l = orbitOn(el2, { yaw: 0, pitch: 0, distance: 10 });
  el2.dispatch('wheel', { deltaY: 3, deltaMode: 1, offsetX: 0, offsetY: 0 });
  near(l.distance, 10 * Math.exp(48 * 0.001), 1e-12, 'line mode');
});

test('orbit: an orthographic camera shows the target plane as a perspective one at the distance; pan and zoom to the cursor keep the grabbed point', () => {
  /** Window coordinates of p through the orbit's orthographic camera (near 0.5, far 300). */
  const projectOrtho = (o: Orbit, p: ArrayLike<number>, w = 800, h = 600): [number, number] => {
    o.update(0);
    updateCamera(o.camera, w / h);
    const m = o.camera.viewProj;
    const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
    return [((x + 1) / 2) * w, ((1 - y) / 2) * h];
  };
  const cam = createCamera({ projection: 'orthographic', near: 0.5, far: 300 });
  const el = new FakeElement(), o = orbitOn(el, { yaw: 0.7, pitch: 0.5, distance: 12, zoomToCursor: true }, cam);
  near(cam.height, 2 * 12 * Math.tan(cam.fovY / 2), 1e-12, 'height from the distance');
  const eye = Math.hypot(cam.position[0] - o.target[0], cam.position[1] - o.target[1], cam.position[2] - o.target[2]);
  near(eye, 150.25, 1e-4, 'halfway through the depth range');
  // A point on the plane through the target, square to the view, appears where the perspective view shows it.
  const sy = Math.sin(o.yaw), cy = Math.cos(o.yaw), sp = Math.sin(o.pitch), cp = Math.cos(o.pitch);
  const onPlane = (w: number, u: number, along = 0): number[] => [
    o.target[0] + cy * w - sy * sp * u + sy * cp * along, o.target[1] + cp * u + sp * along, o.target[2] - sy * w - cy * sp * u + cy * cp * along,
  ];
  const q = onPlane(2, -1.5);
  const [px, py] = project(o, q), [ox, oy] = projectOrtho(o, q);
  near(ox, px, 1e-3, 'x as in perspective'); near(oy, py, 1e-3, 'y as in perspective');
  // Pan: the target (and any point along the view axis behind it) follows the cursor.
  const p = onPlane(0, 0), behind = onPlane(0, 0, -40);
  drag(el, 400, 300, -90, 35, { button: 2 });
  for (const [what, pt] of [['target', p], ['behind', behind]] as const) {
    const [sx, sy2] = projectOrtho(o, pt);
    near(sx, 400 - 90, 1e-2, `${what} x`); near(sy2, 300 + 35, 1e-2, `${what} y`);
  }
  // Zoom to the cursor: the point under (600, 150) stays there, whatever its depth.
  const before = [onPlane(3, 2), onPlane(3, 2, 25)].map((pt) => ({ pt, at: projectOrtho(o, pt) }));
  el.dispatch('wheel', { deltaY: -400, deltaMode: 0, offsetX: before[0].at[0], offsetY: before[0].at[1] });
  assert.ok(o.distance < 12);
  for (const { pt, at: [x0, y0] } of before) {
    const [x1, y1] = projectOrtho(o, pt);
    near(x1, x0, 1e-2, 'after zoom x'); near(y1, y0, 1e-2, 'after zoom y');
  }
  // Zooming leaves the camera halfway through its depth range.
  o.update(0);
  near(Math.hypot(cam.position[0] - o.target[0], cam.position[1] - o.target[1], cam.position[2] - o.target[2]), 150.25, 1e-4, 'still halfway');
});

test('orbit: zoom to the cursor under a safe area measures the cursor from the target\'s image, in both projections', () => {
  // A 1780 × 1000 view (aspect 1.78) with a panel on its left: the safe area's centre, where the target appears,
  // is 0.3 right of the view's centre in NDC. 50° field of view, zoom 20 → 10.
  const W = 1780, H = 1000, fovY = (50 * Math.PI) / 180, safeArea = { x: 534, y: 0, width: 1246, height: H };
  for (const projection of ['perspective', 'orthographic'] as const) {
    const cam = createCamera({ projection, fovY, near: 0.5, far: 300, safeArea });
    const el = new FakeElement();
    el.clientWidth = W; el.clientHeight = H;
    const o = orbitOn(el, { yaw: 0.4, pitch: 0.3, distance: 20, zoomToCursor: true }, cam);
    /** Window pixels of p through the camera the orbit gives this frame. */
    const view = (p: ArrayLike<number>): [number, number] => {
      o.update(0);
      updateCamera(cam, W, H);
      const m = cam.viewProj;
      const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
      const cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
      return [((x / cw + 1) / 2) * W, ((1 - y / cw) / 2) * H];
    };
    // One frame drawn (update, then the camera's update), then the wheel: it reads that frame's projection.
    const target = [...o.target], [tx, ty] = view(target);
    near(tx, 0.65 * W, 1e-3, `${projection}: the target at the safe area's centre x`); near(ty, H / 2, 1e-3, `${projection}: y`);
    // The cursor on the target: the zoom leaves the target where it is (it moved 2.5 when the cursor was measured
    // from the view's centre), but for the shift's float32 rounding in the projection.
    el.dispatch('wheel', { deltaY: 1000 * Math.log(0.5), deltaMode: 0, offsetX: tx, offsetY: ty });
    near(o.distance, 10, 1e-9, `${projection}: distance`);
    for (let i = 0; i < 3; i++) near(o.target[i], target[i], 1e-5, `${projection}: target ${i}`);
    // The cursor beside it: the point under (1400, 300) at the target's depth stays under it.
    const h = Math.tan(fovY / 2) * o.distance, nx = (2 * 1400) / W - 1 - 0.3, ny = 1 - (2 * 300) / H;
    const sy = Math.sin(o.yaw), cy = Math.cos(o.yaw), sp = Math.sin(o.pitch), cp = Math.cos(o.pitch);
    const w = h * (W / H) * nx, u = h * ny;
    const p = [o.target[0] + cy * w - sy * sp * u, o.target[1] + cp * u, o.target[2] - sy * w - cy * sp * u];
    const [x0, y0] = view(p);
    near(x0, 1400, 1e-3, `${projection}: set-up x`); near(y0, 300, 1e-3, `${projection}: set-up y`);
    el.dispatch('wheel', { deltaY: -400, deltaMode: 0, offsetX: 1400, offsetY: 300 });
    const [x1, y1] = view(p);
    near(x1, 1400, 1e-2, `${projection}: after zoom x`); near(y1, 300, 1e-2, `${projection}: after zoom y`);
  }
});

test('orbit: touch: one finger rotates, two fingers pinch and pan', () => {
  const el = new FakeElement(), o = orbitOn(el, { yaw: 0, pitch: 0, distance: 10 });
  assert.equal(el.style.touchAction, 'none');
  const f = (id: number, x: number, y: number, t = 0): Record<string, unknown> => at(x, y, { pointerId: id, pointerType: 'touch', timeStamp: t });
  el.dispatch('pointerdown', f(1, 300, 300));
  el.dispatch('pointermove', f(1, 340, 300));
  near(o.yaw, -40 * 0.005, 1e-12, 'one finger rotates');
  el.dispatch('pointerdown', f(2, 500, 300));         // fingers 160 px apart, centre (420, 300)
  assert.equal(el.captured.size, 2);
  const yaw = o.yaw;
  el.dispatch('pointermove', f(2, 660, 300));         // 320 px apart: twice the spread
  near(o.distance, 5, 1e-12, 'spreading to twice the distance halves it');
  near(o.target[0], -Math.cos(yaw) * 80 * (2 * 10 * Math.tan(o.camera.fovY / 2)) / 600, 1e-6, 'the centre moved 80 px right: pan');
  assert.equal(o.yaw, yaw, 'two fingers do not rotate');
  el.dispatch('pointerup', f(1, 340, 300));
  el.dispatch('pointermove', f(2, 650, 300));         // the remaining finger rotates from where it is
  near(o.yaw, yaw + 10 * 0.005, 1e-12, 'back to rotating');
  el.dispatch('pointerup', f(2, 650, 300));
  assert.equal(el.captured.size, 0);
  // A mouse pointer does not join a touch, and a third finger is ignored.
  el.dispatch('pointerdown', f(3, 0, 0)); el.dispatch('pointerdown', f(4, 10, 0)); el.dispatch('pointerdown', f(5, 20, 0));
  assert.deepEqual([...el.captured].sort(), [3, 4]);
});

test('orbit: keys are off by default; on, arrows rotate, Shift-arrows pan, + and - zoom', () => {
  const el = new FakeElement(), win = new FakeTarget();
  const o = orbitOn(el, { yaw: 0, pitch: 0, distance: 10, keyTarget: win as unknown as EventTarget });
  assert.equal(el.listeners.get('keydown')?.size ?? 0, 0, 'keys on the key target only');
  assert.equal(win.dispatch('keydown', { key: 'ArrowLeft' }).defaultPrevented, false);
  assert.equal(o.yaw, 0);
  o.enableKeys = true;
  assert.equal(win.dispatch('keydown', { key: 'ArrowLeft' }).defaultPrevented, true);
  near(o.yaw, -16 * 0.005, 1e-12, 'Left moves the camera left (like dragging right)');
  win.dispatch('keydown', { key: 'ArrowUp' });
  near(o.pitch, 16 * 0.005, 1e-12, 'Up moves the camera up');
  win.dispatch('keydown', { key: 'ArrowLeft', shiftKey: true });
  assert.ok(o.target[0] < 0, 'Shift-Left pans the camera left');
  win.dispatch('keydown', { key: '+', shiftKey: true });
  near(o.distance, 10 * Math.exp(-0.1), 1e-12, '+ zooms in');
  win.dispatch('keydown', { key: '-' });
  near(o.distance, 10, 1e-12, '- zooms out');
  assert.equal(win.dispatch('keydown', { key: 'ArrowLeft', ctrlKey: true }).defaultPrevented, false, 'browser shortcuts pass');
  assert.equal(win.dispatch('keydown', { key: 'a' }).defaultPrevented, false);
});

test('orbit: focus jumps without damping and eases with a time', () => {
  const o = orbitOn(null, { yaw: 0.3, pitch: 0.2, distance: 10 });
  o.focus([1, 2, 3], { distance: 4 });
  assert.deepEqual([...o.target], [1, 2, 3]); assert.equal(o.distance, 4, 'jump');
  o.focus([0, 0, 1]);
  assert.deepEqual([...o.target], [0, 0, 1]); assert.equal(o.distance, 4, 'the distance stays without one');
  /** An orbit easing towards (5, 0, -5) at distance 2 with a time constant of 0.25 s. */
  const easing = (): Orbit => {
    const e = orbitOn(null, { yaw: 0.3, pitch: 0.2, distance: 10 });
    e.focus([5, 0, -5], { distance: 2, time: 0.25 });
    return e;
  };
  const a = easing(), b = easing();
  assert.deepEqual([...a.target], [0, 0, 0], 'eased: nothing before update');
  a.update(0.25);
  for (let i = 0; i < 25; i++) b.update(0.01);
  const k = 1 - Math.exp(-1);
  near(a.target[0], 5 * k, 1e-6, 'x after one time constant'); near(b.target[0], a.target[0], 1e-6, 'split');
  near(a.distance, 10 * Math.exp(Math.log(0.2) * k), 1e-9, 'distance eases in log space'); near(b.distance, a.distance, 1e-9, 'split');
  while (a.update(1 / 60));
  near(a.target[0], 5, 1e-5, 'arrives'); near(a.target[2], -5, 1e-5, 'arrives'); near(a.distance, 2, 1e-6, 'arrives');
  assert.equal(a.yaw, 0.3); assert.equal(a.pitch, 0.2);
  assert.deepEqual([...a.camera.target], [...a.target], 'the camera looks at where the focus arrived');
  a.focus([0, 0, 0], { distance: 1000, time: 0 });
  assert.equal(a.distance, 100, 'focus distance within the limits');
  a.focus([9, 9, 9], { distance: 50, time: 1 });
  a.stop();
  assert.equal(a.update(1), false);
  assert.deepEqual([...a.target], [0, 0, 0]);
});

test('orbit: remove takes every listener off, releases capture and restores touch-action, once', () => {
  for (const keys of [false, true]) {
    const el = new FakeElement(), win = new FakeTarget();
    el.style.touchAction = 'pan-y';
    const o = orbitOn(el, { yaw: 0, pitch: 0, distance: 10, enableKeys: keys, inertia: 0.5, keyTarget: win as unknown as EventTarget });
    assert.ok(el.listenerCount > 0 && win.listenerCount === 1);
    drag(el, 0, 0, 50, 0, {}, 5, 0, true);               // removed in the middle of a drag
    assert.equal(el.captured.size, 1);
    o.remove();
    assert.equal(el.listenerCount, 0); assert.equal(win.listenerCount, 0);
    assert.equal(el.captured.size, 0);
    assert.equal(el.style.touchAction, 'pan-y');
    const yaw = o.yaw;
    el.dispatch('pointermove', at(500, 0)); win.dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(o.yaw, yaw);
    assert.equal(o.update(1), false, 'no glide after remove');
    // A second remove does nothing: the page's own touch-action, set after the first, stays.
    el.style.touchAction = 'manipulation';
    o.remove();
    assert.equal(el.style.touchAction, 'manipulation');
  }
  // The default key target is the canvas itself.
  const el = new FakeElement(), o = orbitOn(el);
  assert.equal(el.listeners.get('keydown')?.size, 1);
  o.remove();
  assert.equal(el.listenerCount, 0);
});

test('orbit: no allocation per frame in orbit.update', async () => {
  const outputs = await checkAllocationProbe(new URL('./orbit-alloc-probe.ts', import.meta.url));
  for (const output of outputs) {
    assert.match(output, /"name":"orbit.update","sampledBytes":0,/);
    assert.match(output, /"name":"orbit.update after orbits of other shapes","sampledBytes":0,/);
  }
});

test('orbit: the development copy refuses an option that is not a finite number, by name', () => {
  const make = (options: Record<string, unknown>) => () => createOrbit(createCamera(), null, options as OrbitOptions);
  for (const name of ['yaw', 'pitch', 'distance', 'damping', 'inertia', 'rotateSpeed', 'panSpeed', 'zoomSpeed']) {
    for (const bad of [NaN, Infinity]) assert.throws(make({ [name]: bad }), new RegExp(`${name} is `), `${name} ${bad}`);
  }
  assert.throws(make({ target: [NaN, 0, 0] }), /target /);
  for (const name of ['minDistance', 'maxDistance', 'minPitch', 'maxPitch', 'minYaw', 'maxYaw']) assert.throws(make({ [name]: NaN }), new RegExp(`${name} `), name);
  for (const name of ['minTarget', 'maxTarget']) assert.throws(make({ [name]: [0, NaN, 0] }), new RegExp(`${name} `), name);
  // A limit may be infinite.
  createOrbit(createCamera(), null, { maxDistance: Infinity, minYaw: -Infinity, maxYaw: Infinity, minTarget: [-Infinity, 0, -Infinity] });
});
