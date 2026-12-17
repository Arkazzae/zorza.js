// Orbit controller for viewers, editors and tools: yaw, pitch and distance around a target point,
// driven by mouse, touch, wheel and (optionally) keys. Handlers run only on input; updateOrbit(o, dt)
// eases what the input asked for, once per frame. Nothing allocates per frame.
//
// The pose (yaw, pitch, distance, target) is what applyOrbit shows, and writing it moves the camera at
// once. Input adds to `motion`, which updateOrbit applies over time (damping, inertia, focus moves); with
// damping 0 (the default) the input handler applies the change immediately. Each motion channel decays exponentially,
// applying the amount removed by decay keeps the pose independent of how the elapsed time is divided into steps.
//
// An orthographic camera shows what a perspective one at `distance` shows at the target's depth: applyOrbit
// sets its height to 2·distance·tan(fovY / 2), so zoom, pan and zoom to the cursor move the view the same way
// under both projections, and places it halfway through its depth range, where zoom moves no geometry
// across the near or far plane.

import type { Camera } from '../scene-contract/camera.ts';
import { clamp } from '../core/math/scalar.ts';

// Layout of Orbit.motion: three blocks of six channels (yaw, pitch, log distance, target x, y, z).
const INPUT = 0;   // what input asked for and has not reached the pose yet; eased at `damping`
const GLIDE = 6;   // the glide after a drag is released; eased at `inertia`
const FOCUS = 12;  // a focusOrbit move; eased at its own time
const FOCUS_TIME = 18, CURSOR_X = 19, CURSOR_Y = 20, ASPECT = 21;
// step's move and zoomShift's distance change go through these slots, not arguments: a double passed to a function
// V8 does not inline is boxed, one heap number a call, and whether step is inlined depends on what else the caller
// inlined (with the default budget an orbit loop inlined it alone, and under load not).
const STEP = 22, SHIFT = 23, MOTION = 24;
/** updateOrbit's factors for the three blocks, written at the top of each call. */
const KEEP = new Float64Array(3);

/**
 * The projection matrix of the camera each orbit was last applied to (applyOrbit), which updateCamera rewrites in
 * place: the cursor is read against it when input arrives, so it holds the projection of the frame on screen. A safe
 * area moves the target's image off the view's centre there, and zoomShift moves the target by the cursor's offset
 * from that image. Kept beside the Orbit, whose fields are public, its options derived from them.
 */
const lensOf = new WeakMap<Orbit, Float32Array>();

/** Pitch stays this far from straight up or down, where the view direction would be parallel to +Y. */
const PITCH_CAP = Math.PI / 2 - 1e-3;
/** A channel whose rest is below this (radians, log distance or world units) is finished. */
const SETTLED = 1e-7;
/** A key press acts like a drag of this many CSS pixels, and + or - like this much wheel deltaY. */
const KEY_PIXELS = 16, KEY_WHEEL = 100;
/** A drag released this many milliseconds after its last movement does not glide. */
const STILL_MS = 100;

