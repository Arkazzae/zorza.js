// Map camera: looks down at a ground plane. A drag pans so the ground point grabbed stays under the pointer, the
// wheel and a pinch zoom towards the point under the pointer, a right drag turns and tilts within limits.
//
// The pose is an orbit's (yaw, pitch, distance, target) with the target on the plane y = groundHeight. Input adds to
// the motion still due, which update drains by 1 − e^(−dt/damping) a call. The pose the motion ends in (the goal) is
// what a new input is measured against, so a damped camera keeps up with the pointer. Zoom scales the rig about a
// ground point and pan translates it, so both leave that point's place on screen exact under either projection, and
// the pose after a given time does not depend on how the time was divided.

import { fail } from '../core/assert.ts';
import { clamp } from '../core/math/scalar.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { listenControl, wheelPixels, type HeldPointers } from './control-dom.ts';
import { checkNumbers, checkPoint } from './control-options.ts';
import type { PointerClaim } from './pointer-claim.ts';

/** Options of the control: its settings, which the game may change at any time, and where it starts. */
export interface MapControlsOptions {
  /** World y of the ground plane panned along. @default 0 */
  groundHeight?: number;
  /** Nearest distance to the target, in metres. @default 1 */
  minDistance?: number;
  /** Farthest distance to the target, in metres. @default 1000 */
  maxDistance?: number;
  /** Lowest elevation above the ground in radians, at least 0.01. @default 0.35 */
  minPitch?: number;
  /** Highest elevation in radians, at most π/2 − 0.001 (straight down). @default π/2 − 0.001 */
  maxPitch?: number;
  /** Seconds. Input reaches the pose with this time constant: 63 % after one; 0 at once. @default 0 */
  damping?: number;
  /** Whether a left drag, one finger, two fingers or the arrows pan. @default true */
  enablePan?: boolean;
  /** Whether a right or Shift drag, or a two-finger twist, turns the heading. @default true */
  enableRotate?: boolean;
  /** Whether a right or Shift drag changes the tilt. @default true */
  enableTilt?: boolean;
  /** Whether the wheel, a middle drag, a pinch or + and − zoom. @default true */
  enableZoom?: boolean;
  /** Whether arrows pan and + and − zoom. @default false */
  enableKeys?: boolean;
  /** Radians of turn or tilt per CSS pixel of drag. @default 0.005 */
  rotateSpeed?: number;
  /** The wheel multiplies the distance by exp(deltaY · zoomSpeed), deltaY in CSS pixels. @default 0.001 */
  zoomSpeed?: number;
  /** Lets another tool take a pointer before the map sees it. @default null */
  claimPointer?: PointerClaim | null;
  /** Azimuth about +Y in radians; 0 puts the camera on the +Z side of the target. @default 0 */
  yaw?: number;
  /** Elevation in radians. @default 0.9 */
  pitch?: number;
  /** @default 20 */
  distance?: number;
  /** The point looked at; its y is replaced by groundHeight. @default [0, groundHeight, 0] */
  target?: ArrayLike<number>;
  /** Lower corner [x, y, z] of the box the target stays in (y is ignored). @default unbounded */
  minTarget?: ArrayLike<number>;
  /** Upper corner of that box. @default unbounded */
  maxTarget?: ArrayLike<number>;
  /** Where keys are read; the canvas then needs a `tabindex`. @default the canvas */
  keyTarget?: EventTarget;
}

/** The MapControlsOptions a control keeps as fields: all but the ones read at creation. */
export type MapSettings = Required<Omit<MapControlsOptions, 'yaw' | 'pitch' | 'distance' | 'target' | 'minTarget' | 'maxTarget' | 'keyTarget'>>;

