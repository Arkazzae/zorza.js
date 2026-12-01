// Quaternions [x, y, z, w] on Float32Array. Callers keep them normalised
// unless a function name says otherwise.
//
// rotateX, rotateY and rotateZ match gl-matrix v3.4.4's (MIT License,
// Copyright (c) 2015-2025, Brandon Jones, Colin MacKenzie IV); fromEuler and
// fromMat4 have the formulas of three.js r187's Quaternion.setFromEuler and
// Quaternion.setFromRotationMatrix (MIT License, Copyright © 2010-2026 three.js
// authors). Full notices in THIRD_PARTY_NOTICES.md.

import { fail } from '../assert.ts';

export type Quat = Float32Array;
export type QuatLike = ArrayLike<number>;

export function create(): Quat {
  const out = new Float32Array(4);
  out[3] = 1;
  return out;
}

export function identity(out: Quat): Quat {
  out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1;
  return out;
}

export function set(out: Quat, x: number, y: number, z: number, w: number): Quat {
  out[0] = x; out[1] = y; out[2] = z; out[3] = w;
  return out;
}

export function copy(out: Quat, a: QuatLike): Quat {
  out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; out[3] = a[3];
  return out;
}

/** Axis must be unit length. */
export function fromAxisAngle(out: Quat, axis: ArrayLike<number>, rad: number): Quat {
  const h = rad * 0.5, s = Math.sin(h);
  out[0] = axis[0] * s; out[1] = axis[1] * s; out[2] = axis[2] * s; out[3] = Math.cos(h);
  return out;
}

/** out = a · b (apply b first, then a). */
export function mul(out: Quat, a: QuatLike, b: QuatLike): Quat {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

export function rotateX(out: Quat, a: QuatLike, rad: number): Quat {
  const h = rad * 0.5, bx = Math.sin(h), bw = Math.cos(h);
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  out[0] = ax * bw + aw * bx; out[1] = ay * bw + az * bx; out[2] = az * bw - ay * bx; out[3] = aw * bw - ax * bx;
  return out;
}

export function rotateY(out: Quat, a: QuatLike, rad: number): Quat {
  const h = rad * 0.5, by = Math.sin(h), bw = Math.cos(h);
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  out[0] = ax * bw - az * by; out[1] = ay * bw + aw * by; out[2] = az * bw + ax * by; out[3] = aw * bw - ay * by;
  return out;
}

export function rotateZ(out: Quat, a: QuatLike, rad: number): Quat {
  const h = rad * 0.5, bz = Math.sin(h), bw = Math.cos(h);
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  out[0] = ax * bw + ay * bz; out[1] = ay * bw - ax * bz; out[2] = az * bw + aw * bz; out[3] = aw * bw - az * bz;
  return out;
}

export function conjugate(out: Quat, a: QuatLike): Quat {
  out[0] = -a[0]; out[1] = -a[1]; out[2] = -a[2]; out[3] = a[3];
  return out;
}

export function length(a: QuatLike): number {
  return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2] + a[3] * a[3]);
}

export function normalize(out: Quat, a: QuatLike): Quat {
  const l2 = a[0] * a[0] + a[1] * a[1] + a[2] * a[2] + a[3] * a[3];
  if (l2 === 0) return identity(out);
  const s = 1 / Math.sqrt(l2);
  out[0] = a[0] * s; out[1] = a[1] * s; out[2] = a[2] * s; out[3] = a[3] * s;
  return out;
}

export function dot(a: QuatLike, b: QuatLike): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

/** Shortest-path spherical interpolation; falls back to nlerp when nearly parallel. */
export function slerp(out: Quat, a: QuatLike, b: QuatLike, t: number): Quat {
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  let c = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (c < 0) { c = -c; bx = -bx; by = -by; bz = -bz; bw = -bw; }
  const linear = 1 - c <= 1e-6;
  let s0 = 1 - t, s1 = t;
  if (!linear) {
    const omega = Math.acos(c), so = Math.sin(omega);
    s0 = Math.sin((1 - t) * omega) / so;
    s1 = Math.sin(t * omega) / so;
  }
  out[0] = s0 * a[0] + s1 * bx; out[1] = s0 * a[1] + s1 * by;
  out[2] = s0 * a[2] + s1 * bz; out[3] = s0 * a[3] + s1 * bw;
  return linear ? normalize(out, out) : out;
}

/** The order of three Euler angles, as three.js's Euler.order. */
export type EulerOrder = 'XYZ' | 'YXZ' | 'ZXY' | 'ZYX' | 'YZX' | 'XZY';

/**
 * Rotation from Euler angles in radians, as three.js's `quaternion.setFromEuler(new Euler(x, y, z, order))`:
 * with the default 'XYZ' the rotation matrix is Rx · Ry · Rz, so a point turns about z first, then y, then x.
 */
export function fromEuler(out: Quat, x: number, y: number, z: number, order: EulerOrder = 'XYZ'): Quat {
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  // Each order differs from 'XYZ' only in the signs of the second terms.
  let a = 1, b = -1, c = 1, d = -1;
  switch (order) {
    case 'XYZ': break;
    case 'YXZ': a = 1; b = -1; c = -1; d = 1; break;
    case 'ZXY': a = -1; b = 1; c = 1; d = -1; break;
    case 'ZYX': a = -1; b = 1; c = -1; d = 1; break;
    case 'YZX': a = 1; b = 1; c = -1; d = -1; break;
    case 'XZY': a = -1; b = -1; c = 1; d = 1; break;
    default: fail(`quat.fromEuler: order ${String(order)} is not one of XYZ, YXZ, ZXY, ZYX, YZX, XZY`);
  }
  out[0] = s1 * c2 * c3 + a * (c1 * s2 * s3);
  out[1] = c1 * s2 * c3 + b * (s1 * c2 * s3);
  out[2] = c1 * c2 * s3 + c * (s1 * s2 * c3);
  out[3] = c1 * c2 * c3 + d * (s1 * s2 * s3);
  return out;
}

/** Intrinsic Y (yaw), then X (pitch), then Z (roll). */
export function fromYawPitchRoll(out: Quat, yaw: number, pitch: number, roll: number): Quat {
  identity(out);
  rotateY(out, out, yaw);
  rotateX(out, out, pitch);
  return rotateZ(out, out, roll);
}

/** Rotation from the upper 3×3 of a column-major mat4 (assumed orthonormal). */
export function fromMat4(out: Quat, m: ArrayLike<number>): Quat {
  const m00 = m[0], m11 = m[5], m22 = m[10];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    out[3] = 0.25 / s;
    out[0] = (m[6] - m[9]) * s;
    out[1] = (m[8] - m[2]) * s;
    out[2] = (m[1] - m[4]) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    out[3] = (m[6] - m[9]) / s;
    out[0] = 0.25 * s;
    out[1] = (m[4] + m[1]) / s;
    out[2] = (m[8] + m[2]) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    out[3] = (m[8] - m[2]) / s;
    out[0] = (m[4] + m[1]) / s;
    out[1] = 0.25 * s;
    out[2] = (m[9] + m[6]) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    out[3] = (m[1] - m[4]) / s;
    out[0] = (m[8] + m[2]) / s;
    out[1] = (m[9] + m[6]) / s;
    out[2] = 0.25 * s;
  }
  return out;
}