export interface Orbit {
  /** Pose: azimuth about +Y in radians; 0 puts the camera on the +Z side of the target. */
  yaw: number;
  /** Pose: elevation in radians, positive above the target. */
  pitch: number;
  /**
   * Pose: distance from the camera to the target. For an orthographic camera it is the zoom: the view
   * height is 2·distance·tan(fovY / 2) and the camera sits (near + far) / 2 from the target.
   */
  distance: number;
  /** Pose: the point the camera looks at and orbits. */
  readonly target: Float32Array;
  /** Distance limits (default 0.5 and 100). */
  minDistance: number;
  maxDistance: number;
  /** Pitch limits in radians (default ±1.45); never beyond ±(π/2 − 0.001). */
  minPitch: number;
  maxPitch: number;
  /** Yaw limits in radians (default unbounded). */
  minYaw: number;
  maxYaw: number;
  /** The box the target stays in (default unbounded). */
  readonly minTarget: Float32Array;
  readonly maxTarget: Float32Array;
  /**
   * Seconds: input reaches the pose with this time constant (63 % after one, 95 % after three), and the
   * pose glides on by what is left when a drag ends. 0 (default): input moves the pose at once.
   */
  damping: number;
  /**
   * Seconds: when longer than `damping`, a released drag keeps its speed and slows with this time
   * constant, so a flick glides on. 0 (default): no glide beyond the damping.
   */
  inertia: number;
  enableRotate: boolean;
  /** Right-drag, Shift-drag and two-finger drag pan. */
  enablePan: boolean;
  /** Wheel, middle-drag and pinch zoom. */
  enableZoom: boolean;
  /** Arrow keys rotate, Shift and an arrow pans, + and - zoom (default off). */
  enableKeys: boolean;
  /** Radians per CSS pixel of drag (default 0.005). */
  rotateSpeed: number;
  /** 1 (default): the point under the cursor, at the target's depth, follows the cursor. */
  panSpeed: number;
  /** Distance factor exp(deltaY · zoomSpeed) per wheel event (default 0.001). */
  zoomSpeed: number;
  /** Wheel and pinch zoom towards the point under the cursor rather than the middle of the view. */
  zoomToCursor: boolean;
  /** Vertical field of view in radians that pan and zoom-to-cursor scale with; applyOrbit copies the camera's. */
  fovY: number;
  /** Motion still to apply (internal layout). updateOrbit applies it, stopOrbit clears it. */
  readonly motion: Float64Array;
}

/** Settings for createOrbit: any field of Orbit except the pose and `motion`. */
export type OrbitOptions = Partial<Omit<Orbit, 'yaw' | 'pitch' | 'distance' | 'target' | 'minTarget' | 'maxTarget' | 'motion'>> & {
  target?: ArrayLike<number>;
  minTarget?: ArrayLike<number>;
  maxTarget?: ArrayLike<number>;
};

export function createOrbit(yaw = 0.6, pitch = 0.35, distance = 6, options: OrbitOptions = {}): Orbit {
  const o: Orbit = {
    yaw, pitch, distance, target: new Float32Array(3),
    minDistance: options.minDistance ?? 0.5, maxDistance: options.maxDistance ?? 100,
    minPitch: options.minPitch ?? -1.45, maxPitch: options.maxPitch ?? 1.45,
    minYaw: options.minYaw ?? -Infinity, maxYaw: options.maxYaw ?? Infinity,
    minTarget: new Float32Array(3).fill(-Infinity), maxTarget: new Float32Array(3).fill(Infinity),
    damping: options.damping ?? 0, inertia: options.inertia ?? 0,
    enableRotate: options.enableRotate ?? true, enablePan: options.enablePan ?? true,
    enableZoom: options.enableZoom ?? true, enableKeys: options.enableKeys ?? false,
    rotateSpeed: options.rotateSpeed ?? 0.005, panSpeed: options.panSpeed ?? 1, zoomSpeed: options.zoomSpeed ?? 0.001,
    zoomToCursor: options.zoomToCursor ?? false, fovY: options.fovY ?? (50 * Math.PI) / 180,
    motion: new Float64Array(MOTION),
  };
  if (options.target) o.target.set(options.target);
  if (options.minTarget) o.minTarget.set(options.minTarget);
  if (options.maxTarget) o.maxTarget.set(options.maxTarget);
  o.motion[ASPECT] = 1;
  return o;
}

/**
 * Writes the orbit pose into the camera (allocation-free). An orthographic camera also receives its
 * height, 2·distance·tan(fovY / 2), and sits halfway between its near and far planes.
 */
export function applyOrbit(o: Orbit, cam: Camera): void {
  const ortho = cam.projection === 'orthographic';
  const r = ortho ? (cam.near + cam.far) * 0.5 : o.distance;
  const cp = Math.cos(o.pitch);
  const x = o.target[0] + Math.sin(o.yaw) * cp * r;
  const y = o.target[1] + Math.sin(o.pitch) * r;
  const z = o.target[2] + Math.cos(o.yaw) * cp * r;
  // Written here, not through lookAt: six doubles passed to a call V8 does not inline are boxed, 80 B a frame.
  cam.position[0] = x; cam.position[1] = y; cam.position[2] = z;
  cam.target[0] = o.target[0]; cam.target[1] = o.target[1]; cam.target[2] = o.target[2];
  if (ortho) cam.height = 2 * o.distance * Math.tan(cam.fovY / 2);
  o.fovY = cam.fovY;
  if (lensOf.get(o) !== cam.proj) lensOf.set(o, cam.proj);
}