/** A camera over a ground plane, made by {@link createMapControls}. */
export interface MapControls extends MapSettings {
  /** The camera the control writes into. */
  readonly camera: Camera;
  /** Azimuth in radians. */
  yaw: number;
  /** Elevation in radians. */
  pitch: number;
  /** Camera distance to the target; on an orthographic camera the view height is 2·distance·tan(fovY / 2). */
  distance: number;
  /** The point looked at, on the ground plane. Change it in place. */
  readonly target: Float64Array;
  readonly minTarget: Float64Array;
  readonly maxTarget: Float64Array;
  /**
   * Moves the pose by the motion due over `dt` seconds and writes the camera. Call it once a frame; with `dt` 0 it
   * only writes the camera. Allocates nothing.
   * @returns Whether motion remains.
   */
  update(dt: number): boolean;
  /** Drops all motion still due. */
  stop(): void;
  /** Removes every listener and releases the pointers. `update` keeps working. A second call does nothing. */
  remove(): void;
}

const PITCH_CAP = Math.PI / 2 - 1e-3;
const SETTLED = 1e-7;
const KEY_PIXELS = 16, KEY_WHEEL = 100;
/** A ground point farther than this many distances from the target is treated as sky. */
const HORIZON = 100;
// Motion: pan x and z, zoom (log distance), yaw, pitch still due; the point zoom scales about. Then the goal pose
// (target x, z, distance, yaw, pitch), a pointer in NDC with the aspect, a ground hit, the grabbed ground point and
// the zoom a new input asks for (a log factor). Numbers travel in this array because a fractional number passed to a
// call V8 does not inline is boxed.
const PAN_X = 0, PAN_Z = 1, ZOOM = 2, YAW = 3, PITCH = 4, PIVOT_X = 5, PIVOT_Z = 6, GOAL = 7, NX = 12, NY = 13, ASPECT = 14,
  HIT_X = 15, HIT_Z = 16, GRAB_X = 17, GRAB_Z = 18, ASK = 19, SLOTS = 20;

/**
 * Makes a map camera and writes it into `camera` at once.
 *
 * On `canvas` a left drag or one finger pans, a right or Shift drag turns and tilts, the wheel or a middle drag zooms,
 * and two fingers pan, pinch to zoom and twist to turn. The canvas's `touch-action` is `none` until `remove`.
 * @param canvas The element that takes the input; null for a camera that only code moves.
 * @example
 * const map = createMapControls(camera, canvas, { distance: 40, damping: 0.08 });
 * engine.start(scene, camera, dt => { map.update(dt); });
 */
export function createMapControls(camera: Camera, canvas: HTMLElement | null, options: MapControlsOptions = {}): MapControls {
  if (typeof camera !== 'object' || camera === null || !(camera.position instanceof Float32Array)) fail('createMapControls(camera, canvas, options): pass the camera first');
  if (canvas !== null && typeof (canvas as { addEventListener?: unknown }).addEventListener !== 'function') fail('createMapControls(camera, canvas, options): canvas must be an element or null');
  return new MapControl(camera, canvas, options);
}

class MapControl implements MapControls {
  readonly camera: Camera;
  readonly target = new Float64Array(3);
  readonly minTarget = new Float64Array(3).fill(-Infinity);
  readonly maxTarget = new Float64Array(3).fill(Infinity);
  readonly motion = new Float64Array(SLOTS);
  // Doubles from the start: V8 then stores later values in place instead of boxing them.
  yaw = -0;
  pitch = -0;
  distance = -0;
  groundHeight = -0;
  minDistance = -0;
  maxDistance = -0;
  minPitch = -0;
  maxPitch = -0;
  damping = -0;
  rotateSpeed = -0;
  zoomSpeed = -0;
  enablePan: boolean;
  enableRotate: boolean;
  enableTilt: boolean;
  enableZoom: boolean;
  enableKeys: boolean;
  claimPointer: PointerClaim | null;
  #detach: (() => void) | null = null;

