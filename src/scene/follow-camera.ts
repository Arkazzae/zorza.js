// A camera on an arm behind a moving target. Each update places the camera at the target's anchor point plus an
// offset, looking at the anchor. The arm optionally turns with the target's heading. When an obstruction query
// reports something between the anchor and the camera, the arm shortens at once to keep the line of sight, then
// grows back smoothly once the way is clear. Smoothing is exponential in time, so 30, 60 and 120 frames per
// second follow the same curve.
//
// The camera never feeds back into the simulation: it reads a pose and writes camera.position and camera.target.
// Allocation-free after creation.

import { fail } from '../core/assert.ts';
import type { Camera } from '../scene-contract/camera.ts';

/**
 * Shortens the camera's arm to the first obstruction. `arm` holds the anchor x, y, z, the unit direction from the
 * anchor towards the camera x, y, z, and the distance to search. The query lowers arm[6] to the distance of the
 * nearest obstruction along the direction and leaves it when nothing lies within it. (The arm travels in an array
 * because a fractional number passed to or returned from a call is allocated.) zorzajs/physics supplies one:
 * cameraObstruction(world, options).
 */
export type ObstructionQuery = (arm: Float64Array) => void;

export interface FollowCameraOptions {
  /** The point looked at, relative to the target's origin, in metres (default [0, 1, 0]). Obstruction rays start here. */
  anchor?: readonly [number, number, number];
  /** Where the camera sits relative to the anchor, in metres (default [0, 2, 6]): above and behind along +z. */
  offset?: readonly [number, number, number];
  /**
   * Turn the anchor and offset with the target's heading, its rotation about +y, so the camera stays behind a
   * target that faces −z when unrotated. Default false: both are in world axes.
   */
  turnWithTarget?: boolean;
  /** Seconds for the arm to swing round to a new heading (time constant; 0 follows at once). Default 0.25. */
  turnTime?: number;
  /** Seconds for the arm to grow back once an obstruction clears (time constant; 0 at once). Default 0.35. */
  recoverTime?: number;
  /** Gap kept between the camera and an obstruction, in metres. Default 0.2. */
  margin?: number;
}

export interface FollowCamera {
  readonly options: Readonly<Required<FollowCameraOptions>>;
  /** Current arm length in metres (shorter than the offset while something is in the way). */
  readonly distance: number;
  /** Current heading in radians (0 unless turnWithTarget). */
  readonly heading: number;
}

// State: ready, distance, heading; then the settings: arm length, margin, turn and recover times, anchor xyz,
// offset xyz. The numbers sit in a typed array because the update reads them as raw doubles: one read from an
// object field and merged with a computed value would be boxed each frame.
const READY = 0, DISTANCE = 1, HEADING = 2, LENGTH = 3, MARGIN = 4, TURN = 5, RECOVER = 6, ANCHOR = 7, OFFSET = 10;

interface FollowState extends FollowCamera {
  readonly s: Float64Array;
  /** The arm handed to the obstruction query. */
  readonly arm: Float64Array;
}

function vec3(where: string, name: string, v: readonly number[] | undefined, fallback: [number, number, number]): [number, number, number] {
  if (v === undefined) return fallback;
  if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite)) fail(`${where}: ${name} is not three finite numbers`);
  return [v[0], v[1], v[2]];
}

function nonNegative(where: string, name: string, v: number | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  if (!(typeof v === 'number' && Number.isFinite(v) && v >= 0)) fail(`${where}: ${name} is ${v}, not a finite number of at least 0`);
  return v;
}

export function createFollowCamera(options: FollowCameraOptions = {}): FollowCamera {
  const fn = 'createFollowCamera';
  const anchor = vec3(fn, 'anchor', options.anchor, [0, 1, 0]);
  const offset = vec3(fn, 'offset', options.offset, [0, 2, 6]);
  const length = Math.sqrt(offset[0] * offset[0] + offset[1] * offset[1] + offset[2] * offset[2]);
  if (!(length > 0)) fail(`${fn}: offset is [0, 0, 0]; the camera needs to sit away from the anchor`);
  const resolved = {
    anchor, offset, turnWithTarget: options.turnWithTarget === true,
    turnTime: nonNegative(fn, 'turnTime', options.turnTime, 0.25),
    recoverTime: nonNegative(fn, 'recoverTime', options.recoverTime, 0.35),
    margin: nonNegative(fn, 'margin', options.margin, 0.2),
  };
  const s = new Float64Array(13);
  s[LENGTH] = length; s[MARGIN] = resolved.margin; s[TURN] = resolved.turnTime; s[RECOVER] = resolved.recoverTime;
  s.set(anchor, ANCHOR); s.set(offset, OFFSET);
  const state: FollowState = {
    options: resolved, s, arm: new Float64Array(7),
    get distance() { return s[DISTANCE]; },
    get heading() { return s[HEADING]; },
  };
  return state;
}

