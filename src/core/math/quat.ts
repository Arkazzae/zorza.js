// Quaternions [x, y, z, w] on Float32Array. Callers keep them normalised
// unless a function name says otherwise.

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

// Multiplication by a unit quaternion whose vector part lies on one axis.
// Cyclic indices give the two components of the cross product.
function appendRotation<T extends Float32Array | Float64Array>(out: T, a: QuatLike, axis: number, rad: number): T {
  const next = (axis + 1) % 3, last = (axis + 2) % 3;
  const along = a[axis], u = a[next], v = a[last], scalar = a[3];
  const sin = Math.sin(rad / 2), cos = Math.cos(rad / 2);
  out[3] = scalar * cos - along * sin;
  out[axis] = along * cos + scalar * sin;
  out[next] = u * cos + v * sin;
  out[last] = v * cos - u * sin;
  return out;
}

export function rotateX(out: Quat, a: QuatLike, rad: number): Quat {
  return appendRotation(out, a, 0, rad);
}

export function rotateY(out: Quat, a: QuatLike, rad: number): Quat {
  return appendRotation(out, a, 1, rad);
}

export function rotateZ(out: Quat, a: QuatLike, rad: number): Quat {
  return appendRotation(out, a, 2, rad);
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

const eulerProduct = new Float64Array(4);

/**
 * Rotation from Euler angles in radians, as three.js's `quaternion.setFromEuler(new Euler(x, y, z, order))`:
 * with the default 'XYZ' the rotation matrix is Rx · Ry · Rz, so a point turns about z first, then y, then x.
 */
export function fromEuler<T extends Float32Array | Float64Array>(out: T, x: number, y: number, z: number, order: EulerOrder = 'XYZ'): T {
  if (order !== 'XYZ' && order !== 'XZY' && order !== 'YXZ' && order !== 'YZX' && order !== 'ZXY' && order !== 'ZYX') {
    fail(`quat.fromEuler: order ${String(order)} is not one of XYZ, YXZ, ZXY, ZYX, YZX, XZY`);
  }
  eulerProduct.fill(0);
  eulerProduct[3] = 1;
  for (let i = 0; i < 3; i++) {
    const axis = order.charCodeAt(i) - 88;
    appendRotation(eulerProduct, eulerProduct, axis, axis === 0 ? x : axis === 1 ? y : z);
  }
  out.set(eulerProduct);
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
  // The symmetric outer product q qᵀ is determined by the rotation.
  // Recover one column from its largest diagonal to avoid division by
  // a near-zero component, including at a half turn.
  const trace = m[0] + m[5] + m[10];
  // Keep the sign convention used by scene transforms across releases.
  const positive = trace > 0 ? 3 : m[0] > m[5] && m[0] > m[10] ? 0 : m[5] > m[10] ? 1 : 2;
  let largest = 3, square4 = 1 + trace;
  for (let i = 0; i < 3; i++) {
    const candidate = 1 + 2 * m[5 * i] - trace;
    if (candidate > square4) { largest = i; square4 = candidate; }
  }
  const component = Math.sqrt(square4) / 2;
  const divisor = 4 * component;
  for (let i = 0; i < 4; i++) {
    if (i === largest) { out[i] = component; continue; }
    if (largest < 3 && i < 3) out[i] = (m[4 * i + largest] + m[4 * largest + i]) / divisor;
    else {
      const axis = Math.min(i, largest), j = (axis + 1) % 3, k = (axis + 2) % 3;
      out[i] = (m[4 * j + k] - m[4 * k + j]) / divisor;
    }
  }
  if (out[positive] < 0) for (let i = 0; i < 4; i++) out[i] = -out[i];
  return out;
}