  constructor(camera: Camera, canvas: HTMLElement | null, options: MapControlsOptions) {
    this.camera = camera;
    this.groundHeight = options.groundHeight ?? 0;
    this.minDistance = options.minDistance ?? 1;
    this.maxDistance = options.maxDistance ?? 1000;
    this.minPitch = options.minPitch ?? 0.35;
    this.maxPitch = options.maxPitch ?? PITCH_CAP;
    this.damping = options.damping ?? 0;
    this.rotateSpeed = options.rotateSpeed ?? 0.005;
    this.zoomSpeed = options.zoomSpeed ?? 0.001;
    this.enablePan = options.enablePan ?? true;
    this.enableRotate = options.enableRotate ?? true;
    this.enableTilt = options.enableTilt ?? true;
    this.enableZoom = options.enableZoom ?? true;
    this.enableKeys = options.enableKeys ?? false;
    this.claimPointer = options.claimPointer ?? null;
    if (!(this.minDistance > 0 && this.maxDistance >= this.minDistance)) fail(`createMapControls: distance limits ${this.minDistance} to ${this.maxDistance} are not a positive range`);
    if (!(this.minPitch >= 0.01 && this.maxPitch >= this.minPitch && this.maxPitch <= Math.PI / 2)) fail(`createMapControls: pitch limits ${this.minPitch} to ${this.maxPitch} are not within 0.01 to π/2`);
    if (!(this.damping >= 0)) fail(`createMapControls: damping is ${this.damping}, not at least 0`);
    checkNumbers('createMapControls', {
      groundHeight: this.groundHeight, rotateSpeed: this.rotateSpeed, zoomSpeed: this.zoomSpeed, damping: this.damping,
      yaw: options.yaw ?? 0, pitch: options.pitch ?? 0, distance: options.distance ?? 0,
    });
    checkPoint('createMapControls', 'target', options.target);
    for (const name of ['minTarget', 'maxTarget'] as const) {
      // A bound may be infinite; y is ignored.
      const v = options[name];
      if (v && (Number.isNaN(v[0]) || Number.isNaN(v[2]))) fail(`createMapControls: ${name} holds NaN`);
    }
    if (options.minTarget) this.minTarget.set(options.minTarget);
    if (options.maxTarget) this.maxTarget.set(options.maxTarget);
    if (options.target) this.target.set(options.target);
    this.yaw = options.yaw ?? 0;
    this.pitch = clamp(options.pitch ?? 0.9, this.minPitch, Math.min(this.maxPitch, PITCH_CAP));
    this.distance = clamp(options.distance ?? 20, this.minDistance, this.maxDistance);
    this.motion[ASPECT] = 1;
    if (canvas !== null) this.#detach = listen(this, canvas, options.keyTarget ?? canvas);
    writeCamera(this);
  }

  update(dt: number): boolean {
    const m = this.motion;
    if (dt > 0) {
      const keep = this.damping > 0 ? Math.exp(-dt / this.damping) : 0;
      const t = this.target;
      // Zoom first, about the pivot; then the pan moves the target and the pivot together.
      let rest = m[ZOOM] * keep;
      if (Math.abs(rest) < SETTLED) rest = 0;
      const scale = Math.exp(m[ZOOM] - rest);
      m[ZOOM] = rest;
      t[0] = m[PIVOT_X] + scale * (t[0] - m[PIVOT_X]);
      t[2] = m[PIVOT_Z] + scale * (t[2] - m[PIVOT_Z]);
      this.distance *= scale;
      for (let c = PAN_X; c <= PAN_Z; c++) {
        let left = m[c] * keep;
        if (Math.abs(left) < SETTLED) left = 0;
        const step = m[c] - left;
        m[c] = left;
        t[2 * c] += step;
        m[PIVOT_X + c] += step;
      }
      for (let c = YAW; c <= PITCH; c++) {
        let left = m[c] * keep;
        if (Math.abs(left) < SETTLED) left = 0;
        const step = m[c] - left;
        m[c] = left;
        if (c === YAW) this.yaw += step;
        else this.pitch += step;
      }
    }
    writeCamera(this);
    return m[PAN_X] !== 0 || m[PAN_Z] !== 0 || m[ZOOM] !== 0 || m[YAW] !== 0 || m[PITCH] !== 0;
  }

  stop(): void {
    this.motion.fill(0, PAN_X, PIVOT_X);
  }

  readonly remove = (): void => {
    const detach = this.#detach;
    this.#detach = null;
    detach?.();
  };
}

