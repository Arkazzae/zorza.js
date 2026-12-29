// Orbit controller for viewers, editors and tools: yaw, pitch and distance around a target point, driven by mouse,
// touch, wheel and (optionally) keys. Handlers run only on input; orbit.update(dt) eases what the input asked for and
// writes the camera, once per frame. Nothing allocates per frame.
//
// The pose (yaw, pitch, distance, target) is what update writes into the camera. Input adds to `motion`, which update
// applies over time (damping, inertia, focus moves); with damping 0 (the default) the input handler applies the change
// to the pose immediately. Each motion channel decays exponentially, applying the amount removed by decay keeps the
// pose independent of how the elapsed time is divided into steps.
//
// An orthographic camera shows what a perspective one at `distance` shows at the target's depth: the orbit sets its
// height to 2·distance·tan(fovY / 2), so zoom, pan and zoom to the cursor move the view the same way under both
// projections, and places it halfway through its depth range, where zoom moves no geometry across the near or far plane.

import type { Camera } from '../scene-contract/camera.ts';
import { clamp } from '../core/math/scalar.ts';
import { fail } from '../core/assert.ts';
import type { PointerClaim } from './pointer-claim.ts';
import { at, locate } from './pointer-place.ts';

// Layout of OrbitControl.motion: three blocks of six channels (yaw, pitch, log distance, target x, y, z).
const INPUT = 0;   // what input asked for and has not reached the pose yet; eased at `damping`
const GLIDE = 6;   // the glide after a drag is released; eased at `inertia`
const FOCUS = 12;  // a focus move; eased at its own time
const FOCUS_TIME = 18, CURSOR_X = 19, CURSOR_Y = 20, ASPECT = 21;
// step's move and zoomShift's distance change go through these slots, not arguments: a double passed to a function
// V8 does not inline is boxed, one heap number a call, and whether step is inlined depends on what else the caller
// inlined (with the default budget an orbit loop inlined it alone, and under load not).
const STEP = 22, SHIFT = 23, MOTION = 24;
/** update's factors for the three blocks, written at the top of each call. */
const KEEP = new Float64Array(3);

/** Pitch stays this far from straight up or down, where the view direction would be parallel to +Y. */
const PITCH_CAP = Math.PI / 2 - 1e-3;
/** A channel whose rest is below this (radians, log distance or world units) is finished. */
const SETTLED = 1e-7;
/** A key press acts like a drag of this many CSS pixels, and + or - like this much wheel deltaY. */
const KEY_PIXELS = 16, KEY_WHEEL = 100;
/** A drag released this many milliseconds after its last movement does not glide. */
const STILL_MS = 100;

/**
 * A camera that turns around a target point, made by {@link createOrbit}. Its fields are plain numbers that your code
 * may read and write at any time (`orbit.yaw += 0.1`); the next {@link Orbit.update} writes them into the camera.
 */
