// Look helper: yaw and pitch deltas per frame for first- and third-person
// cameras, the same whichever device moves them:
//
//   pointer lock     movementX/Y while the element holds the lock
//   drag             pointer drag while there is no lock (lock refused, not yet
//                    granted, or not wanted), with the same sensitivity, so game
//                    code never branches on whether the lock exists
//   stick            gamepad stick as a turn rate, with a response curve and
//                    turn acceleration at full deflection
//   touch zone       a drag that starts inside a screen region
//
// Pointer lock may be refused: a sandboxed frame without the allow-pointer-lock
// permission rejects every request with a SecurityError that says so, and
// browsers also refuse (with a SecurityError) a re-request shortly after the
// user exited with Escape, or a request the user escaped from. The helper
// requests the lock inside a user gesture (a click on the element by default).
// A refusal that names the block (lockError 'blocked') is permanent for the session
// (lockAvailable = false, drag takes over); other failures are transient, and
// three in a row without any success also give up. It re-requests on the next
// click after the user exits. A full screen request uses up a click's
// activation, so fullscreenThenLock() spends one click on each.
//
// Conventions: yaw turns about +Y (positive = turn left, counter-clockwise seen
// from above), pitch positive looks up; yaw 0, pitch 0 looks down −Z.

import {
  MASK_MOUSE, MASK_PEN, MAX_PADS, OWNER_LOOK, PAD_AXIS_SLOTS, POINTER_MOUSE, POINTER_PEN, POINTER_TOUCH, mouseMaskOf, pointerMaskOf, stickOf,
  type MouseButtonName, type PointerTypeName, type StickName,
} from './codes.ts';
import type { Input, InputProcessor } from './input.ts';
import type { ElementLike } from './host.ts';

export type LockState = 'unsupported' | 'idle' | 'pending' | 'locked' | 'refused';

export interface LookOptions {
  /** Radians per CSS px of mouse or pen motion (locked or dragged). */
  mouseSensitivity?: number;
  /** Radians per CSS px of touch-zone drag. */
  touchSensitivity?: number;
  invertX?: boolean;
  invertY?: boolean;
  /** Mouse acceleration: gain = 1 + k × speed (CSS px per ms), at most mouseAccelerationMax. 0 = off. */
  mouseAcceleration?: number;
  mouseAccelerationMax?: number;
  /** Stick: turn rates at full deflection (rad/s), response exponent (1 = linear). */
  stickYawRate?: number;
  stickPitchRate?: number;
  stickExponent?: number;
  /** Turn acceleration: after `delay` s beyond `threshold` deflection the rate ramps to × multiplier over `time` s. */
  stickAccelThreshold?: number;
  stickAccelDelay?: number;
  stickAccelTime?: number;
  stickAccelMultiplier?: number;
  /** The stick that turns the view (default 'right'); null for none. */
  stick?: StickName | null;
  /** Pad index, −1 = whichever pad deflects most. */
  pad?: number;
  /** Use pointer lock when it can be had (default true). */
  pointerLock?: boolean;
  /** Request the lock on a click on the element (default true). */
  lockOnClick?: boolean;
  /** Ask for raw, unaccelerated motion where supported (default true). */
  unadjustedMovement?: boolean;
  /** Drag to look while not locked (default true). */
  drag?: boolean;
  /** Mouse buttons that drag (default left and right). */
  dragButtons?: readonly MouseButtonName[];
  /** Pointer types that drag (default mouse and pen). */
  dragPointerTypes?: readonly PointerTypeName[];
  /** Touch look zone in normalised element coordinates [x0, y0, x1, y1] (y down); null = none. Default: right half. */
  touchZone?: [number, number, number, number] | null;
  yaw?: number;
  pitch?: number;
  pitchMin?: number;
  pitchMax?: number;
  /** Drop locked motion above this many CSS px in one frame (platform glitches); 0 = keep all. */
  spikeLimit?: number;
}

export interface Look extends InputProcessor {
  yaw: number;
  pitch: number;
  /** Change this frame, radians. */
  yawDelta: number;
  pitchDelta: number;
  /** The source that moved the view last in this frame: mouse or drag, then touch, then stick ('' when none did). */
  source: '' | 'mouse' | 'drag' | 'stick' | 'touch';
  enabled: boolean;
  mouseSensitivity: number;
  touchSensitivity: number;
  invertX: boolean;
  invertY: boolean;
  mouseAcceleration: number;
  mouseAccelerationMax: number;
  stickYawRate: number;
  stickPitchRate: number;
  stickExponent: number;
  pitchMin: number;
  pitchMax: number;
  lockOnClick: boolean;
  // State below is written by the helper; treat it as read-only. (Plain fields, not
  // getters: an object literal with accessors becomes a dictionary-mode object, and
  // every number stored into one allocates.)
  lockState: LockState;
  /** true once a lock succeeded, false when it is unavailable for this session, null before the first attempt. */
  lockAvailable: boolean | null;
  /** The lock was acquired / lost this frame (lost = the user pressed Escape or the browser exited it). */
  lockAcquired: boolean;
  lockLost: boolean;
  /** A drag (mouse or touch zone) is turning the view. */
  dragging: boolean;
  /** Call inside a gesture handler (or use lockOnClick). */
  requestLock(): boolean;
  exitLock(): void;
  /** The next gesture (click or key press) requests the lock. */
  lockOnNextGesture(): void;
  /** The next gesture requests full screen, the one after it the lock. */
  fullscreenThenLock(target?: ElementLike): void;
  setAngles(yaw: number, pitch: number): void;
  /** Unit view direction for the current angles. */
  forward(out: Float32Array | number[]): Float32Array | number[];
}