/**
 * Moves the pose by the motion due over `dt` seconds: eased input, the glide after a release and a
 * focus move. Call it once per frame before applyOrbit when damping, inertia or an animated focusOrbit
 * is used. Returns true while motion remains (a page that draws on demand keeps drawing until false).
 */
export function updateOrbit(o: Orbit, dt: number): boolean {
  const m = o.motion;
  let moving = false;
  if (!(dt > 0)) {
    for (let i = 0; i < FOCUS_TIME; i++) if (m[i] !== 0) moving = true;
    return moving;
  }
  // What each block keeps over dt, read back from an array. Chosen per block from two fields and a slot, the time was a
  // value V8 kept boxed once a damping other than a number had gone through here: one to three heap numbers a call.
  const d = o.damping, g = o.inertia, f = m[FOCUS_TIME];
  KEEP[0] = d > 0 ? Math.exp(-dt / d) : 0;
  KEEP[1] = g > 0 ? Math.exp(-dt / g) : 0;
  KEEP[2] = f > 0 ? Math.exp(-dt / f) : 0;
  for (let b = INPUT; b <= FOCUS; b += 6) {
    const keep = KEEP[b / 6];
    for (let c = 0; c < 6; c++) {
      const v = m[b + c];
      if (v === 0) continue;
      let rest = v * keep;
      if (Math.abs(rest) < SETTLED) rest = 0;
      m[b + c] = rest;
      if (rest !== v) { m[STEP] = v - rest; step(o, c, b === INPUT); }
      if (m[b + c] !== 0) moving = true;
    }
  }
  return moving;
}

/**
 * Moves the target to (x, y, z) and the distance to `distance`, eased with the time constant `time`
 * (seconds, default `damping`; 0 jumps). Cancels pan and zoom still in motion; yaw and pitch are kept.
 * To frame a sphere of radius r: distance = r / Math.sin(fovY / 2).
 */
export function focusOrbit(o: Orbit, x: number, y: number, z: number, distance = o.distance, time = o.damping): void {
  const m = o.motion;
  for (let c = 2; c < 6; c++) { m[INPUT + c] = 0; m[GLIDE + c] = 0; m[FOCUS + c] = 0; }
  const d = clamp(distance, o.minDistance, o.maxDistance);
  if (!(time > 0)) {
    o.distance = d;
    o.target[0] = clamp(x, o.minTarget[0], o.maxTarget[0]);
    o.target[1] = clamp(y, o.minTarget[1], o.maxTarget[1]);
    o.target[2] = clamp(z, o.minTarget[2], o.maxTarget[2]);
    return;
  }
  m[FOCUS + 2] = d > 0 && o.distance > 0 ? Math.log(d / o.distance) : 0;
  m[FOCUS + 3] = x - o.target[0];
  m[FOCUS + 4] = y - o.target[1];
  m[FOCUS + 5] = z - o.target[2];
  m[FOCUS_TIME] = time;
}

/** Drops all motion still due (input not yet eased in, a glide, a focus move); the pose stays where it is. */
export function stopOrbit(o: Orbit): void {
  o.motion.fill(0, 0, FOCUS_TIME);
}

/**
 * Listens on `element` (usually the canvas): left-drag or one finger rotates; right-drag, Shift-drag or
 * two fingers pan; wheel, middle-drag or pinch zoom; keys on `keyTarget` (default the element, which then
 * needs a tabindex; pass window to take keys page-wide) when `enableKeys` is set. Sets the element's
 * touch-action to none while attached. Returns a detach function that removes every listener, releases
 * pointer capture and restores touch-action.
 */
