// From XR poses and projections to engine cameras, pointing rays and hand gestures. Pure: no DOM, no GPU.
//
// Cameras. An XR view gives a rigid transform and an off-axis projection with clip depth −1 to 1. The engine's camera is
// a position, a target and an up vector with a lens that may rewrite its projection (Camera.lens), which is reverse-Z
// with an infinite far plane: the first two rows are the XR matrix's own, the third is replaced.

import type { Camera } from '../../src/index.ts';

/** Where the player's space lies in the world: a place on the floor and a turn about y. Moving it is locomotion. */
export interface Rig {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

/** rig × (point or direction of the reference space), into out[0..2]. */
export function toWorld(out: Float32Array | number[], rig: Rig, x: number, y: number, z: number, point: boolean): void {
  const c = Math.cos(rig.yaw), s = Math.sin(rig.yaw);
  out[0] = c * x + s * z + (point ? rig.x : 0);
  out[1] = y + (point ? rig.y : 0);
  out[2] = c * z - s * x + (point ? rig.z : 0);
}

const v = new Float32Array(3);

/** Places a camera at a pose matrix (column-major, looking along its −z), moved by the rig. */
export function poseCamera(camera: Camera, m: ArrayLike<number>, rig: Rig): void {
  toWorld(camera.position, rig, m[12], m[13], m[14], true);
  toWorld(v, rig, -m[8], -m[9], -m[10], false);
  for (let k = 0; k < 3; k++) camera.target[k] = camera.position[k] + v[k];
  toWorld(camera.up, rig, m[4], m[5], m[6], false);
}

/** `proj` as the engine keeps it, from an XR projection matrix and the camera's near distance. */
export function reverseZ(proj: Float32Array, xr: ArrayLike<number>, near: number): void {
  proj.fill(0);
  proj[0] = xr[0]; proj[4] = xr[4];
  proj[1] = xr[1]; proj[5] = xr[5];
  proj[8] = xr[8]; proj[9] = xr[9];
  proj[11] = -1;
  proj[14] = near;
}

/**
 * The vertical field of view and aspect of a symmetric frustum that holds both views' frustums, for the one camera the
 * shadow cascades are fitted to. Into out [fovY, aspect].
 */
export function coveringFrustum(out: number[], projections: readonly ArrayLike<number>[]): void {
  let x = 0, y = 0;
  for (const p of projections) {
    // tan of the edges: (±1 + p8) / p0 and (±1 + p9) / p5.
    x = Math.max(x, (1 + Math.abs(p[8])) / p[0]);
    y = Math.max(y, (1 + Math.abs(p[9])) / p[5]);
  }
  out[0] = 2 * Math.atan(y);
  out[1] = x / y;
}

/** The ray [origin, direction] of a target-ray pose matrix, moved by the rig. */
export function poseRay(out: Float32Array, m: ArrayLike<number>, rig: Rig): void {
  toWorld(v, rig, m[12], m[13], m[14], true);
  out[0] = v[0]; out[1] = v[1]; out[2] = v[2];
  toWorld(v, rig, -m[8], -m[9], -m[10], false);
  out[3] = v[0]; out[4] = v[1]; out[5] = v[2];
}

/** Where the ray meets the floor y = height, into out [x, z]; false when it does not go down to it. */
export function floorHit(out: number[], ray: ArrayLike<number>, height: number): boolean {
  if (!(ray[4] < -1e-4)) return false;
  const t = (height - ray[1]) / ray[4];
  if (!(t > 0)) return false;
  out[0] = ray[0] + ray[3] * t;
  out[1] = ray[2] + ray[5] * t;
  return true;
}

/** Pinch with hysteresis from the distance between the thumb tip and the index tip, in metres. */
export function pinched(was: boolean, thumb: ArrayLike<number>, index: ArrayLike<number>): boolean {
  const d = Math.hypot(thumb[12] - index[12], thumb[13] - index[13], thumb[14] - index[14]);
  return d < (was ? 0.035 : 0.018);
}

/** The rotation of a rigid pose matrix, turned by the rig's yaw, as a quaternion into out [x, y, z, w]. */
export function poseQuaternion(out: Float32Array | number[], m: ArrayLike<number>, rig: Rig): void {
  const m00 = m[0], m10 = m[1], m20 = m[2], m01 = m[4], m11 = m[5], m21 = m[6], m02 = m[8], m12 = m[9], m22 = m[10];
  let x: number, y: number, z: number, w: number;
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s; x = (m21 - m12) * s; y = (m02 - m20) * s; z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s;
  }
  // The rig's turn about y, applied on the left.
  const s = Math.sin(rig.yaw / 2), c = Math.cos(rig.yaw / 2);
  out[0] = c * x + s * z; out[1] = c * y + s * w; out[2] = c * z - s * x; out[3] = c * w - s * y;
}