/** Keeps the target on the ground and in bounds, and writes the camera (allocation-free). */
function writeCamera(o: MapControl): void {
  const cam = o.camera, t = o.target;
  t[0] = clamp(t[0], o.minTarget[0], o.maxTarget[0]);
  t[1] = o.groundHeight;
  t[2] = clamp(t[2], o.minTarget[2], o.maxTarget[2]);
  const ortho = cam.projection === 'orthographic';
  const r = ortho ? (cam.near + cam.far) * 0.5 : o.distance;
  const cp = Math.cos(o.pitch);
  cam.position[0] = t[0] + Math.sin(o.yaw) * cp * r;
  cam.position[1] = t[1] + Math.sin(o.pitch) * r;
  cam.position[2] = t[2] + Math.cos(o.yaw) * cp * r;
  cam.target[0] = t[0]; cam.target[1] = t[1]; cam.target[2] = t[2];
  cam.up[0] = 0; cam.up[1] = 1; cam.up[2] = 0;
  if (ortho) cam.height = 2 * o.distance * Math.tan(cam.fovY / 2);
}

/** Writes the goal pose, where the motion still due ends, into motion[GOAL..]. */
function goal(o: MapControl): void {
  const m = o.motion, t = o.target, e = Math.exp(m[ZOOM]);
  m[GOAL] = m[PIVOT_X] + e * (t[0] - m[PIVOT_X]) + m[PAN_X];
  m[GOAL + 1] = m[PIVOT_Z] + e * (t[2] - m[PIVOT_Z]) + m[PAN_Z];
  m[GOAL + 2] = o.distance * e;
  m[GOAL + 3] = o.yaw + m[YAW];
  m[GOAL + 4] = o.pitch + m[PITCH];
}

/**
 * The ground point under motion[NX], motion[NY] as the goal pose shows it, into motion[HIT_X], motion[HIT_Z].
 * False when the ray meets no ground ahead or only near the horizon.
 */
function ground(o: MapControl): boolean {
  goal(o);
  const m = o.motion, cam = o.camera;
  const d = m[GOAL + 2], sy = Math.sin(m[GOAL + 3]), cy = Math.cos(m[GOAL + 3]), sp = Math.sin(m[GOAL + 4]), cp = Math.cos(m[GOAL + 4]);
  const half = Math.tan(cam.fovY / 2), x = m[NX] * m[ASPECT] * half, y = m[NY] * half;
  // Right is (cy, 0, −sy), up (−sy·sp, cp, −cy·sp), forward −(sy·cp, sp, cy·cp).
  let ox: number, oy: number, oz: number, dx = -sy * cp, dy = -sp, dz = -cy * cp;
  if (cam.projection === 'orthographic') {
    const r = (cam.near + cam.far) * 0.5, u = x * d, v = y * d;
    ox = m[GOAL] + sy * cp * r + cy * u - sy * sp * v;
    oy = o.groundHeight + sp * r + cp * v;
    oz = m[GOAL + 1] + cy * cp * r - sy * u - cy * sp * v;
  } else {
    ox = m[GOAL] + sy * cp * d;
    oy = o.groundHeight + sp * d;
    oz = m[GOAL + 1] + cy * cp * d;
    dx += cy * x - sy * sp * y;
    dy += cp * y;
    dz += -sy * x - cy * sp * y;
  }
  if (!(dy < -1e-6)) return false;
  const s = (o.groundHeight - oy) / dy;
  m[HIT_X] = ox + s * dx;
  m[HIT_Z] = oz + s * dz;
  return s > 0 && Math.hypot(m[HIT_X] - m[GOAL], m[HIT_Z] - m[GOAL + 1]) <= HORIZON * d;
}

/** Pans by the goal's distance to the grabbed point: motion[NX, NY] then shows motion[GRAB_X, GRAB_Z]. */
function panToGrab(o: MapControl): void {
  const m = o.motion;
  if (!ground(o)) return;
  m[PAN_X] += m[GRAB_X] - m[HIT_X];
  m[PAN_Z] += m[GRAB_Z] - m[HIT_Z];
  bound(o);
}