// The recorded owner code is shared by all cameras. Track which look holds each
// live pointer so another controller cannot move with it or release its drag.
const lookOwners = new WeakMap<Input, (Look | undefined)[]>();

export function createLook(input: Input, o: LookOptions = {}): Look {
  const zone = o.touchZone === undefined ? [0.5, 0, 1, 1] : o.touchZone;
  const dragButtons = o.dragButtons ? mouseMaskOf(o.dragButtons) : 0b101;
  const dragTypes = o.dragPointerTypes ? pointerMaskOf(o.dragPointerTypes) : MASK_MOUSE | MASK_PEN;
  const stick = o.stick === null ? -1 : stickOf(o.stick ?? 'right'), pad = o.pad ?? -1;
  const useLock = o.pointerLock ?? true;
  const unadjusted = o.unadjustedMovement ?? true;
  const dragOn = o.drag ?? true;
  const spike = o.spikeLimit ?? 0;
  const accelThreshold = o.stickAccelThreshold ?? 0.9, accelDelay = o.stickAccelDelay ?? 0.25;
  const accelTime = o.stickAccelTime ?? 0.35, accelMul = o.stickAccelMultiplier ?? 1.8;
  const hasLock = input.element !== null && typeof input.element.requestPointerLock === 'function';

  let failures = 0, seenErrors = input.stats.lockErrors;
  let lockNext = false, fullscreenNext = false;
  let fsTarget: ElementLike | undefined;
  // Scalars kept in a typed array: doubles in closure variables or passed as
  // arguments are boxed on every write. [frame ms, full-deflection time, pending since, yaw acc, pitch acc, and this
  // frame's mouse sensitivity, acceleration and its maximum]
  const st = new Float64Array(8);
  st[0] = 16.6667;
  const FRAME_MS = 0, FULL = 1, PENDING = 2, YAW = 3, PITCH = 4, SENS = 5, ACCEL = 6, ACCEL_MAX = 7;

  /** Motion to add, CSS px: [dx, dy]. */
  const mv = new Float64Array(2);
  // Drags held back for one frame (the press frame belongs to the game's picking): motion since the press, and the pointer id.
  const cap = input.pointers.capacity;
  const owners = lookOwners.get(input) ?? new Array<Look | undefined>(cap);
  lookOwners.set(input, owners);
  const pendX = new Float32Array(cap), pendY = new Float32Array(cap), pendId = new Int32Array(cap), pend = new Uint8Array(cap);

  /** Adds mv (mouse or pen motion, CSS px) to the accumulators, with acceleration. */
  function addMotion(): void {
    const dx = mv[0], dy = mv[1];
    if (dx === 0 && dy === 0) return;
    // The settings come from st, copied by update(): read from the look here, they cost 16 B on a call once inputs of
    // other shapes had been through this code (measured with the exact allocation sampler).
    const k = st[ACCEL];
    let g = 1;
    if (k > 0) {
      g = 1 + k * Math.sqrt(dx * dx + dy * dy) / st[FRAME_MS];
      if (g > st[ACCEL_MAX]) g = st[ACCEL_MAX];
    }
    const sens = st[SENS] * g;
    st[YAW] -= dx * sens;
    st[PITCH] -= dy * sens;
  }

  const look: Look = {
    order: 200,
    yaw: o.yaw ?? 0, pitch: o.pitch ?? 0, yawDelta: 0, pitchDelta: 0, source: '', enabled: true,
    mouseSensitivity: o.mouseSensitivity ?? 0.0025,
    touchSensitivity: o.touchSensitivity ?? 0.005,
    invertX: o.invertX ?? false, invertY: o.invertY ?? false,
    mouseAcceleration: o.mouseAcceleration ?? 0, mouseAccelerationMax: o.mouseAccelerationMax ?? 3,
    stickYawRate: o.stickYawRate ?? 3, stickPitchRate: o.stickPitchRate ?? 2, stickExponent: o.stickExponent ?? 1.8,
    pitchMin: o.pitchMin ?? -1.5, pitchMax: o.pitchMax ?? 1.5,
    lockOnClick: o.lockOnClick ?? true,
    lockState: hasLock ? 'idle' : 'unsupported',
    lockAvailable: hasLock ? null : false,
    lockAcquired: false, lockLost: false, dragging: false,

    requestLock() {
      if (!useLock || !hasLock || look.lockState === 'refused' || look.lockState === 'locked' || look.lockState === 'pending') return false;
      if (!input.requestPointerLock(unadjusted)) return false;
      look.lockState = 'pending';
      st[PENDING] = input.time;
      return true;
    },
    exitLock() {
      lockNext = false;
      input.exitPointerLock();
    },
    lockOnNextGesture() { lockNext = true; },
    fullscreenThenLock(target) { fullscreenNext = true; fsTarget = target; },
    setAngles(yaw, pitch) {
      look.yaw = yaw;
      look.pitch = pitch < look.pitchMin ? look.pitchMin : pitch > look.pitchMax ? look.pitchMax : pitch;
    },
    forward(out) {
      const cp = Math.cos(look.pitch);
      out[0] = -Math.sin(look.yaw) * cp;
      out[1] = Math.sin(look.pitch);
      out[2] = -Math.cos(look.yaw) * cp;
      return out;
    },

    update() {
      look.lockAcquired = false; look.lockLost = false;
      // Lock state follows the input's (recorded) lock events.
      if (input.locked) {
        if (look.lockState !== 'locked') { look.lockAcquired = true; look.lockState = 'locked'; look.lockAvailable = true; failures = 0; }
      } else if (look.lockState === 'locked') {
        look.lockLost = true;
        look.lockState = 'idle';
      }
      if (input.stats.lockErrors !== seenErrors) {
        seenErrors = input.stats.lockErrors;
        const code = input.lockError;
        if (code === 'unavailable') { look.lockState = 'unsupported'; look.lockAvailable = false; }
        else if (code === 'blocked') { look.lockState = 'refused'; look.lockAvailable = false; }
        else if (look.lockState !== 'locked') {
          failures++;
          look.lockState = failures >= 3 && !input.lockEverSucceeded ? 'refused' : 'idle';
          if (look.lockState === 'refused') look.lockAvailable = false;
        }
      }

      // A request the browser never answered (no promise, no event) stops blocking new ones.
      if (look.lockState === 'pending' && input.time - st[PENDING] > 2000) look.lockState = 'idle';

      let src: Look['source'] = '';
      st[YAW] = 0; st[PITCH] = 0;
      const p = input.pointers;
      st[FRAME_MS] = input.dt > 0 ? input.dt * 1000 : 16.6667;
      st[SENS] = look.mouseSensitivity; st[ACCEL] = look.mouseAcceleration; st[ACCEL_MAX] = look.mouseAccelerationMax;
      look.dragging = false;
      if (look.enabled && !input.pointerBlocked) {
        const m = p.mouse;
        if (input.locked) {
          if (m >= 0) {
            const mx = p.moveX[m], my = p.moveY[m];
            if ((mx !== 0 || my !== 0) && !(spike > 0 && mx * mx + my * my > spike * spike)) {
              mv[0] = mx; mv[1] = my;
              addMotion();
              src = 'mouse';
            }
          }
          // A lock owns the mouse; release any drag it held.
          for (let s = 0; s < p.capacity; s++) if (p.owner[s] === OWNER_LOOK && p.type[s] !== POINTER_TOUCH) {
            p.owner[s] = 0; owners[s] = undefined; pend[s] = 0;
          }
        } else if (dragOn) {
          for (let s = 0; s < p.capacity; s++) {
            if (!p.used[s]) continue;
            const t = p.type[s];
            if (t === POINTER_TOUCH) continue;
            const typeBit = t === POINTER_MOUSE ? MASK_MOUSE : t === POINTER_PEN ? MASK_PEN : 0;
            const owner = p.owner[s];
            if (!(dragTypes & typeBit) || (owner !== 0 && (owner !== OWNER_LOOK || (owners[s] && owners[s] !== look)))) {
              pend[s] = 0; continue;
            }
            if (!(p.buttons[s] & dragButtons)) {
              if (owner === OWNER_LOOK) { p.owner[s] = 0; owners[s] = undefined; }
              pend[s] = 0; continue;
            }
            // The press frame belongs to the game's own picking, which runs after beginFrame():
            // keep the motion since the press and apply it next frame if the pointer is still free.
            if (owner === 0 && p.began[s]) {
              pend[s] = 1; pendId[s] = p.id[s];
              pendX[s] = p.x[s] - p.downX[s]; pendY[s] = p.y[s] - p.downY[s];
              continue;
            }
            p.owner[s] = OWNER_LOOK;
            owners[s] = look;
            look.dragging = true;
            mv[0] = p.dx[s]; mv[1] = p.dy[s];
            if (pend[s] && pendId[s] === p.id[s]) { mv[0] += pendX[s]; mv[1] += pendY[s]; }
            pend[s] = 0;
            if (mv[0] !== 0 || mv[1] !== 0) { addMotion(); src = 'drag'; }
          }
        }
        if (zone) {
          const w = input.width, h = input.height;
          for (let s = 0; s < p.capacity; s++) {
            if (!p.used[s] || p.type[s] !== POINTER_TOUCH) continue;
            if (p.owner[s] === 0 && p.began[s] && !p.ended[s]) {
              const nx = w > 0 ? p.downX[s] / w : 0, ny = h > 0 ? p.downY[s] / h : 0;
              if (nx >= zone[0] && nx <= zone[2] && ny >= zone[1] && ny <= zone[3]) {
                p.owner[s] = OWNER_LOOK; owners[s] = look;
              }
            }
            if (p.owner[s] !== OWNER_LOOK || (owners[s] && owners[s] !== look)) continue;
            owners[s] = look;
            look.dragging = true;
            const dx = p.dx[s], dy = p.dy[s];
            if (dx !== 0 || dy !== 0) { st[YAW] -= dx * look.touchSensitivity; st[PITCH] -= dy * look.touchSensitivity; src = 'touch'; }
          }
        }
      } else {
        // The mouse slot survives button release. Drop both ownership and pending press motion.
        for (let s = 0; s < p.capacity; s++) {
          if (p.owner[s] === OWNER_LOOK && owners[s] === look) { p.owner[s] = 0; owners[s] = undefined; }
          pend[s] = 0;
        }
      }
      if (look.enabled && stick >= 0 && !input.padBlocked && input.pads.count > 0) {
        // Read the processed axes directly (pad −1: the most deflected stick).
        const ps = input.pads.state, axes = ps.axes;
        let use = -1, best = -1;
        for (let i = 0; i < MAX_PADS; i++) {
          if (!ps.connected[i] || (pad >= 0 && i !== pad)) continue;
          const o = i * PAD_AXIS_SLOTS + stick * 2;
          const m2 = axes[o] * axes[o] + axes[o + 1] * axes[o + 1];
          if (m2 > best) { best = m2; use = i; }
        }
        const o = use * PAD_AXIS_SLOTS + stick * 2;
        const x = use >= 0 ? axes[o] : 0, y = use >= 0 ? -axes[o + 1] : 0;
        const mag = Math.sqrt(x * x + y * y);
        if (mag > 0) {
          const curved = Math.pow(mag > 1 ? 1 : mag, look.stickExponent) / mag;
          let accel = 1;
          if (mag >= accelThreshold) {
            st[FULL] += input.dt;
            const t = (st[FULL] - accelDelay) / accelTime;
            accel = t <= 0 ? 1 : t >= 1 ? accelMul : 1 + (accelMul - 1) * t;
          } else st[FULL] = 0;
          st[YAW] -= x * curved * look.stickYawRate * accel * input.dt;
          st[PITCH] += y * curved * look.stickPitchRate * accel * input.dt;
          src = 'stick';
        } else st[FULL] = 0;
      }
      let yd = st[YAW], pd = st[PITCH];
      if (look.invertX) yd = -yd;
      if (look.invertY) pd = -pd;
      look.yaw += yd;
      const before = look.pitch;
      let np = before + pd;
      if (np < look.pitchMin) np = look.pitchMin; else if (np > look.pitchMax) np = look.pitchMax;
      look.pitch = np;
      look.yawDelta = yd;
      look.pitchDelta = np - before;
      look.source = src;
    },

    reset() {
      owners.fill(undefined);
      look.yawDelta = 0; look.pitchDelta = 0; look.source = '';
      look.lockAcquired = false; look.lockLost = false; look.dragging = false; st[FULL] = 0;
      pend.fill(0);
      seenErrors = input.stats.lockErrors;
      if (look.lockState === 'locked' && !input.locked) look.lockState = 'idle';
    },
  };

  input.onGesture((kind, pointerType) => {
    if (!look.enabled || !useLock || !hasLock || input.replaying) return;
    if (fullscreenNext) {
      fullscreenNext = false;
      if (input.requestFullscreen(fsTarget)) { lockNext = true; return; }
    }
    // Full screen took this gesture's activation; the lock waits for the next one.
    if (input.activationUsed) { lockNext = true; return; }
    const click = kind === 'pointerdown' && (pointerType === 'mouse' || pointerType === 'pen');
    if (!lockNext && !(look.lockOnClick && click)) return;
    if (look.requestLock()) lockNext = false;
  });

  input.addProcessor(look);
  return look;
}
