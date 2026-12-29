// Arcball camera: the pointer drags a virtual sphere around the target, so the view turns freely with no pole and no
// preferred up. The mapping follows Shoemake, "ARCBALL", Graphics Interface 1992, with Bell's hyperbolic sheet
// outside the sphere so the edge of the view is continuous; the scene turns by the angle between the grabbed and the
// current point (not Shoemake's twice that), so the grabbed point follows the pointer.
//
// The orientation is a camera-to-world quaternion. Input adds to the rotation, pan and zoom still due, which update
// drains by 1 − e^(−dt/damping) along the same arc, so the pose after a given time does not depend on the steps.

import { fail } from '../core/assert.ts';
import { clamp } from '../core/math/scalar.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { listenControl, wheelPixels, type HeldPointers } from './control-dom.ts';
import { checkNumbers, checkPoint } from './control-options.ts';
import type { PointerClaim } from './pointer-claim.ts';

/** Options of the control: its settings, which the game may change at any time, and where it starts. */
export interface ArcballOptions {
  /** Nearest distance to the target, in metres. @default 0.5 */
  minDistance?: number;
  /** Farthest distance to the target, in metres. @default 100 */
  maxDistance?: number;
  /** Seconds. Input reaches the pose with this time constant: 63 % after one; 0 at once. @default 0 */
  damping?: number;
  /** The virtual sphere's radius as a share of half the canvas's smaller side. @default 1 */
  radius?: number;
  /** Whether a left drag, one finger, a two-finger twist or the arrows turn the view. @default true */
  enableRotate?: boolean;
  /** Whether a right or Shift drag, or two fingers, move the target. @default true */
  enablePan?: boolean;
  /** Whether the wheel, a middle drag, a pinch or + and − zoom. @default true */
  enableZoom?: boolean;
  /** Whether arrows turn the view and + and − zoom. @default false */
  enableKeys?: boolean;
  /** The wheel multiplies the distance by exp(deltaY · zoomSpeed), deltaY in CSS pixels. @default 0.001 */
  zoomSpeed?: number;
  /** Lets another tool take a pointer before the arcball sees it. @default null */
  claimPointer?: PointerClaim | null;
  /** Starting azimuth about +Y in radians, as an orbit's. @default 0.6 */
  yaw?: number;
  /** Starting elevation in radians, as an orbit's. @default 0.35 */
  pitch?: number;
  /** @default 6 */
  distance?: number;
  /** The point looked at. @default [0, 0, 0] */
  target?: ArrayLike<number>;
  /** Where keys are read; the canvas then needs a `tabindex`. @default the canvas */
  keyTarget?: EventTarget;
}

/** The ArcballOptions a control keeps as fields: all but the ones read at creation. */
export type ArcballSettings = Required<Omit<ArcballOptions, 'yaw' | 'pitch' | 'distance' | 'target' | 'keyTarget'>>;