export interface Orbit {
  /** The camera the orbit writes into. */
  readonly camera: Camera;
  /**
   * Azimuth about +Y, in radians. 0 puts the camera on the +Z side of the target.
   * @default 0.6
   */
  yaw: number;
  /**
   * Elevation in radians, positive above the target. Input keeps it within `minPitch` and `maxPitch`.
   * @default 0.35
   */
  pitch: number;
  /**
   * Distance from the camera to the target, in world units. On an orthographic camera it is the zoom: the view height
   * is 2·distance·tan(fovY / 2), and the camera sits (near + far) / 2 from the target.
   * @default 6
   */
  distance: number;
  /**
   * The point the camera looks at and turns around, in world units. Change it in place: `orbit.target.set([0, 1, 0])`.
   * @default [0, 0, 0]
   */
  readonly target: Float32Array;
  /**
   * Nearest distance that input, `update` and `focus` allow, in world units.
   * @default 0.5
   */
  minDistance: number;
  /**
   * Farthest distance that input, `update` and `focus` allow, in world units.
   * @default 100
   */
  maxDistance: number;
  /**
   * Lowest pitch in radians. Never below −(π/2 − 0.001).
   * @default -1.45
   */
  minPitch: number;
  /**
   * Highest pitch in radians. Never above π/2 − 0.001.
   * @default 1.45
   */
  maxPitch: number;
  /**
   * Lowest yaw in radians.
   * @default -Infinity
   */
  minYaw: number;
  /**
   * Highest yaw in radians.
   * @default Infinity
   */
  maxYaw: number;
  /**
   * Lower corner of the box the target stays in, in world units.
   * @default [-Infinity, -Infinity, -Infinity]
   */
  readonly minTarget: Float32Array;
  /**
   * Upper corner of the box the target stays in, in world units.
   * @default [Infinity, Infinity, Infinity]
   */
  readonly maxTarget: Float32Array;
  /**
   * Seconds. Input reaches the pose with this time constant: 63 % after one, 95 % after three. When a drag ends, the
   * pose glides on by what is left. 0 moves the pose at once.
   * @default 0
   */
  damping: number;
  /**
   * Seconds. When longer than `damping`, a released drag keeps its speed and slows down with this time constant, so a
   * flick glides on. 0 adds no glide beyond the damping.
   * @default 0
   */
  inertia: number;
  /**
   * Whether a left drag or one finger turns the camera.
   * @default true
   */
  enableRotate: boolean;
  /**
   * Whether a right drag, a Shift drag or two fingers move the target.
   * @default true
   */
  enablePan: boolean;
  /**
   * Whether the wheel, a middle drag or a pinch zooms.
   * @default true
   */
  enableZoom: boolean;
  /**
   * Whether keys move the camera: arrows turn it, Shift and an arrow pans, + and − zoom.
   * @default false
   */
  enableKeys: boolean;
  /**
   * Radians of turn per CSS pixel of drag.
   * @default 0.005
   */
  rotateSpeed: number;
  /**
   * Factor on panning. At 1 the point under the cursor, at the target's depth, follows the cursor.
   * @default 1
   */
  panSpeed: number;
  /**
   * Zoom per wheel event: the distance is multiplied by exp(deltaY · zoomSpeed), deltaY in CSS pixels.
   * @default 0.001
   */
  zoomSpeed: number;
  /**
   * Whether the wheel and a pinch zoom towards the point under the cursor instead of the middle of the view. The
   * cursor is measured from where the camera's last `updateCamera` showed the target, so a safe area is respected.
   * @default false
   */
  zoomToCursor: boolean;
  /**
   * Lets another tool, such as a transform gizmo, take a pointer before the orbit sees it.
   * @default null
   */
  claimPointer: PointerClaim | null;
  /**
   * Moves the pose by the motion due over `dt` seconds (eased input, the glide after a release, a focus move) and writes
   * the pose into the camera. Call it once per frame before the camera is drawn; with `dt` 0 it only writes the camera.
   * Allocates nothing.
   * @param dt Seconds since the last call. 0, a negative number or NaN moves nothing.
   * @returns Whether motion remains. A page that draws on demand keeps drawing until it returns false.
   */
  update(dt: number): boolean;
  /**
   * Moves the target to `point` and, with `distance`, the distance. Pan and zoom still in motion stop; yaw and pitch
   * stay. To frame a sphere of radius r, pass `distance: r / Math.sin(camera.fovY / 2)`.
   * @param point The new target, in world units.
   * @param options `distance` in world units, kept within the limits (default: the current distance). `time` in
   * seconds is the time constant of the move (default `damping`); 0 jumps at once.
   */
  focus(point: ArrayLike<number>, options?: { distance?: number; time?: number }): void;
  /** Drops all motion still due: input not yet eased in, a glide, a focus move. The pose stays where it is. */
  stop(): void;
  /**
   * Takes the orbit's listeners off the canvas and the key target, releases pointer capture and restores the canvas's
   * `touch-action`. `update` keeps working, for a camera that code moves. A second call does nothing.
   */
  remove(): void;
}

/** Settings for {@link createOrbit}: the starting pose, the limits and the input options of {@link Orbit}. */
export interface OrbitOptions {
  /** @default 0.6 */
  yaw?: number;
  /** @default 0.35 */
  pitch?: number;
  /** @default 6 */
  distance?: number;
  /** Three numbers, world units. @default [0, 0, 0] */
  target?: ArrayLike<number>;
  /** @default 0.5 */
  minDistance?: number;
  /** @default 100 */
  maxDistance?: number;
  /** @default -1.45 */
  minPitch?: number;
  /** @default 1.45 */
  maxPitch?: number;
  /** @default -Infinity */
  minYaw?: number;
  /** @default Infinity */
  maxYaw?: number;
  /** Three numbers, world units. @default [-Infinity, -Infinity, -Infinity] */
  minTarget?: ArrayLike<number>;
  /** Three numbers, world units. @default [Infinity, Infinity, Infinity] */
  maxTarget?: ArrayLike<number>;
  /** @default 0 */
  damping?: number;
  /** @default 0 */
  inertia?: number;
  /** @default true */
  enableRotate?: boolean;
  /** @default true */
  enablePan?: boolean;
  /** @default true */
  enableZoom?: boolean;
  /** @default false */
  enableKeys?: boolean;
  /** @default 0.005 */
  rotateSpeed?: number;
  /** @default 1 */
  panSpeed?: number;
  /** @default 0.001 */
  zoomSpeed?: number;
  /** @default false */
  zoomToCursor?: boolean;
  /** @default null */
  claimPointer?: PointerClaim | null;
  /**
   * Where the orbit listens for keys when `enableKeys` is on. The canvas then needs a `tabindex`; pass `window` to take
   * keys page-wide. Without a canvas no key is read.
   * @default the canvas
   */
  keyTarget?: EventTarget;
}