/** Holds the goal inside the target box, so a drag against its edge does not pile up. */
function bound(o: MapControl): void {
  goal(o);
  const m = o.motion;
  m[PAN_X] += clamp(m[GOAL], o.minTarget[0], o.maxTarget[0]) - m[GOAL];
  m[PAN_Z] += clamp(m[GOAL + 1], o.minTarget[2], o.maxTarget[2]) - m[GOAL + 1];
}

/**
 * Zooms the goal by the factor exp(motion[ASK]), kept within the distance limits, about the ground point under
 * motion[NX, NY] (about the target when `centre`, or when that point is sky).
 */
function zoomAt(o: MapControl, centre: boolean): void {
  const m = o.motion, hit = !centre && ground(o);
  goal(o);
  const d = m[GOAL + 2];
  const ask = Math.log(clamp(d * Math.exp(m[ASK]), o.minDistance, o.maxDistance) / d);
  if (ask === 0) return;
  const s = Math.exp(ask), px = hit ? m[HIT_X] : m[GOAL], pz = hit ? m[HIT_Z] : m[GOAL + 1];
  // Where the new goal target lies, then the pivot that brings the pose there with the zoom now due.
  const x = px + s * (m[GOAL] - px), z = pz + s * (m[GOAL + 1] - pz);
  const due = m[ZOOM] + ask, e = Math.exp(due);
  if (Math.abs(1 - e) < 1e-6) {
    m[ZOOM] = 0;
    m[PAN_X] = x - o.target[0];
    m[PAN_Z] = z - o.target[2];
  } else {
    m[ZOOM] = due;
    m[PIVOT_X] = (x - e * o.target[0]) / (1 - e);
    m[PIVOT_Z] = (z - e * o.target[2]) / (1 - e);
    m[PAN_X] = 0;
    m[PAN_Z] = 0;
  }
  bound(o);
}

/** Turns and tilts the goal by a drag of (motion[NX], motion[NY]) CSS pixels. */
function turnBy(o: MapControl): void {
  const m = o.motion;
  if (o.enableRotate) m[YAW] -= m[NX] * o.rotateSpeed;
  if (o.enableTilt) m[PITCH] = clamp(o.pitch + m[PITCH] + m[NY] * o.rotateSpeed, o.minPitch, Math.min(o.maxPitch, PITCH_CAP)) - o.pitch;
}

