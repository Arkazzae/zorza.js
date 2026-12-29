// Flight camera: moves through the scene from where it looks. Upright mode keeps the horizon level (yaw and pitch);
// free mode turns about the camera's own axes (six degrees of freedom). Keys and a gamepad (the W3C Gamepad
// "standard" mapping) set a velocity, pointer and touch input turn and move; update(dt) applies it once a frame.
//
// Both eases are exact for any division of time: a velocity approaches the wanted one as 1 − e^(−dt/damping) and the
// position takes the integral of that curve; pointer input still to apply drains by the same factor.

import { fail } from '../core/assert.ts';
import { clamp } from '../core/math/scalar.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { listenControl, wheelPixels, type HeldPointers } from './control-dom.ts';
import { checkNumbers, checkPoint } from './control-options.ts';
import { at } from './pointer-place.ts';
import type { PointerClaim } from './pointer-claim.ts';

/** The part of a W3C Gamepad the flight camera reads. */
export interface FlightGamepad {
  readonly connected: boolean;
  readonly axes: ArrayLike<number>;
  readonly buttons: ArrayLike<{ readonly value: number; readonly pressed: boolean }>;
}

/** Options of the control: its settings, which the game may change at any time, and where it starts. */
export interface FlightOptions {
  /** Keep the horizon level. False turns about the camera's own axes and enables roll. @default true */
  upright?: boolean;
  /** Metres per second. @default 5 */
  moveSpeed?: number;
  /** Factor on moveSpeed while Shift or the left stick button is held. @default 4 */
  boost?: number;
  /** Radians per second from the arrow keys and the right stick. @default 2 */
  turnSpeed?: number;
  /** Radians per second of roll from Q, E and the bumpers (free mode). @default 1.5 */
  rollSpeed?: number;
  /** Radians per CSS pixel of pointer drag or locked mouse movement. @default 0.003 */
  lookSpeed?: number;
  /** Seconds. Speed and pointer input reach the pose with this time constant; 0 at once. @default 0 */
  damping?: number;
  /** Stick travel read as zero, in [0, 1). The rest is rescaled. @default 0.15 */
  deadZone?: number;
  /** Whether a drag, one finger or the locked mouse looks around. @default true */
  enableLook?: boolean;
  /** Whether keys, sticks, the wheel and two fingers move. @default true */
  enableMove?: boolean;
  /**
   * Whether keys are read: W A S D move, Space and C rise and fall, the arrows turn, Q and E roll, Shift boosts.
   * @default true
   */
  enableKeys?: boolean;
  /** Whether the first connected gamepad is read in `update`. @default true */
  enableGamepad?: boolean;
  /** Whether a mouse press locks the pointer, so moving the mouse looks without a button. @default false */
  pointerLock?: boolean;
  /** Lets another tool take a pointer before the camera sees it. @default null */
  claimPointer?: PointerClaim | null;
  /** Where the camera starts, in metres. @default camera.position */
  position?: ArrayLike<number>;
  /** Heading about +Y in radians; 0 looks along −Z, positive turns left. @default towards camera.target */
  yaw?: number;
  /** Elevation of the view in radians, positive up. @default towards camera.target */
  pitch?: number;
  /** Where keys are read. The canvas then needs a `tabindex`; pass `window` to take keys page-wide. @default the canvas */
  keyTarget?: EventTarget;
  /** Where gamepads are read from. @default navigator.getGamepads() */
  gamepads?: () => ArrayLike<FlightGamepad | null>;
}

/** The FlightOptions a control keeps as fields: all but the ones read at creation. */
export type FlightSettings = Required<Omit<FlightOptions, 'position' | 'yaw' | 'pitch' | 'keyTarget' | 'gamepads'>>;

