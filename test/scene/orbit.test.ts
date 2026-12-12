import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkFrameAllocations } from '../support/frame-allocations.ts';
import { applyOrbit, attachOrbit, createOrbit, focusOrbit, stopOrbit, updateOrbit, type Orbit } from '../../src/scene/orbit.ts';
import { createCamera, updateCamera } from '../../src/scene-contract/camera.ts';
import { clamp } from '../../src/core/math/scalar.ts';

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

type Element = Parameters<typeof attachOrbit>[1];
const asElement = (e: FakeElement): Element => e as unknown as Element;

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

const clone = (o: Orbit): Orbit => ({ ...o, target: o.target.slice(), minTarget: o.minTarget.slice(), maxTarget: o.maxTarget.slice(), motion: o.motion.slice() });

/** Window coordinates in CSS pixels of world point p, through the camera the orbit gives. */
function project(o: Orbit, p: ArrayLike<number>, w = 800, h = 600): [number, number] {
  const cam = createCamera();
  applyOrbit(o, cam);
  updateCamera(cam, w / h);
  const m = cam.viewProj;
  const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
  const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  return [((x / cw + 1) / 2) * w, ((1 - y / cw) / 2) * h];
}

const near = (a: number, b: number, eps: number, what: string): void => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} vs ${b}`);

// --- Defaults and the old behaviour ------------------------------------------------------------------

test('orbit: defaults as before, applyOrbit is the same formula', () => {
  const o = createOrbit();
  assert.equal(o.yaw, 0.6); assert.equal(o.pitch, 0.35); assert.equal(o.distance, 6);
  assert.equal(o.minDistance, 0.5); assert.equal(o.maxDistance, 100);
  assert.equal(o.minPitch, -1.45); assert.equal(o.maxPitch, 1.45);
  assert.equal(o.damping, 0); assert.equal(o.inertia, 0); assert.equal(o.enableKeys, false); assert.equal(o.zoomToCursor, false);
  o.target.set([1, 2, 3]); o.yaw = -2.1; o.pitch = 0.7; o.distance = 9.3;
  const cam = createCamera((40 * Math.PI) / 180);
  applyOrbit(o, cam);
  const cp = Math.cos(o.pitch);
  const want = [o.target[0] + Math.sin(o.yaw) * cp * o.distance, o.target[1] + Math.sin(o.pitch) * o.distance, o.target[2] + Math.cos(o.yaw) * cp * o.distance];
  assert.deepEqual([...cam.position], [...new Float32Array(want)]);
  assert.deepEqual([...cam.target], [1, 2, 3]);
  assert.equal(o.fovY, cam.fovY, 'applyOrbit records the field of view pan uses');
  const opts = createOrbit(0, 0, 4, { damping: 0.1, target: [5, 6, 7], minTarget: [0, 0, 0], maxPitch: 1 });
  assert.equal(opts.damping, 0.1); assert.deepEqual([...opts.target], [5, 6, 7]); assert.deepEqual([...opts.minTarget], [0, 0, 0]); assert.equal(opts.maxPitch, 1);
});

test('orbit: without damping a drag and the wheel move the pose in the handler, exactly as before', () => {
  const o = createOrbit(), el = new FakeElement();
  attachOrbit(o, asElement(el));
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
  assert.equal(updateOrbit(o, 1 / 60), false, 'nothing left for updateOrbit');
});

test('orbit: updateOrbit with nothing in motion changes nothing, whatever dt', () => {
  const o = createOrbit(1.234567, -0.4, 150); // a distance outside the limits is not clamped by update
  o.target.set([0.1, 0.2, 0.3]);
  const before = clone(o);
  for (const dt of [0, -1, NaN, 1e-9, 1 / 60, 10, Infinity]) assert.equal(updateOrbit(o, dt), false);
  assert.deepEqual(clone(o), before);
});

// --- Damping and inertia -----------------------------------------------------------------------------

test('orbit: damping eases input in, the same for any split of dt, and converges', () => {
  const o = createOrbit(0, 0, 10, { damping: 0.1 }), el = new FakeElement();
  attachOrbit(o, asElement(el));
  drag(el, 100, 100, 200, 40, {}, 1, 0, true);                 // rotate
  el.dispatch('wheel', { deltaY: 300, deltaMode: 0, offsetX: 400, offsetY: 300 });
  el.dispatch('pointerup', at(300, 140, { timeStamp: 1000 }));  // released long after: no glide
  assert.equal(o.yaw, 0, 'nothing moves before updateOrbit');
  const runs = [[0.1], Array<number>(100).fill(0.001), [0.013, 0.05, 0.007, 0.03]].map(steps => {
    const c = clone(o);
    for (const dt of steps) updateOrbit(c, dt);
    return c;
  });
  const k = 1 - Math.exp(-1);
  for (const c of runs) {
    near(c.yaw, -200 * 0.005 * k, 1e-12, 'yaw after 0.1 s');
    near(c.pitch, 40 * 0.005 * k, 1e-12, 'pitch after 0.1 s');
    near(c.distance, 10 * Math.exp(0.3 * k), 1e-11, 'distance after 0.1 s');
  }
  let frames = 0;
  while (updateOrbit(o, 1 / 60)) frames++;
  assert.ok(frames > 30 && frames < 200, `settles (${frames} frames)`);
  near(o.yaw, -1, 1e-6, 'yaw at rest'); near(o.pitch, 0.2, 1e-6, 'pitch at rest'); near(o.distance, 10 * Math.exp(0.3), 1e-5, 'distance at rest');
});

test('orbit: inertia glides a released flick on, slowing down; a drag held still does not glide', () => {
  const o = createOrbit(0, 0, 10, { inertia: 0.3 }), el = new FakeElement();
  attachOrbit(o, asElement(el));
  const t = drag(el, 100, 100, 120, 0, {}, 12);                   // 10 px per frame at 60 Hz
  near(o.yaw, -120 * 0.005, 1e-12, 'the drag itself moves the pose at once');
  const speed = (10 * 60) * 0.005;                                // rad/s of the drag
  const a = clone(o), b = clone(o);
  updateOrbit(a, 0.2);
  for (let i = 0; i < 40; i++) updateOrbit(b, 0.005);
  near(a.yaw, b.yaw, 1e-12, 'glide independent of the step');
  const released = o.yaw;
  while (updateOrbit(o, 1 / 60));
  near(o.yaw - released, -speed * 0.3, speed * 0.3 * 0.1, 'glide ≈ release speed × inertia');
  // A drag that stops before it is released does not glide.
  const p = createOrbit(0, 0, 10, { inertia: 0.3 }), el2 = new FakeElement();
  attachOrbit(p, asElement(el2));
  drag(el2, 100, 100, 120, 0, {}, 12, 0, true);
  el2.dispatch('pointerup', at(220, 100, { timeStamp: t + 250 }));
  assert.equal(updateOrbit(p, 1 / 60), false);
  // A new grab stops a glide.
  const q = createOrbit(0, 0, 10, { inertia: 0.3 }), el3 = new FakeElement();
  attachOrbit(q, asElement(el3));
  drag(el3, 100, 100, 120, 0, {}, 12);
  updateOrbit(q, 1 / 60);
  el3.dispatch('pointerdown', at(0, 0, { timeStamp: 5000 }));
  const held = q.yaw;
  assert.equal(updateOrbit(q, 1 / 60), false);
  assert.equal(q.yaw, held);
});

test('orbit: with damping and longer inertia the speed carries over the release', () => {
  const o = createOrbit(0, 0, 10, { damping: 0.05, inertia: 0.4 }), el = new FakeElement();
  attachOrbit(o, asElement(el));
  el.dispatch('pointerdown', at(0, 0, { timeStamp: 0 }));
  for (let i = 1; i <= 30; i++) { el.dispatch('pointermove', at(i * 10, 0, { timeStamp: i * 1000 / 60 })); updateOrbit(o, 1 / 60); }
  const y0 = o.yaw; updateOrbit(o, 1 / 600); const before = (o.yaw - y0) * 600;
  el.dispatch('pointerup', at(300, 0, { timeStamp: 500 }));
  const y1 = o.yaw; updateOrbit(o, 1 / 600); const after = (o.yaw - y1) * 600;
  near(after, before, Math.abs(before) * 0.02, 'pose speed across the release');
  while (updateOrbit(o, 1 / 60));
  assert.ok(o.yaw < -300 * 0.005 - 0.5, `glides past the dragged amount (${o.yaw})`);
});

// --- Pan, zoom and limits ---------------------------------------------------------------------------

test('orbit: right-drag and Shift-drag pan in the view plane; the point under the cursor follows it', () => {
  const o = createOrbit(0, 0, 10), el = new FakeElement();
  attachOrbit(o, asElement(el));
  const fov = o.fovY, perPixel = (2 * 10 * Math.tan(fov / 2)) / 600;
  drag(el, 400, 300, 100, 0, { button: 2 });
  near(o.target[0], -100 * perPixel, 1e-6, 'drag right moves the target left (yaw 0)');
  near(o.target[1], 0, 1e-7, 'no vertical move'); near(o.target[2], 0, 1e-7, 'no depth move');
  drag(el, 400, 300, 0, 50, { shiftKey: true });
  near(o.target[1], 50 * perPixel, 1e-6, 'drag down moves the target up');
  // Pan scales with distance, and follows yaw: at yaw π/2 screen right is -Z.
  const far = createOrbit(Math.PI / 2, 0, 20), el2 = new FakeElement();
  attachOrbit(far, asElement(el2));
  drag(el2, 400, 300, 100, 0, { button: 2 });
  near(far.target[2], 100 * 2 * perPixel, 1e-5, 'twice as far, twice the pan; along +Z');
  near(far.target[0], 0, 1e-6, 'no x');
  // Grab: a world point under the cursor stays under it, at any yaw and pitch.
  const g = createOrbit(0.7, 0.5, 12), el3 = new FakeElement();
  attachOrbit(g, asElement(el3));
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
  const o = createOrbit(0, 0, 5, { minYaw: -0.5, maxYaw: 0.5, minPitch: -0.2, maxPitch: 3, maxTarget: [1, 1, 1] }), el = new FakeElement();
  attachOrbit(o, asElement(el));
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
  const d = createOrbit(0, 0, 5, { damping: 0.1 }), el2 = new FakeElement();
  attachOrbit(d, asElement(el2));
  drag(el2, 0, 0, 0, 5000);
  updateOrbit(d, 0.05);
  assert.equal(d.pitch, 1.45);
  assert.equal(d.motion[1], 0);
});

test('orbit: zoom to the cursor keeps the point under it, and stays put at a distance limit', () => {
  const o = createOrbit(0.4, 0.3, 10, { zoomToCursor: true }), el = new FakeElement();
  attachOrbit(o, asElement(el));
  applyOrbit(o, createCamera());
  // The world point under (600, 150) at the target's depth.
  const cam = createCamera(); applyOrbit(o, cam); updateCamera(cam, 800 / 600);
  const h = Math.tan(o.fovY / 2) * 10, nx = 2 * 600 / 800 - 1, ny = 1 - 2 * 150 / 600;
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
  const l = createOrbit(0, 0, 10), el2 = new FakeElement();
  attachOrbit(l, asElement(el2));
  el2.dispatch('wheel', { deltaY: 3, deltaMode: 1, offsetX: 0, offsetY: 0 });
  near(l.distance, 10 * Math.exp(48 * 0.001), 1e-12, 'line mode');
});

test('orbit: an orthographic camera shows the target plane as a perspective one at the distance; pan and zoom to the cursor keep the grabbed point', () => {
  /** Window coordinates of p through an orthographic camera (near 0.5, far 300) driven by the orbit. */
  const projectOrtho = (o: Orbit, p: ArrayLike<number>, w = 800, h = 600): [number, number] => {
    const cam = createCamera({ projection: 'orthographic', near: 0.5, far: 300 });
    applyOrbit(o, cam);
    updateCamera(cam, w / h);
    const m = cam.viewProj;
    const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
    return [((x + 1) / 2) * w, ((1 - y) / 2) * h];
  };
  const o = createOrbit(0.7, 0.5, 12, { zoomToCursor: true }), el = new FakeElement();
  attachOrbit(o, asElement(el));
  const cam = createCamera({ projection: 'orthographic', near: 0.5, far: 300 });
  applyOrbit(o, cam);
  near(cam.height, 2 * 12 * Math.tan(o.fovY / 2), 1e-12, 'height from the distance');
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
  applyOrbit(o, cam);
  near(Math.hypot(cam.position[0] - o.target[0], cam.position[1] - o.target[1], cam.position[2] - o.target[2]), 150.25, 1e-4, 'still halfway');
});

test('orbit: zoom to the cursor under a safe area measures the cursor from the target\'s image, in both projections', () => {
  // A 1780 × 1000 view (aspect 1.78) with a panel on its left: the safe area's centre, where the target appears,
  // is 0.3 right of the view's centre in NDC. 50° field of view, zoom 20 → 10.
  const W = 1780, H = 1000, fovY = (50 * Math.PI) / 180, safeArea = { x: 534, y: 0, width: 1246, height: H };
  for (const projection of ['perspective', 'orthographic'] as const) {
    const cam = createCamera({ projection, fovY, near: 0.5, far: 300, safeArea });
    const o = createOrbit(0.4, 0.3, 20, { zoomToCursor: true }), el = new FakeElement();
    el.clientWidth = W; el.clientHeight = H;
    attachOrbit(o, asElement(el));
    /** Window pixels of p through the camera the orbit gives this frame. */
    const view = (p: ArrayLike<number>): [number, number] => {
      applyOrbit(o, cam);
      updateCamera(cam, W, H);
      const m = cam.viewProj;
      const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
      const cw = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
      return [((x / cw + 1) / 2) * W, ((1 - y / cw) / 2) * H];
    };
    // One frame drawn (applyOrbit, then the update), then the wheel: it reads that frame's projection.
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
  const o = createOrbit(0, 0, 10), el = new FakeElement();
  attachOrbit(o, asElement(el));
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
  near(o.target[0], -Math.cos(yaw) * 80 * (2 * 10 * Math.tan(o.fovY / 2)) / 600, 1e-6, 'the centre moved 80 px right: pan');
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
  const o = createOrbit(0, 0, 10), el = new FakeElement(), win = new FakeTarget();
  attachOrbit(o, asElement(el), win as unknown as Element);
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

test('orbit: focusOrbit jumps without damping and eases with a time', () => {
  const o = createOrbit(0.3, 0.2, 10);
  focusOrbit(o, 1, 2, 3, 4);
  assert.deepEqual([...o.target], [1, 2, 3]); assert.equal(o.distance, 4, 'jump');
  const a = createOrbit(0.3, 0.2, 10);
  focusOrbit(a, 5, 0, -5, 2, 0.25);
  assert.deepEqual([...a.target], [0, 0, 0], 'eased: nothing before updateOrbit');
  const b = clone(a);
  updateOrbit(a, 0.25);
  for (let i = 0; i < 25; i++) updateOrbit(b, 0.01);
  const k = 1 - Math.exp(-1);
  near(a.target[0], 5 * k, 1e-6, 'x after one time constant'); near(b.target[0], a.target[0], 1e-6, 'split');
  near(a.distance, 10 * Math.exp(Math.log(0.2) * k), 1e-9, 'distance eases in log space'); near(b.distance, a.distance, 1e-9, 'split');
  while (updateOrbit(a, 1 / 60));
  near(a.target[0], 5, 1e-5, 'arrives'); near(a.target[2], -5, 1e-5, 'arrives'); near(a.distance, 2, 1e-6, 'arrives');
  assert.equal(a.yaw, 0.3); assert.equal(a.pitch, 0.2);
  focusOrbit(a, 0, 0, 0, 1000, 0);
  assert.equal(a.distance, 100, 'focus distance within the limits');
  focusOrbit(a, 9, 9, 9, 50, 1);
  stopOrbit(a);
  assert.equal(updateOrbit(a, 1), false);
  assert.deepEqual([...a.target], [0, 0, 0]);
});

test('orbit: detach removes every listener, releases capture and restores touch-action', () => {
  for (const keys of [false, true]) {
    const o = createOrbit(0, 0, 10, { enableKeys: keys, inertia: 0.5 }), el = new FakeElement(), win = new FakeTarget();
    const detach = attachOrbit(o, asElement(el), win as unknown as Element);
    assert.ok(el.listenerCount > 0 && win.listenerCount === 1);
    drag(el, 0, 0, 50, 0, {}, 5, 0, true);               // detached in the middle of a drag
    assert.equal(el.captured.size, 1);
    detach();
    assert.equal(el.listenerCount, 0); assert.equal(win.listenerCount, 0);
    assert.equal(el.captured.size, 0);
    assert.equal(el.style.touchAction, 'auto');
    const yaw = o.yaw;
    el.dispatch('pointermove', at(500, 0)); win.dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(o.yaw, yaw);
    assert.equal(updateOrbit(o, 1), false, 'no glide after detach');
  }
  // The default key target is the element itself.
  const el = new FakeElement(), detach = attachOrbit(createOrbit(), asElement(el));
  assert.equal(el.listeners.get('keydown')?.size, 1);
  detach();
  assert.equal(el.listenerCount, 0);
});

test('orbit: no allocation per frame in updateOrbit and applyOrbit', () => {
  const steps: number[] = [{} as unknown as number]; // tagged numbers: the harness must not box (see test/input/alloc.test.ts)
  steps.length = 0;
  for (let i = 0; i < 1000; i++) steps.push(1 / 60 + (i % 3) * 1e-4);
  const o = createOrbit(0, 0, 10, { damping: 0.1, inertia: 0.4, zoomToCursor: true }), el = new FakeElement();
  attachOrbit(o, asElement(el));
  const cam = createCamera();
  const run = (n: number): void => {
    for (let i = 0; i < n; i++) {
      const m = o.motion;
      m[0] = 0.01; m[2] = 0.001; m[3] = 0.01; m[7] = 0.01; m[14] = 0.001; m[19] = 0.5; // input, glide, focus, cursor
      updateOrbit(o, steps[i % 1000]);
      applyOrbit(o, cam);
    }
  };
  checkFrameAllocations('updateOrbit and applyOrbit', run, 8);
});

test('orbit: still no allocation when V8 inlines less', () => {
  // How much V8 inlines into a loop depends on what else it inlined, and that on when its compiles land: under load the
  // check above once saw step's moves passed as arguments to a call left in place, boxed, 48 B a frame. The same check
  // with a smaller budget, where step and zoomShift stay calls, puts that case in every run.
  const r = spawnSync(process.execPath, ['--max-inlined-bytecode-size=100', '--test-name-pattern=^orbit: no allocation per frame in updateOrbit and applyOrbit$', fileURLToPath(import.meta.url)], {
    encoding: 'utf8', timeout: 120_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, // a run of its own, reporting in text
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /pass 1\n/, 'the check ran');
});