/** A camera turned by a virtual sphere, made by {@link createArcball}. */
export interface Arcball extends ArcballSettings {
  /** The camera the control writes into. It also writes camera.up; set it back before handing the camera on. */
  readonly camera: Camera;
  /** The point looked at and turned around. Change it in place. */
  readonly target: Float64Array;
  /** Camera-to-world rotation [x, y, z, w]; the camera sits along its +Z from the target. */
  readonly orientation: Float64Array;
  /** Camera distance to the target; on an orthographic camera the view height is 2·distance·tan(fovY / 2). */
  distance: number;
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

const SETTLED = 1e-7;
const KEY_ANGLE = Math.PI / 36, KEY_WHEEL = 100;
// Motion: the rotation still due (a quaternion in camera axes), pan and zoom still due, then scratch: the goal
// orientation, the orientation and sphere point of the grab, the sphere point now, a rotation, and a pointer in CSS
// pixels from the target's image.
const PEND = 0, PAN = 4, ZOOM = 7, GOAL = 8, START = 12, FROM = 16, TO = 19, TURN = 22, PX = 26, PY = 27, SLOTS = 28;

/**
 * Makes an arcball camera and writes it into `camera` at once.
 *
 * On `canvas` a left drag or one finger turns, a right or Shift drag pans, the wheel or a middle drag zooms, and two
 * fingers pan, pinch and twist. The canvas's `touch-action` is `none` until `remove`.
 * @param canvas The element that takes the input; null for a camera that only code moves.
 * @example
 * const ball = createArcball(camera, canvas, { target: [0, 1, 0], damping: 0.08 });
 * engine.start(scene, camera, dt => { ball.update(dt); });
 */
export function createArcball(camera: Camera, canvas: HTMLElement | null, options: ArcballOptions = {}): Arcball {
  if (typeof camera !== 'object' || camera === null || !(camera.position instanceof Float32Array)) fail('createArcball(camera, canvas, options): pass the camera first');
  if (canvas !== null && typeof (canvas as { addEventListener?: unknown }).addEventListener !== 'function') fail('createArcball(camera, canvas, options): canvas must be an element or null');
  return new ArcballControl(camera, canvas, options);
}

class ArcballControl implements Arcball {
  readonly camera: Camera;
  readonly target = new Float64Array(3);
  readonly orientation = new Float64Array(4);
  readonly motion = new Float64Array(SLOTS);
  // Doubles from the start: V8 then stores later values in place instead of boxing them.
  distance = -0;
  minDistance = -0;
  maxDistance = -0;
  damping = -0;
  radius = -0;
  zoomSpeed = -0;
  enableRotate: boolean;
  enablePan: boolean;
  enableZoom: boolean;
  enableKeys: boolean;
  claimPointer: PointerClaim | null;
  #detach: (() => void) | null = null;

  constructor(camera: Camera, canvas: HTMLElement | null, options: ArcballOptions) {
    this.camera = camera;
    this.minDistance = options.minDistance ?? 0.5;
    this.maxDistance = options.maxDistance ?? 100;
    this.damping = options.damping ?? 0;
    this.radius = options.radius ?? 1;
    this.zoomSpeed = options.zoomSpeed ?? 0.001;
    this.enableRotate = options.enableRotate ?? true;
    this.enablePan = options.enablePan ?? true;
    this.enableZoom = options.enableZoom ?? true;
    this.enableKeys = options.enableKeys ?? false;
    this.claimPointer = options.claimPointer ?? null;
    if (!(this.minDistance > 0 && this.maxDistance >= this.minDistance)) fail(`createArcball: distance limits ${this.minDistance} to ${this.maxDistance} are not a positive range`);
    if (!(this.damping >= 0)) fail(`createArcball: damping is ${this.damping}, not at least 0`);
    if (!(this.radius > 0)) fail(`createArcball: radius is ${this.radius}, not positive`);
    checkNumbers('createArcball', {
      zoomSpeed: this.zoomSpeed, damping: this.damping, radius: this.radius,
      yaw: options.yaw ?? 0, pitch: options.pitch ?? 0, distance: options.distance ?? 0,
    });
    checkPoint('createArcball', 'target', options.target);
    if (options.target) this.target.set(options.target);
    this.distance = clamp(options.distance ?? 6, this.minDistance, this.maxDistance);
    const yaw = options.yaw ?? 0.6, pitch = options.pitch ?? 0.35;
    const sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2), sx = Math.sin(-pitch / 2), cx = Math.cos(-pitch / 2);
    this.orientation.set([cy * sx, sy * cx, -sy * sx, cy * cx]); // Ry(yaw) · Rx(−pitch)
    this.motion[PEND + 3] = 1;
    if (canvas !== null) this.#detach = listen(this, canvas, options.keyTarget ?? canvas);
    writeCamera(this);
  }