export function attachOrbit(o: Orbit, element: HTMLElement, keyTarget: EventTarget = element): () => void {
  const NONE = 0, ROTATE = 1, PAN = 2, DOLLY = 3, PINCH = 4;
  const m = o.motion;
  const ids = [-1, -1], xs = [0, 0], ys = [0, 0];
  let count = 0, mode = NONE, touchDrag = false, spread = 0, midX = 0, midY = 0;
  // Drag speed for the glide when damping is 0: input per second, low-passed over about 50 ms.
  const before = new Float64Array(6), acc = new Float64Array(6), vel = new Float64Array(6);
  let accTime = 0;

  const height = (): number => Math.max(1, element.clientHeight);
  const cursorAt = (x: number, y: number): void => {
    const w = Math.max(1, element.clientWidth), h = height();
    // In NDC from the target's image: a perspective projection (w = -z) moves it by -proj[8], -proj[9], an
    // orthographic one (w = 1) by proj[12], proj[13]; a camera never applied or updated has neither.
    const p = lensOf.get(o), ortho = p === undefined || p[15] !== 0;
    m[CURSOR_X] = (2 * x) / w - 1 - (p === undefined ? 0 : ortho ? p[12] : -p[8]);
    m[CURSOR_Y] = 1 - (2 * y) / h - (p === undefined ? 0 : ortho ? p[13] : -p[9]);
    m[ASPECT] = w / h;
  };
  const done = (): void => { if (!(o.damping > 0)) settle(o); };
  const slot = (id: number): number => count > 0 && id === ids[0] ? 0 : count > 1 && id === ids[1] ? 1 : -1;
  const resetSpeed = (t: number): void => { acc.fill(0); vel.fill(0); accTime = t; };
  const glide = (t: number): void => {
    if (!(o.inertia > o.damping)) return;
    const fresh = t - accTime <= STILL_MS;
    for (let c = 0; c < 6; c++) {
      if (c === 2) continue;
      if (o.damping > 0) { m[GLIDE + c] += (m[INPUT + c] * o.inertia) / o.damping; m[INPUT + c] = 0; } // same speed, longer glide
      else if (fresh) m[GLIDE + c] += vel[c] * o.inertia;
    }
  };

  const down = (e: PointerEvent): void => {
    const touch = e.pointerType === 'touch';
    if (count === 0) {
      let next = NONE;
      if (touch) next = ROTATE;
      else if (e.button === 0) next = e.shiftKey || e.ctrlKey || e.metaKey ? PAN : ROTATE;
      else if (e.button === 1) next = DOLLY;
      else if (e.button === 2) next = PAN;
      if (!touch && !(next === ROTATE ? o.enableRotate : next === PAN ? o.enablePan : next === DOLLY && o.enableZoom)) return;
      mode = next; touchDrag = touch; count = 1;
      ids[0] = e.pointerId; xs[0] = e.clientX; ys[0] = e.clientY;
      m.fill(0, GLIDE, GLIDE + 6); // a grab stops a glide
      resetSpeed(e.timeStamp);
      if (mode === DOLLY) cursorAt(e.offsetX, e.offsetY);
    } else if (count === 1 && touch && touchDrag) {
      ids[1] = e.pointerId; xs[1] = e.clientX; ys[1] = e.clientY; count = 2; mode = PINCH;
      spread = Math.hypot(xs[0] - xs[1], ys[0] - ys[1]);
      midX = (xs[0] + xs[1]) / 2; midY = (ys[0] + ys[1]) / 2;
    } else return;
    element.setPointerCapture(e.pointerId);
  };

  const move = (e: PointerEvent): void => {
    const s = slot(e.pointerId);
    if (s < 0) return;
    const dx = e.clientX - xs[s], dy = e.clientY - ys[s];
    xs[s] = e.clientX; ys[s] = e.clientY;
    for (let c = 0; c < 6; c++) before[c] = m[INPUT + c];
    if (mode === ROTATE) {
      if (o.enableRotate) rotateBy(o, dx, dy);
    } else if (mode === PAN) {
      if (o.enablePan) panBy(o, dx, dy, height());
    } else if (mode === DOLLY) {
      if (o.enableZoom) m[INPUT + 2] += dy * o.zoomSpeed;
    } else if (mode === PINCH) {
      const cx = (xs[0] + xs[1]) / 2, cy = (ys[0] + ys[1]) / 2, d = Math.hypot(xs[0] - xs[1], ys[0] - ys[1]);
      if (o.enablePan) panBy(o, cx - midX, cy - midY, height());
      if (o.enableZoom && d > 0 && spread > 0) {
        cursorAt(cx - (e.clientX - e.offsetX), cy - (e.clientY - e.offsetY));
        m[INPUT + 2] += Math.log(spread / d);
      }
      midX = cx; midY = cy; spread = d;
    }
    if (mode === ROTATE || mode === PAN) {
      for (let c = 0; c < 6; c++) acc[c] += m[INPUT + c] - before[c];
      const span = (e.timeStamp - accTime) / 1000;
      if (span >= 0.002) {
        const a = 1 - Math.exp(-span / 0.05);
        for (let c = 0; c < 6; c++) { vel[c] += (acc[c] / span - vel[c]) * a; acc[c] = 0; }
        accTime = e.timeStamp;
      }
    }
    done();
  };

  const up = (e: PointerEvent): void => {
    const s = slot(e.pointerId);
    if (s < 0) return;
    if (element.hasPointerCapture(e.pointerId)) element.releasePointerCapture(e.pointerId);
    if (count === 2) { // back to one finger, which rotates from where it is
      if (s === 0) { ids[0] = ids[1]; xs[0] = xs[1]; ys[0] = ys[1]; }
      ids[1] = -1; count = 1; mode = ROTATE;
      resetSpeed(e.timeStamp);
      return;
    }
    if (e.type === 'pointerup' && (mode === ROTATE || mode === PAN)) glide(e.timeStamp);
    ids[0] = -1; count = 0; mode = NONE;
  };

  const wheel = (e: WheelEvent): void => {
    if (!o.enableZoom) return;
    e.preventDefault();
    const pixels = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1; // lines and pages to pixels
    cursorAt(e.offsetX, e.offsetY);
    m[INPUT + 2] += e.deltaY * pixels * o.zoomSpeed;
    done();
  };

  const menu = (e: Event): void => { if (o.enablePan) e.preventDefault(); };

  const key = (ev: Event): void => {
    const e = ev as KeyboardEvent;
    if (!o.enableKeys || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    // Each arrow moves the camera its way: Left acts like dragging right, Up like dragging down.
    const x = k === 'ArrowLeft' ? 1 : k === 'ArrowRight' ? -1 : 0;
    const y = k === 'ArrowUp' ? 1 : k === 'ArrowDown' ? -1 : 0;
    const z = k === '+' || k === '=' ? -1 : k === '-' || k === '_' ? 1 : 0;
    if (z !== 0) {
      if (!o.enableZoom) return;
      m[CURSOR_X] = 0; m[CURSOR_Y] = 0;
      m[INPUT + 2] += z * KEY_WHEEL * o.zoomSpeed;
    } else if (x !== 0 || y !== 0) {
      if (e.shiftKey ? !o.enablePan : !o.enableRotate) return;
      if (e.shiftKey) panBy(o, x * KEY_PIXELS, y * KEY_PIXELS, height());
      else rotateBy(o, x * KEY_PIXELS, y * KEY_PIXELS);
    } else return;
    e.preventDefault();
    done();
  };

  const touchAction = element.style.touchAction;
  element.style.touchAction = 'none'; // the page must not scroll or zoom under a touch drag
  element.addEventListener('pointerdown', down);
  element.addEventListener('pointermove', move);
  element.addEventListener('pointerup', up);
  element.addEventListener('pointercancel', up);
  element.addEventListener('lostpointercapture', up);
  element.addEventListener('wheel', wheel, { passive: false });
  element.addEventListener('contextmenu', menu);
  keyTarget.addEventListener('keydown', key);
  return () => {
    element.removeEventListener('pointerdown', down);
    element.removeEventListener('pointermove', move);
    element.removeEventListener('pointerup', up);
    element.removeEventListener('pointercancel', up);
    element.removeEventListener('lostpointercapture', up);
    element.removeEventListener('wheel', wheel);
    element.removeEventListener('contextmenu', menu);
    keyTarget.removeEventListener('keydown', key);
    for (let s = 0; s < count; s++) if (element.hasPointerCapture(ids[s])) element.releasePointerCapture(ids[s]);
    ids[0] = ids[1] = -1; count = 0; mode = NONE;
    m.fill(0, GLIDE, GLIDE + 6);
    element.style.touchAction = touchAction;
  };
}

/** Rotation input for a drag of (dx, dy) CSS pixels: dragging right turns the scene right. */
function rotateBy(o: Orbit, dx: number, dy: number): void {
  o.motion[INPUT] -= dx * o.rotateSpeed;
  o.motion[INPUT + 1] += dy * o.rotateSpeed;
}

/** Pan input for a drag of (dx, dy) CSS pixels on an element `height` pixels tall: the scene follows the cursor. */
function panBy(o: Orbit, dx: number, dy: number, height: number): void {
  const k = ((2 * o.distance * Math.tan(o.fovY / 2)) / height) * o.panSpeed;
  const sy = Math.sin(o.yaw), cy = Math.cos(o.yaw), sp = Math.sin(o.pitch), cp = Math.cos(o.pitch);
  // Camera right is (cy, 0, -sy) and camera up (-sy·sp, cp, -cy·sp); the target moves against the drag.
  const m = o.motion;
  m[INPUT + 3] += (-cy * dx - sy * sp * dy) * k;
  m[INPUT + 4] += cp * dy * k;
  m[INPUT + 5] += (sy * dx - cy * sp * dy) * k;
}

/** Applies all the input in motion at once (damping 0). */
function settle(o: Orbit): void {
  const m = o.motion;
  for (let c = 0; c < 6; c++) {
    const v = m[INPUT + c];
    if (v === 0) continue;
    m[INPUT + c] = 0;
    m[STEP] = v;
    step(o, c, true);
  }
}

/** Clears channel c in every block: it reached a limit. */
function stopChannel(m: Float64Array, c: number): void {
  m[INPUT + c] = 0; m[GLIDE + c] = 0; m[FOCUS + c] = 0;
}

/** Moves channel c of the pose by motion[STEP] within its limits; `input` zoom may move the target towards the cursor. */
function step(o: Orbit, c: number, input: boolean): void {
  const s = o.motion[STEP];
  if (c === 0) {
    const v = o.yaw + s, y = clamp(v, o.minYaw, o.maxYaw);
    if (y !== v) stopChannel(o.motion, 0);
    o.yaw = y;
  } else if (c === 1) {
    const v = o.pitch + s, p = clamp(v, Math.max(o.minPitch, -PITCH_CAP), Math.min(o.maxPitch, PITCH_CAP));
    if (p !== v) stopChannel(o.motion, 1);
    o.pitch = p;
  } else if (c === 2) {
    const d0 = o.distance, v = d0 * Math.exp(s), d = clamp(v, o.minDistance, o.maxDistance);
    if (d !== v) stopChannel(o.motion, 2);
    o.distance = d;
    if (input && o.zoomToCursor && d !== d0) { o.motion[SHIFT] = d0 - d; zoomShift(o); }
  } else {
    const i = c - 3, v = o.target[i] + s, t = clamp(v, o.minTarget[i], o.maxTarget[i]);
    if (t !== v) stopChannel(o.motion, c);
    o.target[i] = t;
  }
}

/**
 * Zoom to the cursor: the point under the cursor at the target's depth, target + d·K, stays put while
 * the distance changes by motion[SHIFT] (K is the cursor's offset in the view plane per unit of distance). The cursor
 * is in NDC from the target's image (lensOf), so a cursor on the target, or a key zoom (0, 0), leaves it in place.
 */
function zoomShift(o: Orbit): void {
  const m = o.motion, nx = m[CURSOR_X], ny = m[CURSOR_Y], dd = m[SHIFT];
  if (nx === 0 && ny === 0) return;
  const h = Math.tan(o.fovY / 2) * dd, w = h * m[ASPECT] * nx, u = h * ny;
  const sy = Math.sin(o.yaw), cy = Math.cos(o.yaw), sp = Math.sin(o.pitch), cp = Math.cos(o.pitch);
  const t = o.target;
  t[0] = clamp(t[0] + cy * w - sy * sp * u, o.minTarget[0], o.maxTarget[0]);
  t[1] = clamp(t[1] + cp * u, o.minTarget[1], o.maxTarget[1]);
  t[2] = clamp(t[2] - sy * w - cy * sp * u, o.minTarget[2], o.maxTarget[2]);
}