/** Forget the arm's history: the next update places the camera without smoothing (after a cut or a teleport). */
export function resetFollowCamera(follow: FollowCamera): void {
  (follow as FollowState).s[READY] = 0;
}

/**
 * Moves `camera` for a target at `pose` (x, y, z and quaternion qx, qy, qz, qw, as Scene.syncBody and
 * World.writePose use) after `dt` seconds. With `obstruction`, the arm is no longer than the distance it reports
 * from the anchor towards the camera, less the margin (down to a thousandth of the full arm, so the camera never
 * reaches the anchor itself). follow.distance gives the arm length used.
 */
export function updateFollowCamera(follow: FollowCamera, camera: Camera, pose: ArrayLike<number>, dt: number, obstruction?: ObstructionQuery | null): void {
  const f = follow as FollowState, s = f.s;
  if (!(dt >= 0)) dt = 0;
  const first = s[READY] === 0;
  const length = s[LENGTH], margin = s[MARGIN], turnTime = s[TURN], recoverTime = s[RECOVER];
  // Heading: the target's forward (−z turned by its rotation) seen from above.
  let heading = 0;
  if (f.options.turnWithTarget) {
    const qx = pose[3], qy = pose[4], qz = pose[5], qw = pose[6];
    // −z rotated by q, x and z components.
    const fx = -2 * (qx * qz + qw * qy), fz = -(1 - 2 * (qx * qx + qy * qy));
    const wanted = fx * fx + fz * fz > 1e-12 ? Math.atan2(-fx, -fz) : s[HEADING];
    if (first) heading = wanted;
    else {
      let turn = wanted - s[HEADING];
      turn -= Math.PI * 2 * Math.round(turn / (Math.PI * 2));
      // 1 − e^(−dt / τ): the share of the remaining gap closed over dt (written out: a call would box its result).
      heading = s[HEADING] + turn * (turnTime > 0 ? 1 - Math.exp(-dt / turnTime) : 1);
    }
  }
  const c = Math.cos(heading), sn = Math.sin(heading);
  // Rotation about +y by `heading`: x' = c·x + s·z, z' = −s·x + c·z.
  const ax = s[ANCHOR], ay = s[ANCHOR + 1], az = s[ANCHOR + 2], ox = s[OFFSET], oy = s[OFFSET + 1], oz = s[OFFSET + 2];
  const px = pose[0] + c * ax + sn * az, py = pose[1] + ay, pz = pose[2] - sn * ax + c * az;
  const dx = (c * ox + sn * oz) / length, dy = oy / length, dz = (-sn * ox + c * oz) / length;
  let allowed = length;
  if (obstruction) {
    const arm = f.arm, search = length + margin;
    arm[0] = px; arm[1] = py; arm[2] = pz; arm[3] = dx; arm[4] = dy; arm[5] = dz; arm[6] = search;
    obstruction(arm);
    const free = arm[6];
    if (free < search) allowed = Math.max(length * 1e-3, Math.min(length, free - margin));
  }
  let distance = allowed;
  if (!first && allowed > s[DISTANCE]) {
    const share = recoverTime > 0 ? 1 - Math.exp(-dt / recoverTime) : 1;
    distance = s[DISTANCE] + (allowed - s[DISTANCE]) * share;
  }
  s[READY] = 1; s[DISTANCE] = distance; s[HEADING] = heading;
  camera.target[0] = px; camera.target[1] = py; camera.target[2] = pz;
  camera.position[0] = px + dx * distance; camera.position[1] = py + dy * distance; camera.position[2] = pz + dz * distance;
}