  update(dt: number): boolean {
    const m = this.motion;
    if (dt > 0) {
      const keep = this.damping > 0 ? Math.exp(-dt / this.damping) : 0;
      // The rotation: the share 1 − keep of the arc still due, about the same axis.
      const x = m[PEND], y = m[PEND + 1], z = m[PEND + 2], s = Math.sqrt(x * x + y * y + z * z);
      if (s > 0) {
        const half = Math.atan2(s, m[PEND + 3]);
        let rest = half * keep;
        if (2 * rest < SETTLED) rest = 0;
        const part = half - rest, a = Math.sin(part) / s, b = Math.sin(rest) / s;
        m[TURN] = x * a; m[TURN + 1] = y * a; m[TURN + 2] = z * a; m[TURN + 3] = Math.cos(part);
        m[PEND] = x * b; m[PEND + 1] = y * b; m[PEND + 2] = z * b; m[PEND + 3] = Math.cos(rest);
        multiply(this.orientation, 0, this.orientation, 0, m, TURN);
      }
      for (let c = PAN; c <= ZOOM; c++) {
        let left = m[c] * keep;
        if (Math.abs(left) < SETTLED) left = 0;
        const step = m[c] - left;
        m[c] = left;
        if (c === ZOOM) this.distance *= Math.exp(step);
        else this.target[c - PAN] += step;
      }
    }
    writeCamera(this);
    return m[PEND] !== 0 || m[PEND + 1] !== 0 || m[PEND + 2] !== 0 || m[PAN] !== 0 || m[PAN + 1] !== 0 || m[PAN + 2] !== 0 || m[ZOOM] !== 0;
  }

  stop(): void {
    this.motion.fill(0, PEND, GOAL);
    this.motion[PEND + 3] = 1;
  }

  readonly remove = (): void => {
    const detach = this.#detach;
    this.#detach = null;
    detach?.();
  };
}

/** out[o..] = a[i..] · b[j..], quaternions, normalised. */
function multiply(out: Float64Array, o: number, a: Float64Array, i: number, b: Float64Array, j: number): void {
  const ax = a[i], ay = a[i + 1], az = a[i + 2], aw = a[i + 3], bx = b[j], by = b[j + 1], bz = b[j + 2], bw = b[j + 3];
  const x = aw * bx + ax * bw + ay * bz - az * by;
  const y = aw * by - ax * bz + ay * bw + az * bx;
  const z = aw * bz + ax * by - ay * bx + az * bw;
  const w = aw * bw - ax * bx - ay * by - az * bz;
  const n = (w < 0 ? -1 : 1) / Math.sqrt(x * x + y * y + z * z + w * w);
  out[o] = x * n; out[o + 1] = y * n; out[o + 2] = z * n; out[o + 3] = w * n;
}

function writeCamera(o: ArcballControl): void {
  const cam = o.camera, t = o.target, q = o.orientation, x = q[0], y = q[1], z = q[2], w = q[3];
  const ortho = cam.projection === 'orthographic';
  const r = ortho ? (cam.near + cam.far) * 0.5 : o.distance;
  cam.position[0] = t[0] + 2 * (x * z + w * y) * r;
  cam.position[1] = t[1] + 2 * (y * z - w * x) * r;
  cam.position[2] = t[2] + (1 - 2 * (x * x + y * y)) * r;
  cam.target[0] = t[0]; cam.target[1] = t[1]; cam.target[2] = t[2];
  cam.up[0] = 2 * (x * y - w * z);
  cam.up[1] = 1 - 2 * (x * x + z * z);
  cam.up[2] = 2 * (y * z + w * x);
  if (ortho) cam.height = 2 * o.distance * Math.tan(cam.fovY / 2);
}

/** The orientation the motion due ends in, into motion[GOAL..]. */
function goal(o: ArcballControl): void {
  multiply(o.motion, GOAL, o.orientation, 0, o.motion, PEND);
}

/** Makes motion[GOAL..] the orientation the motion ends in. */
function aim(o: ArcballControl): void {
  const m = o.motion, q = o.orientation;
  m[TURN] = -q[0]; m[TURN + 1] = -q[1]; m[TURN + 2] = -q[2]; m[TURN + 3] = q[3];
  multiply(m, PEND, m, TURN, m, GOAL);
}

/** Turns the goal by motion[TURN..], a rotation in camera axes. */
function turn(o: ArcballControl): void {
  const m = o.motion;
  goal(o);
  multiply(m, GOAL, m, GOAL, m, TURN);
  aim(o);
}