/**
 * Makes an orbit camera: yaw, pitch and distance around a target point. It writes the pose into `camera` at once, so
 * the first frame is right, and again on every {@link Orbit.update}.
 *
 * On `canvas` a left drag or one finger turns the camera, a right drag, a Shift drag or two fingers pan, and the wheel,
 * a middle drag or a pinch zoom. The orbit sets the canvas's `touch-action` to `none` until {@link Orbit.remove}.
 *
 * @param camera The camera to move.
 * @param canvas The element that takes the input, usually the engine's canvas. `null` for a camera that only your
 * code moves: no listener is added.
 * @param options Starting pose, limits and input settings; every field has the default of the {@link Orbit} field.
 * @example
 * const camera = engine.createCamera();
 * const orbit = createOrbit(camera, canvas, { target: [0, 0.5, 0], distance: 6, damping: 0.08 });
 * engine.start(scene, camera, dt => { orbit.update(dt); });
 */
export function createOrbit(camera: Camera, canvas: HTMLElement | null, options: OrbitOptions = {}): Orbit {
  // development only {
  if (typeof camera !== 'object' || camera === null || !(camera.position instanceof Float32Array)) {
    fail('createOrbit(camera, canvas, options) takes the camera first; createOrbit(yaw, pitch, distance), attachOrbit, updateOrbit and applyOrbit are gone');
  }
  if (canvas !== null && typeof (canvas as { addEventListener?: unknown }).addEventListener !== 'function') {
    fail('createOrbit(camera, canvas, options): canvas must be an element or null; pass the options third');
  }
  // One NaN in the pose or a speed reaches the camera and stays there. A limit may be infinite.
  for (const name of ['yaw', 'pitch', 'distance', 'damping', 'inertia', 'rotateSpeed', 'panSpeed', 'zoomSpeed'] as const) {
    const v = options[name];
    if (v !== undefined && !Number.isFinite(v)) fail(`createOrbit: ${name} is ${v}, not a finite number`);
  }
  if (options.target && ![0, 1, 2].every(i => Number.isFinite(options.target![i]))) fail('createOrbit: target is not three finite numbers');
  for (const name of ['minDistance', 'maxDistance', 'minPitch', 'maxPitch', 'minYaw', 'maxYaw'] as const) {
    if (Number.isNaN(options[name])) fail(`createOrbit: ${name} is NaN`);
  }
  for (const name of ['minTarget', 'maxTarget'] as const) {
    const v = options[name];
    if (v && [0, 1, 2].some(i => Number.isNaN(v[i]))) fail(`createOrbit: ${name} holds NaN`);
  }
  // } development only
  return new OrbitControl(camera, canvas, options);
}

class OrbitControl implements Orbit {
  readonly camera: Camera;
  // −0 and Infinity are heap numbers, so V8 gives these fields a double representation from the start and stores later
  // values in place. A field declared without a value starts as undefined, and every fraction written to it is boxed.
  yaw = -0;
  pitch = -0;
  distance = -0;
  readonly target = new Float32Array(3);
  minDistance = -0;
  maxDistance = -0;
  minPitch = -0;
  maxPitch = -0;
  minYaw = -Infinity;
  maxYaw = Infinity;
  readonly minTarget = new Float32Array(3).fill(-Infinity);
  readonly maxTarget = new Float32Array(3).fill(Infinity);
  damping = -0;
  inertia = -0;
  enableRotate = true;
  enablePan = true;
  enableZoom = true;
  enableKeys = false;
  rotateSpeed = -0;
  panSpeed = -0;
  zoomSpeed = -0;
  zoomToCursor = false;
  claimPointer: PointerClaim | null = null;
  /** Motion still to apply (layout at the top of the file). update applies it, stop clears it. */
  readonly motion = new Float64Array(MOTION);
  /** Takes the listeners off; null without a canvas or after remove. */
  #detach: (() => void) | null = null;