/** A camera flown from its own position, made by {@link createFlight}. */
export interface Flight extends FlightSettings {
  /** The camera the control writes into. */
  readonly camera: Camera;
  /** Camera position in metres. Change it in place. */
  readonly position: Float64Array;
  /** Heading in radians (upright mode reads and writes it). */
  yaw: number;
  /** Elevation in radians (upright mode reads and writes it). */
  pitch: number;
  /** Camera-to-world rotation [x, y, z, w]. Free mode reads and writes it; upright mode derives it. */
  readonly orientation: Float64Array;
  /**
   * Moves by the motion due over `dt` seconds and writes the camera (position, target one metre ahead, up). Call it
   * once a frame; with `dt` 0 it only writes the camera. Allocates nothing itself (`navigator.getGamepads()` returns
   * an array the browser makes).
   * @returns Whether the camera is still moving or input is held: a key, a stick, a trigger, a bumper in free mode or a
   * pointer on the canvas.
   */
  update(dt: number): boolean;
  /** Drops velocity, pending input and held keys. */
  stop(): void;
  /** Removes every listener and releases the pointer. `update` keeps working. A second call does nothing. */
  remove(): void;
}

const PITCH_CAP = Math.PI / 2 - 1e-3;
const SETTLED = 1e-7;
// Motion slots: pending rotation (pitch about x, yaw about y, roll about z), pending movement (right, up, back) in
// camera axes, velocity in camera axes; then this update's wanted velocity, rotation step and displacement. They
// travel in this array because a fractional number passed to a call V8 does not inline is boxed.
const LOOK = 0, PUSH = 3, VEL = 6, WANT = 9, TURN = 12, MOVE = 15, MOTION = 18;
// Held keys, one bit each.
const KEYS: Readonly<Record<string, number>> = {
  KeyW: 0, KeyS: 1, KeyA: 2, KeyD: 3, Space: 4, KeyC: 5, KeyQ: 6, KeyE: 7,
  ArrowLeft: 8, ArrowRight: 9, ArrowUp: 10, ArrowDown: 11, ShiftLeft: 12, ShiftRight: 13,
};

/**
 * Makes a flight camera. It starts where `camera` is and looks where it looks, unless the options say otherwise.
 * @param canvas The element that takes pointer input; null for a camera moved by keys on `keyTarget` or by code.
 * @example
 * const flight = createFlight(camera, canvas, { keyTarget: window, damping: 0.1 });
 * engine.start(scene, camera, dt => { flight.update(dt); });
 */
export function createFlight(camera: Camera, canvas: HTMLElement | null, options: FlightOptions = {}): Flight {
  if (typeof camera !== 'object' || camera === null || !(camera.position instanceof Float32Array)) fail('createFlight(camera, canvas, options): pass the camera first');
  if (canvas !== null && typeof (canvas as { addEventListener?: unknown }).addEventListener !== 'function') fail('createFlight(camera, canvas, options): canvas must be an element or null');
  return new FlightControl(camera, canvas, options);
}

class FlightControl implements Flight {
  readonly camera: Camera;
  readonly position = new Float64Array(3);
  readonly orientation = Float64Array.of(0, 0, 0, 1);
  // Doubles from the start: V8 then stores later values in place instead of boxing them.
  yaw = -0;
  pitch = -0;
  moveSpeed = -0;
  boost = -0;
  turnSpeed = -0;
  rollSpeed = -0;
  lookSpeed = -0;
  damping = -0;
  deadZone = -0;
  enableLook: boolean;
  enableMove: boolean;
  enableKeys: boolean;
  enableGamepad: boolean;
  pointerLock: boolean;
  claimPointer: PointerClaim | null;
  readonly motion = new Float64Array(MOTION);
  /** Bits of the keys held (KEYS). */
  held = 0;
  /** Pointers down on the canvas. */
  pointers = 0;
  #upright: boolean;
  #gamepads: (() => ArrayLike<FlightGamepad | null>) | null;
  #detach: (() => void) | null = null;