function listen(o: MapControl, element: HTMLElement, keyTarget: EventTarget): () => void {
  const NONE = 0, PAN = 1, TURN = 2, DOLLY = 3, PINCH = 4;
  const m = o.motion;
  let mode = NONE, grabbed = false, spread = 0, angle = 0, dollyX = 0, dollyY = 0;
  /** Puts the canvas point (x, y), in CSS pixels from its corner, into motion[NX, NY]. */
  const pointer = (x: number, y: number): void => {
    const w = Math.max(1, element.clientWidth), h = Math.max(1, element.clientHeight);
    // Measured from the target's image, which a safe area moves off the view's centre (see orbit.ts).
    const p = o.camera.proj, ortho = p[15] !== 0;
    m[NX] = (2 * x) / w - 1 - (ortho ? p[12] : -p[8]);
    m[NY] = 1 - (2 * y) / h - (ortho ? p[13] : -p[9]);
    m[ASPECT] = w / h;
  };
  // Client coordinates to the canvas's own, learnt from each event.
  let left = 0, top = 0;
  const origin = (e: MouseEvent): void => { left = e.clientX - e.offsetX; top = e.clientY - e.offsetY; };
  const done = (): void => { if (!(o.damping > 0)) o.update(1); };
  /** Takes the ground under canvas point (x, y) as the one to keep there. */
  const grab = (x: number, y: number): void => {
    pointer(x, y);
    grabbed = ground(o);
    m[GRAB_X] = m[HIT_X]; m[GRAB_Z] = m[HIT_Z];
  };
  const pinch = (held: HeldPointers): void => {
    spread = Math.hypot(held.xs[1] - held.xs[0], held.ys[1] - held.ys[0]);
    angle = Math.atan2(held.ys[1] - held.ys[0], held.xs[1] - held.xs[0]);
  };

  return listenControl(element, keyTarget, {
    claim: () => o.claimPointer,
    claimed: () => o.stop(),
    down: (e, held) => {
      const touch = e.pointerType === 'touch';
      origin(e);
      if (held.count === 0) {
        let next = PAN;
        if (!touch) {
          next = e.button === 0 ? e.shiftKey || e.ctrlKey || e.metaKey ? TURN : PAN : e.button === 1 ? DOLLY : e.button === 2 ? TURN : NONE;
          if (!(next === PAN ? o.enablePan : next === TURN ? o.enableRotate || o.enableTilt : next === DOLLY && o.enableZoom)) return false;
        }
        mode = next;
        o.stop(); // the pose on screen is the one grabbed
        if (mode === PAN) grab(e.offsetX, e.offsetY);
        dollyX = e.offsetX; dollyY = e.offsetY;
        return true;
      }
      if (!touch || mode !== PAN) return false;
      mode = PINCH;
      const x = e.clientX, y = e.clientY;
      spread = Math.hypot(x - held.xs[0], y - held.ys[0]);
      angle = Math.atan2(y - held.ys[0], x - held.xs[0]);
      grab((held.xs[0] + x) / 2 - left, (held.ys[0] + y) / 2 - top);
      return true;
    },
    move: (e, held, _index, dx, dy) => {
      origin(e);
      if (mode === PAN) {
        if (!o.enablePan || !grabbed) return;
        pointer(e.offsetX, e.offsetY);
        panToGrab(o);
      } else if (mode === TURN) {
        m[NX] = dx; m[NY] = dy;
        turnBy(o);
      } else if (mode === DOLLY) {
        if (!o.enableZoom) return;
        pointer(dollyX, dollyY);
        m[ASK] = dy * o.zoomSpeed;
        zoomAt(o, false);
      } else if (mode === PINCH) {
        const s = spread, a = angle;
        pinch(held);
        const x = (held.xs[0] + held.xs[1]) / 2 - left, y = (held.ys[0] + held.ys[1]) / 2 - top;
        if (o.enableRotate) m[YAW] += Math.atan2(Math.sin(angle - a), Math.cos(angle - a));
        if (o.enableZoom && spread > 0 && s > 0) {
          m[ASK] = Math.log(s / spread);
          zoomAt(o, true);
        }
        // Last, so the point between the fingers is back under them after the turn and the zoom.
        if (o.enablePan && grabbed) { pointer(x, y); panToGrab(o); }
      }
      done();
    },
    up: (_e, held) => {
      if (held.count === 1) { // back to one finger, which pans from where it is
        mode = PAN;
        grab(held.xs[0] - left, held.ys[0] - top);
      } else mode = NONE;
    },
    wheel: e => {
      if (!o.enableZoom) return;
      e.preventDefault();
      pointer(e.offsetX, e.offsetY);
      m[ASK] = wheelPixels(e) * o.zoomSpeed;
      zoomAt(o, false);
      done();
    },
    menu: () => o.enableRotate || o.enableTilt,
    keyDown: e => {
      if (!o.enableKeys || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      const x = k === 'ArrowLeft' ? -1 : k === 'ArrowRight' ? 1 : 0;
      const z = k === 'ArrowUp' ? 1 : k === 'ArrowDown' ? -1 : 0;
      const zoom = k === '+' || k === '=' ? -1 : k === '-' || k === '_' ? 1 : 0;
      if (zoom !== 0) {
        if (!o.enableZoom) return;
        m[ASK] = zoom * KEY_WHEEL * o.zoomSpeed;
        zoomAt(o, true);
      } else if (x !== 0 || z !== 0) {
        if (!o.enablePan) return;
        goal(o);
        const step = (2 * m[GOAL + 2] * Math.tan(o.camera.fovY / 2) * KEY_PIXELS) / Math.max(1, element.clientHeight);
        const sy = Math.sin(m[GOAL + 3]), cy = Math.cos(m[GOAL + 3]);
        m[PAN_X] += (cy * x - sy * z) * step;
        m[PAN_Z] += (-sy * x - cy * z) * step;
        bound(o);
      } else return;
      e.preventDefault();
      done();
    },
  });
}