  constructor(camera: Camera, canvas: HTMLElement | null, options: OrbitOptions) {
    this.camera = camera;
    this.yaw = options.yaw ?? 0.6;
    this.pitch = options.pitch ?? 0.35;
    this.distance = options.distance ?? 6;
    this.minDistance = options.minDistance ?? 0.5;
    this.maxDistance = options.maxDistance ?? 100;
    this.minPitch = options.minPitch ?? -1.45;
    this.maxPitch = options.maxPitch ?? 1.45;
    this.minYaw = options.minYaw ?? -Infinity;
    this.maxYaw = options.maxYaw ?? Infinity;
    this.damping = options.damping ?? 0;
    this.inertia = options.inertia ?? 0;
    this.enableRotate = options.enableRotate ?? true;
    this.enablePan = options.enablePan ?? true;
    this.enableZoom = options.enableZoom ?? true;
    this.enableKeys = options.enableKeys ?? false;
    this.rotateSpeed = options.rotateSpeed ?? 0.005;
    this.panSpeed = options.panSpeed ?? 1;
    this.zoomSpeed = options.zoomSpeed ?? 0.001;
    this.zoomToCursor = options.zoomToCursor ?? false;
    this.claimPointer = options.claimPointer ?? null;
    if (options.target) this.target.set(options.target);
    if (options.minTarget) this.minTarget.set(options.minTarget);
    if (options.maxTarget) this.maxTarget.set(options.maxTarget);
    this.motion[ASPECT] = 1;
    if (canvas !== null) this.#detach = listen(this, canvas, options.keyTarget ?? canvas);
    writeCamera(this);
  }

  update(dt: number): boolean {
    const m = this.motion;
    let moving = false;
    if (!(dt > 0)) {
      for (let i = 0; i < FOCUS_TIME; i++) if (m[i] !== 0) moving = true;
      writeCamera(this);
      return moving;
    }
    // What each block keeps over dt, read back from an array. Chosen per block from two fields and a slot, the time was
    // a value V8 kept boxed once a damping other than a number had gone through here: one to three heap numbers a call.
    const d = this.damping, g = this.inertia, f = m[FOCUS_TIME];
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
        if (rest !== v) { m[STEP] = v - rest; step(this, c, b === INPUT); }
        if (m[b + c] !== 0) moving = true;
      }
    }
    writeCamera(this);
    return moving;
  }

  focus(point: ArrayLike<number>, options?: { distance?: number; time?: number }): void {
    const m = this.motion;
    for (let c = 2; c < 6; c++) { m[INPUT + c] = 0; m[GLIDE + c] = 0; m[FOCUS + c] = 0; }
    const d = clamp(options?.distance ?? this.distance, this.minDistance, this.maxDistance);
    const time = options?.time ?? this.damping;
    const x = point[0], y = point[1], z = point[2];
    if (!(time > 0)) {
      this.distance = d;
      this.target[0] = clamp(x, this.minTarget[0], this.maxTarget[0]);
      this.target[1] = clamp(y, this.minTarget[1], this.maxTarget[1]);
      this.target[2] = clamp(z, this.minTarget[2], this.maxTarget[2]);
      return;
    }
    m[FOCUS + 2] = d > 0 && this.distance > 0 ? Math.log(d / this.distance) : 0;
    m[FOCUS + 3] = x - this.target[0];
    m[FOCUS + 4] = y - this.target[1];
    m[FOCUS + 5] = z - this.target[2];
    m[FOCUS_TIME] = time;
  }

  stop(): void {
    this.motion.fill(0, 0, FOCUS_TIME);
  }

  readonly remove = (): void => {
    const detach = this.#detach;
    this.#detach = null;
    detach?.();
  };
}

/**
 * Writes the pose into the camera (allocation-free). An orthographic camera also receives its height,
 * 2·distance·tan(fovY / 2), and sits halfway between its near and far planes.
 */
function writeCamera(o: OrbitControl): void {
  const cam = o.camera;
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
}

/**
 * Listens on `element`; see createOrbit for the gestures. Returns a function that removes every listener, releases
 * pointer capture and restores touch-action.
 */