/** The point of the virtual sphere under motion[PX, PY] (CSS pixels from its centre, y down), into motion[at..]. */
function onSphere(o: ArcballControl, size: number, at: number): void {
  const m = o.motion, r = (o.radius * size) / 2;
  const x = m[PX] / r, y = -m[PY] / r, d = x * x + y * y;
  // Sphere inside d ≤ 1/2, the hyperbola z = 1 / (2 √d) outside: they meet with the same slope.
  const z = d <= 0.5 ? Math.sqrt(1 - d) : 0.5 / Math.sqrt(d);
  const n = 1 / Math.sqrt(d + z * z);
  m[at] = x * n; m[at + 1] = y * n; m[at + 2] = z * n;
}

/** The goal turns the scene from the grabbed sphere point to the current one, starting from the grab's orientation. */
function dragSphere(o: ArcballControl): void {
  const m = o.motion;
  const ax = m[FROM], ay = m[FROM + 1], az = m[FROM + 2], bx = m[TO], by = m[TO + 1], bz = m[TO + 2];
  // The rotation a → b is (a × b, 1 + a · b) normalised; the camera turns by its inverse.
  m[TURN] = -(ay * bz - az * by);
  m[TURN + 1] = -(az * bx - ax * bz);
  m[TURN + 2] = -(ax * by - ay * bx);
  m[TURN + 3] = 1 + ax * bx + ay * by + az * bz;
  multiply(m, GOAL, m, START, m, TURN);
  aim(o);
}

/** Moves the target so the scene follows a drag of (dx, dy) CSS pixels at the target's depth. */
function panBy(o: ArcballControl, dx: number, dy: number, height: number): void {
  goal(o);
  const m = o.motion, x = m[GOAL], y = m[GOAL + 1], z = m[GOAL + 2], w = m[GOAL + 3];
  const k = (2 * o.distance * Math.exp(m[ZOOM]) * Math.tan(o.camera.fovY / 2)) / height;
  m[PAN] += (-(1 - 2 * (y * y + z * z)) * dx + 2 * (x * y - w * z) * dy) * k;
  m[PAN + 1] += (-2 * (x * y + w * z) * dx + (1 - 2 * (x * x + z * z)) * dy) * k;
  m[PAN + 2] += (-2 * (x * z - w * y) * dx + 2 * (y * z + w * x) * dy) * k;
}

/** Adds the log factor `ask` to the zoom due, kept within the distance limits. */
function zoomBy(o: ArcballControl, ask: number): void {
  const m = o.motion, d = o.distance * Math.exp(m[ZOOM]);
  m[ZOOM] += Math.log(clamp(d * Math.exp(ask), o.minDistance, o.maxDistance) / d);
}