  constructor(camera: Camera, canvas: HTMLElement | null, options: FlightOptions) {
    this.camera = camera;
    this.#upright = options.upright ?? true;
    this.moveSpeed = options.moveSpeed ?? 5;
    this.boost = options.boost ?? 4;
    this.turnSpeed = options.turnSpeed ?? 2;
    this.rollSpeed = options.rollSpeed ?? 1.5;
    this.lookSpeed = options.lookSpeed ?? 0.003;
    this.damping = options.damping ?? 0;
    this.deadZone = options.deadZone ?? 0.15;
    this.enableLook = options.enableLook ?? true;
    this.enableMove = options.enableMove ?? true;
    this.enableKeys = options.enableKeys ?? true;
    this.enableGamepad = options.enableGamepad ?? true;
    this.pointerLock = options.pointerLock ?? false;
    this.claimPointer = options.claimPointer ?? null;
    if (!(this.deadZone >= 0 && this.deadZone < 1)) fail(`createFlight: deadZone is ${this.deadZone}, not in [0, 1)`);
    if (!(this.damping >= 0)) fail(`createFlight: damping is ${this.damping}, not at least 0`);
    checkNumbers('createFlight', {
      moveSpeed: this.moveSpeed, boost: this.boost, turnSpeed: this.turnSpeed, rollSpeed: this.rollSpeed,
      lookSpeed: this.lookSpeed, damping: this.damping, yaw: options.yaw ?? 0, pitch: options.pitch ?? 0,
    });
    checkPoint('createFlight', 'position', options.position);
    this.position.set(options.position ?? camera.position);
    const fx = camera.target[0] - camera.position[0], fy = camera.target[1] - camera.position[1], fz = camera.target[2] - camera.position[2];
    const length = Math.hypot(fx, fy, fz);
    this.yaw = options.yaw ?? (length > 0 ? Math.atan2(-fx, -fz) : 0);
    this.pitch = options.pitch ?? (length > 0 ? clamp(Math.asin(clamp(fy / length, -1, 1)), -PITCH_CAP, PITCH_CAP) : 0);
    fromHeading(this);
    const nav = (globalThis as { navigator?: { getGamepads?: () => ArrayLike<FlightGamepad | null> } }).navigator;
    this.#gamepads = options.gamepads ?? (typeof nav?.getGamepads === 'function' ? () => nav.getGamepads!() : null);
    const keyTarget = options.keyTarget ?? canvas;
    if (canvas !== null) this.#detach = listen(this, canvas, keyTarget!);
    else if (options.keyTarget !== undefined) this.#detach = listenKeys(this, options.keyTarget);
    writeCamera(this);
  }