function listen(o: OrbitControl, element: HTMLElement, keyTarget: EventTarget): () => void {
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
    // In NDC from the target's image, read against the projection updateCamera last wrote, the frame on screen: a
    // safe area moves the target's image off the view's centre. A perspective projection (w = -z) moves it by
    // -proj[8], -proj[9], an orthographic one (w = 1) by proj[12], proj[13]; a camera never updated has neither.
    const p = o.camera.proj, ortho = p[15] !== 0;
    m[CURSOR_X] = (2 * x) / w - 1 - (ortho ? p[12] : -p[8]);
    m[CURSOR_Y] = 1 - (2 * y) / h - (ortho ? p[13] : -p[9]);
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
    if (o.claimPointer !== null && o.claimPointer(e)) { o.stop(); return; }
    const touch = e.pointerType === 'touch';
    if (count === 0) {
      let next = NONE;
      if (touch) next = ROTATE;
      else if (e.button === 0) next = e.shiftKey || e.ctrlKey || e.metaKey ? PAN : ROTATE;
      else if (e.button === 1) next = DOLLY;
      else if (e.button === 2) next = PAN;
      if (!touch && !(next === ROTATE ? o.enableRotate : next === PAN ? o.enablePan : next === DOLLY && o.enableZoom)) return;
      mode = next; touchDrag = touch; count = 1;
      locate(e, element);
      ids[0] = e.pointerId; xs[0] = at[0]; ys[0] = at[1];
      m.fill(0, GLIDE, GLIDE + 6); // a grab stops a glide
      resetSpeed(e.timeStamp);
      if (mode === DOLLY) cursorAt(at[0], at[1]);
    } else if (count === 1 && touch && touchDrag) {
      locate(e, element);
      ids[1] = e.pointerId; xs[1] = at[0]; ys[1] = at[1]; count = 2; mode = PINCH;
      spread = Math.hypot(xs[0] - xs[1], ys[0] - ys[1]);
      midX = (xs[0] + xs[1]) / 2; midY = (ys[0] + ys[1]) / 2;
    } else return;
    try { element.setPointerCapture(e.pointerId); } catch { /* the pointer is gone, or a synthetic event has none */ }
  };

  const move = (e: PointerEvent): void => {
    const s = slot(e.pointerId);
    if (s < 0) return;
    locate(e, element);
    const dx = at[0] - xs[s], dy = at[1] - ys[s];
    xs[s] = at[0]; ys[s] = at[1];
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
        cursorAt(cx, cy);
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
    locate(e, element);
    cursorAt(at[0], at[1]);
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
function rotateBy(o: OrbitControl, dx: number, dy: number): void {
  o.motion[INPUT] -= dx * o.rotateSpeed;
  o.motion[INPUT + 1] += dy * o.rotateSpeed;
}

/** Pan input for a drag of (dx, dy) CSS pixels on an element `height` pixels tall: the scene follows the cursor. */
function panBy(o: OrbitControl, dx: number, dy: number, height: number): void {
  const k = ((2 * o.distance * Math.tan(o.camera.fovY / 2)) / height) * o.panSpeed;
  const sy = Math.sin(o.yaw), cy = Math.cos(o.yaw), sp = Math.sin(o.pitch), cp = Math.cos(o.pitch);
  // Camera right is (cy, 0, -sy) and camera up (-sy·sp, cp, -cy·sp); the target moves against the drag.
  const m = o.motion;
  m[INPUT + 3] += (-cy * dx - sy * sp * dy) * k;
  m[INPUT + 4] += cp * dy * k;
  m[INPUT + 5] += (sy * dx - cy * sp * dy) * k;
}

/** Applies all the input in motion at once (damping 0). */
function settle(o: OrbitControl): void {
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
function step(o: OrbitControl, c: number, input: boolean): void {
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
 * is in NDC from the target's image (see cursorAt), so a cursor on the target, or a key zoom (0, 0), leaves it in place.
 */
function zoomShift(o: OrbitControl): void {
  const m = o.motion, nx = m[CURSOR_X], ny = m[CURSOR_Y], dd = m[SHIFT];
  if (nx === 0 && ny === 0) return;
  const h = Math.tan(o.camera.fovY / 2) * dd, w = h * m[ASPECT] * nx, u = h * ny;
  const sy = Math.sin(o.yaw), cy = Math.cos(o.yaw), sp = Math.sin(o.pitch), cp = Math.cos(o.pitch);
  const t = o.target;
  t[0] = clamp(t[0] + cy * w - sy * sp * u, o.minTarget[0], o.maxTarget[0]);
  t[1] = clamp(t[1] + cp * u, o.minTarget[1], o.maxTarget[1]);
  t[2] = clamp(t[2] - sy * w - cy * sp * u, o.minTarget[2], o.maxTarget[2]);
}