function listen(o: ArcballControl, element: HTMLElement, keyTarget: EventTarget): () => void {
  const NONE = 0, ROTATE = 1, PAN_DRAG = 2, DOLLY = 3, PINCH = 4;
  const m = o.motion;
  let mode = NONE, spread = 0, angle = 0, midX = 0, midY = 0, left = 0, top = 0;
  const height = (): number => Math.max(1, element.clientHeight);
  const size = (): number => Math.max(1, Math.min(element.clientWidth, element.clientHeight));
  const done = (): void => { if (!(o.damping > 0)) o.update(1); };
  /** Canvas point (x, y) from the target's image (a safe area moves it off the middle), into motion[PX, PY]. */
  const pointer = (x: number, y: number): void => {
    const w = Math.max(1, element.clientWidth), h = height(), p = o.camera.proj, ortho = p[15] !== 0;
    m[PX] = x - (w / 2) * (1 + (ortho ? p[12] : -p[8]));
    m[PY] = y - (h / 2) * (1 - (ortho ? p[13] : -p[9]));
  };
  const grab = (x: number, y: number): void => {
    pointer(x, y);
    onSphere(o, size(), FROM);
    goal(o);
    m.copyWithin(START, GOAL, GOAL + 4);
  };
  const pair = (held: HeldPointers): void => {
    spread = Math.hypot(held.xs[1] - held.xs[0], held.ys[1] - held.ys[0]);
    angle = Math.atan2(held.ys[1] - held.ys[0], held.xs[1] - held.xs[0]);
    midX = (held.xs[0] + held.xs[1]) / 2; midY = (held.ys[0] + held.ys[1]) / 2;
  };

  return listenControl(element, keyTarget, {
    claim: () => o.claimPointer,
    claimed: () => o.stop(),
    down: (e, held) => {
      const touch = e.pointerType === 'touch';
      left = e.clientX - e.offsetX; top = e.clientY - e.offsetY;
      if (held.count === 0) {
        let next = ROTATE;
        if (!touch) {
          next = e.button === 0 ? e.shiftKey || e.ctrlKey || e.metaKey ? PAN_DRAG : ROTATE : e.button === 1 ? DOLLY : e.button === 2 ? PAN_DRAG : NONE;
          if (!(next === ROTATE ? o.enableRotate : next === PAN_DRAG ? o.enablePan : next === DOLLY && o.enableZoom)) return false;
        }
        mode = next;
        o.stop(); // a grab holds the view on screen
        if (mode === ROTATE) grab(e.offsetX, e.offsetY);
        return true;
      }
      if (!touch || mode !== ROTATE) return false;
      mode = PINCH;
      spread = Math.hypot(e.clientX - held.xs[0], e.clientY - held.ys[0]);
      angle = Math.atan2(e.clientY - held.ys[0], e.clientX - held.xs[0]);
      midX = (held.xs[0] + e.clientX) / 2; midY = (held.ys[0] + e.clientY) / 2;
      return true;
    },
    move: (e, held, _index, dx, dy) => {
      left = e.clientX - e.offsetX; top = e.clientY - e.offsetY;
      if (mode === ROTATE) {
        if (!o.enableRotate) return;
        pointer(e.offsetX, e.offsetY);
        onSphere(o, size(), TO);
        dragSphere(o);
      } else if (mode === PAN_DRAG) {
        if (o.enablePan) panBy(o, dx, dy, height());
      } else if (mode === DOLLY) {
        if (o.enableZoom) zoomBy(o, dy * o.zoomSpeed);
      } else if (mode === PINCH) {
        const s = spread, a = angle;
        // panBy(d) adds minus the world vector of the screen offset d at the target's depth. Adding the point under
        // the old midpoint before the twist and pinch and taking the one under the new midpoint off after keeps what
        // is between the fingers between them.
        if (o.enablePan) { pointer(midX - left, midY - top); panBy(o, -m[PX], -m[PY], height()); }
        pair(held);
        if (o.enableRotate) {
          // A clockwise twist on screen turns the scene clockwise, so the camera turns about its own +Z.
          const half = Math.atan2(Math.sin(angle - a), Math.cos(angle - a)) / 2;
          m[TURN] = 0; m[TURN + 1] = 0; m[TURN + 2] = Math.sin(half); m[TURN + 3] = Math.cos(half);
          turn(o);
        }
        if (o.enableZoom && s > 0 && spread > 0) zoomBy(o, Math.log(s / spread));
        if (o.enablePan) { pointer(midX - left, midY - top); panBy(o, m[PX], m[PY], height()); }
      }
      done();
    },
    up: (_e, held) => {
      if (held.count === 1) { // back to one finger, which turns from where it is
        mode = ROTATE;
        grab(held.xs[0] - left, held.ys[0] - top);
      } else mode = NONE;
    },
    wheel: e => {
      if (!o.enableZoom) return;
      e.preventDefault();
      zoomBy(o, wheelPixels(e) * o.zoomSpeed);
      done();
    },
    menu: () => o.enablePan,
    keyDown: e => {
      if (!o.enableKeys || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      // As in an orbit: Left acts like dragging right, Up like dragging down.
      const yaw = k === 'ArrowLeft' ? 1 : k === 'ArrowRight' ? -1 : 0;
      const pitch = k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : 0;
      const zoom = k === '+' || k === '=' ? -1 : k === '-' || k === '_' ? 1 : 0;
      if (zoom !== 0) {
        if (!o.enableZoom) return;
        zoomBy(o, zoom * KEY_WHEEL * o.zoomSpeed);
      } else if (yaw !== 0 || pitch !== 0) {
        if (!o.enableRotate) return;
        m[TURN] = Math.sin((pitch * KEY_ANGLE) / 2); m[TURN + 1] = -Math.sin((yaw * KEY_ANGLE) / 2); m[TURN + 2] = 0;
        m[TURN + 3] = Math.cos(KEY_ANGLE / 2);
        turn(o);
      } else return;
      e.preventDefault();
      done();
    },
  });
}