  get upright(): boolean { return this.#upright; }

  // Converted when set, not in update: a drag may come in between.
  set upright(value: boolean) {
    if (value === this.#upright) return;
    this.#upright = value;
    if (value) toHeading(this);
    else fromHeading(this); // free mode starts from the heading on screen
  }

  update(dt: number): boolean {
    const m = this.motion;
    if (this.upright) fromHeading(this);
    m.fill(0, WANT, MOTION);
    const keys = this.enableKeys ? this.held : 0;
    let right = (keys >> 3 & 1) - (keys >> 2 & 1), rise = (keys >> 4 & 1) - (keys >> 5 & 1), back = (keys >> 1 & 1) - (keys & 1);
    let turnY = (keys >> 8 & 1) - (keys >> 9 & 1), turnX = (keys >> 10 & 1) - (keys >> 11 & 1), roll = (keys >> 6 & 1) - (keys >> 7 & 1);
    let fast = (keys >> 12 & 1) | (keys >> 13 & 1);
    const pads = this.enableGamepad && this.#gamepads !== null ? this.#gamepads() : null;
    let pad: FlightGamepad | null = null;
    if (pads !== null) for (let i = 0; i < pads.length && pad === null; i++) if (pads[i]?.connected) pad = pads[i];
    if (pad !== null) {
      const zone = this.deadZone, a = pad.axes, b = pad.buttons;
      // Radial dead zone per stick, the rest rescaled to 0..1.
      for (let stick = 0; stick < 2; stick++) {
        const x = a[2 * stick] || 0, y = a[2 * stick + 1] || 0, r = Math.sqrt(x * x + y * y);
        if (!(r > zone)) continue;
        const k = Math.min(1, (r - zone) / (1 - zone)) / r;
        if (stick === 0) { right += x * k; back += y * k; }
        else { turnY -= x * k; turnX -= y * k; }
      }
      rise += (b[7]?.value ?? 0) - (b[6]?.value ?? 0);
      roll += (b[4]?.value ?? 0) - (b[5]?.value ?? 0);
      if (b[10]?.pressed) fast = 1;
    }
    // Turning leaves no motion due after the update that applies it, so what drives the camera counts by itself.
    const driven = this.pointers > 0 || turnX !== 0 || turnY !== 0 || (!this.upright && roll !== 0)
      || (this.enableMove && (right !== 0 || rise !== 0 || back !== 0));
    if (!(dt > 0)) {
      writeCamera(this);
      return driven || this.moving();
    }
    if (this.enableMove) {
      const size = Math.sqrt(right * right + rise * rise + back * back);
      if (size > 0) {
        const speed = (this.moveSpeed * (fast ? this.boost : 1)) / Math.max(1, size);
        m[WANT] = right * speed; m[WANT + 1] = rise * speed; m[WANT + 2] = back * speed;
      }
    }
    const d = this.damping, keep = d > 0 ? Math.exp(-dt / d) : 0;
    for (let c = 0; c < 3; c++) {
      const look = m[LOOK + c], lookRest = Math.abs(look * keep) < SETTLED ? 0 : look * keep;
      m[LOOK + c] = lookRest;
      m[TURN + c] = look - lookRest;
      const push = m[PUSH + c], pushRest = Math.abs(push * keep) < SETTLED ? 0 : push * keep;
      m[PUSH + c] = pushRest;
      m[MOVE + c] = push - pushRest;
    }
    m[TURN] += clamp(turnX, -1, 1) * this.turnSpeed * dt;
    m[TURN + 1] += clamp(turnY, -1, 1) * this.turnSpeed * dt;
    if (!this.upright) m[TURN + 2] += clamp(roll, -1, 1) * this.rollSpeed * dt;
    // Turned first: this update's movement follows the new heading.
    if (this.upright) {
      this.yaw += m[TURN + 1];
      this.pitch = clamp(this.pitch + m[TURN], -PITCH_CAP, PITCH_CAP);
      fromHeading(this);
    } else rotateLocal(this.orientation, m);
    for (let c = 0; c < 3; c++) {
      const want = m[WANT + c], v = m[VEL + c];
      let next = want + (v - want) * keep;
      if (want === 0 && Math.abs(next) < SETTLED) next = 0;
      m[MOVE + c] += want * dt + (v - want) * d * (1 - keep);
      m[VEL + c] = next;
    }
    translateLocal(this.position, this.orientation, m);
    writeCamera(this);
    return driven || this.moving();
  }

  moving(): boolean {
    const m = this.motion;
    for (let c = LOOK; c < WANT; c++) if (m[c] !== 0) return true;
    return this.enableKeys && this.held !== 0;
  }

  stop(): void {
    this.motion.fill(0);
    this.held = 0;
  }

  readonly remove = (): void => {
    const detach = this.#detach;
    this.#detach = null;
    detach?.();
    this.held = 0;
    this.pointers = 0;
  };
}

/** orientation = Ry(yaw) · Rx(pitch). */
function fromHeading(f: FlightControl): void {
  const sy = Math.sin(f.yaw / 2), cy = Math.cos(f.yaw / 2), sx = Math.sin(f.pitch / 2), cx = Math.cos(f.pitch / 2), q = f.orientation;
  q[0] = cy * sx; q[1] = sy * cx; q[2] = -sy * sx; q[3] = cy * cx;
}

/** yaw and pitch of the direction the free orientation looks in; roll is dropped. */
function toHeading(f: FlightControl): void {
  const q = f.orientation;
  const fx = -2 * (q[0] * q[2] + q[3] * q[1]), fy = -2 * (q[1] * q[2] - q[3] * q[0]), fz = -(1 - 2 * (q[0] * q[0] + q[1] * q[1]));
  f.yaw = Math.atan2(-fx, -fz);
  f.pitch = clamp(Math.asin(clamp(fy, -1, 1)), -PITCH_CAP, PITCH_CAP);
}

/** q = q · exp(motion[TURN..] / 2): a turn by that rotation vector about the camera's own axes. */
function rotateLocal(q: Float64Array, m: Float64Array): void {
  const x = m[TURN], y = m[TURN + 1], z = m[TURN + 2], angle = Math.sqrt(x * x + y * y + z * z);
  if (angle === 0) return;
  const k = Math.sin(angle / 2) / angle, bw = Math.cos(angle / 2), bx = x * k, by = y * k, bz = z * k;
  const ax = q[0], ay = q[1], az = q[2], aw = q[3];
  const rx = aw * bx + ax * bw + ay * bz - az * by;
  const ry = aw * by - ax * bz + ay * bw + az * bx;
  const rz = aw * bz + ax * by - ay * bx + az * bw;
  const rw = aw * bw - ax * bx - ay * by - az * bz;
  const n = 1 / Math.sqrt(rx * rx + ry * ry + rz * rz + rw * rw);
  q[0] = rx * n; q[1] = ry * n; q[2] = rz * n; q[3] = rw * n;
}

/** position += q applied to motion[MOVE..], a displacement in camera axes. */
function translateLocal(p: Float64Array, q: Float64Array, m: Float64Array): void {
  const x = q[0], y = q[1], z = q[2], w = q[3], vx = m[MOVE], vy = m[MOVE + 1], vz = m[MOVE + 2];
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
  p[0] += vx + w * tx + y * tz - z * ty;
  p[1] += vy + w * ty + z * tx - x * tz;
  p[2] += vz + w * tz + x * ty - y * tx;
}

function writeCamera(f: FlightControl): void {
  const cam = f.camera, p = f.position, q = f.orientation, x = q[0], y = q[1], z = q[2], w = q[3];
  cam.position[0] = p[0]; cam.position[1] = p[1]; cam.position[2] = p[2];
  cam.target[0] = p[0] - 2 * (x * z + w * y);
  cam.target[1] = p[1] - 2 * (y * z - w * x);
  cam.target[2] = p[2] - (1 - 2 * (x * x + y * y));
  if (f.upright) { cam.up[0] = 0; cam.up[1] = 1; cam.up[2] = 0; }
  else { cam.up[0] = 2 * (x * y - w * z); cam.up[1] = 1 - 2 * (x * x + z * z); cam.up[2] = 2 * (y * z + w * x); }
}

function onKey(f: FlightControl, e: KeyboardEvent, down: boolean): void {
  const bit = KEYS[e.code];
  if (bit === undefined) return;
  if (!down) { f.held &= ~(1 << bit); return; }
  if (!f.enableKeys || e.ctrlKey || e.metaKey || e.altKey) return;
  f.held |= 1 << bit;
  e.preventDefault();
}

function listenKeys(f: FlightControl, target: EventTarget): () => void {
  const down = (e: Event): void => onKey(f, e as KeyboardEvent, true);
  const up = (e: Event): void => onKey(f, e as KeyboardEvent, false);
  const blur = (): void => { f.held = 0; };
  target.addEventListener('keydown', down);
  target.addEventListener('keyup', up);
  target.addEventListener('blur', blur);
  return () => {
    target.removeEventListener('keydown', down);
    target.removeEventListener('keyup', up);
    target.removeEventListener('blur', blur);
  };
}

function listen(f: FlightControl, element: HTMLElement, keyTarget: EventTarget): () => void {
  const m = f.motion;
  let spread = 0, midX = 0, midY = 0;
  const locked = (): boolean => element.ownerDocument?.pointerLockElement === element;
  const look = (dx: number, dy: number): void => {
    if (!f.enableLook) return;
    m[LOOK + 1] -= dx * f.lookSpeed;
    m[LOOK] -= dy * f.lookSpeed;
    if (!(f.damping > 0)) settle(f);
  };
  /** Metres for a finger's travel: moveSpeed per 200 CSS pixels. */
  const push = (right: number, rise: number, back: number): void => {
    if (!f.enableMove) return;
    const k = f.moveSpeed / 200;
    m[PUSH] += right * k; m[PUSH + 1] += rise * k; m[PUSH + 2] += back * k;
    if (!(f.damping > 0)) settle(f);
  };
  const pair = (held: HeldPointers): void => {
    spread = Math.hypot(held.xs[0] - held.xs[1], held.ys[0] - held.ys[1]);
    midX = (held.xs[0] + held.xs[1]) / 2; midY = (held.ys[0] + held.ys[1]) / 2;
  };
  // The free mouse while the pointer is locked: no button, so no capture reports it.
  const free = (e: PointerEvent): void => { if (locked() && e.pointerType === 'mouse') look(e.movementX, e.movementY); };
  element.addEventListener('pointermove', free);
  const detach = listenControl(element, keyTarget, {
    claim: () => f.claimPointer,
    claimed: () => f.stop(),
    down: (e, held) => {
      const touch = e.pointerType === 'touch';
      if (held.count === 1) {
        if (!touch) return false;
        spread = Math.hypot(held.xs[0] - at[0], held.ys[0] - at[1]);
        midX = (held.xs[0] + at[0]) / 2; midY = (held.ys[0] + at[1]) / 2;
        f.pointers = 2;
        return true;
      }
      if (!touch && e.button !== 0) return false;
      // A refused lock (a frame without allow-pointer-lock, a press right after Escape) leaves the drag to look around.
      if (!touch && f.pointerLock && !locked()) (element.requestPointerLock?.() as Promise<void> | undefined)?.catch(() => {});
      f.pointers = 1;
      return true;
    },
    move: (_e, held, _index, dx, dy) => {
      if (held.count === 1) { if (!locked()) look(dx, dy); return; }
      const x = midX, y = midY, s = spread;
      pair(held);
      // Spreading the fingers moves forward, dragging them moves the view's plane with them.
      push(x - midX, midY - y, s - spread);
    },
    up: (_e, held) => { f.pointers = held.count; },
    wheel: e => {
      if (!f.enableMove) return;
      e.preventDefault();
      push(0, 0, wheelPixels(e));
    },
    menu: () => false,
    keyDown: e => onKey(f, e, true),
    keyUp: e => onKey(f, e, false),
    blur: () => { f.held = 0; },
  });
  return () => {
    element.removeEventListener('pointermove', free);
    if (locked()) element.ownerDocument.exitPointerLock();
    detach();
  };
}

/** Applies the pointer's look and movement at once (damping 0). */
function settle(f: FlightControl): void {
  const m = f.motion;
  m[TURN] = m[LOOK]; m[TURN + 1] = m[LOOK + 1]; m[TURN + 2] = 0;
  if (f.upright) {
    f.yaw += m[TURN + 1];
    f.pitch = clamp(f.pitch + m[TURN], -PITCH_CAP, PITCH_CAP);
    fromHeading(f);
  } else rotateLocal(f.orientation, m);
  m[MOVE] = m[PUSH]; m[MOVE + 1] = m[PUSH + 1]; m[MOVE + 2] = m[PUSH + 2];
  translateLocal(f.position, f.orientation, m);
  m.fill(0, LOOK, VEL);
}
