// 3-component vectors on Float32Array. fn(out, a, b?) → out; only create() allocates.

export type Vec3 = Float32Array;
export type Vec3Like = ArrayLike<number>;

export function create(x = 0, y = 0, z = 0): Vec3 {
  const out = new Float32Array(3);
  out[0] = x; out[1] = y; out[2] = z;
  return out;
}

export function set(out: Vec3, x: number, y: number, z: number): Vec3 {
  out[0] = x; out[1] = y; out[2] = z;
  return out;
}

export function copy(out: Vec3, a: Vec3Like): Vec3 {
  out[0] = a[0]; out[1] = a[1]; out[2] = a[2];
  return out;
}

export function add(out: Vec3, a: Vec3Like, b: Vec3Like): Vec3 {
  out[0] = a[0] + b[0]; out[1] = a[1] + b[1]; out[2] = a[2] + b[2];
  return out;
}

export function sub(out: Vec3, a: Vec3Like, b: Vec3Like): Vec3 {
  out[0] = a[0] - b[0]; out[1] = a[1] - b[1]; out[2] = a[2] - b[2];
  return out;
}

export function mul(out: Vec3, a: Vec3Like, b: Vec3Like): Vec3 {
  out[0] = a[0] * b[0]; out[1] = a[1] * b[1]; out[2] = a[2] * b[2];
  return out;
}

export function scale(out: Vec3, a: Vec3Like, s: number): Vec3 {
  out[0] = a[0] * s; out[1] = a[1] * s; out[2] = a[2] * s;
  return out;
}

/** out = a + b × s */
export function scaleAndAdd(out: Vec3, a: Vec3Like, b: Vec3Like, s: number): Vec3 {
  out[0] = a[0] + b[0] * s; out[1] = a[1] + b[1] * s; out[2] = a[2] + b[2] * s;
  return out;
}

export function negate(out: Vec3, a: Vec3Like): Vec3 {
  out[0] = -a[0]; out[1] = -a[1]; out[2] = -a[2];
  return out;
}

export function min(out: Vec3, a: Vec3Like, b: Vec3Like): Vec3 {
  out[0] = Math.min(a[0], b[0]); out[1] = Math.min(a[1], b[1]); out[2] = Math.min(a[2], b[2]);
  return out;
}

export function max(out: Vec3, a: Vec3Like, b: Vec3Like): Vec3 {
  out[0] = Math.max(a[0], b[0]); out[1] = Math.max(a[1], b[1]); out[2] = Math.max(a[2], b[2]);
  return out;
}

export function lerp(out: Vec3, a: Vec3Like, b: Vec3Like, t: number): Vec3 {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
}

export function dot(a: Vec3Like, b: Vec3Like): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(out: Vec3, a: Vec3Like, b: Vec3Like): Vec3 {
  const ax = a[0], ay = a[1], az = a[2], bx = b[0], by = b[1], bz = b[2];
  out[0] = ay * bz - az * by;
  out[1] = az * bx - ax * bz;
  out[2] = ax * by - ay * bx;
  return out;
}

export function length(a: Vec3Like): number {
  return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
}

export function lengthSq(a: Vec3Like): number {
  return a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
}

export function distance(a: Vec3Like, b: Vec3Like): number {
  const x = a[0] - b[0], y = a[1] - b[1], z = a[2] - b[2];
  return Math.sqrt(x * x + y * y + z * z);
}

/** Zero-length input yields zero rather than NaN. */
export function normalize(out: Vec3, a: Vec3Like): Vec3 {
  const l2 = a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
  const s = l2 > 0 ? 1 / Math.sqrt(l2) : 0;
  out[0] = a[0] * s; out[1] = a[1] * s; out[2] = a[2] * s;
  return out;
}

/** Point transform by a column-major mat4, with perspective divide when w ≠ 1. */
export function transformMat4(out: Vec3, a: Vec3Like, m: ArrayLike<number>): Vec3 {
  const x = a[0], y = a[1], z = a[2];
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const iw = w !== 0 ? 1 / w : 1;
  out[0] = (m[0] * x + m[4] * y + m[8] * z + m[12]) * iw;
  out[1] = (m[1] * x + m[5] * y + m[9] * z + m[13]) * iw;
  out[2] = (m[2] * x + m[6] * y + m[10] * z + m[14]) * iw;
  return out;
}

/** Direction transform by the upper 3×3 of a column-major mat4 (no translation). */
export function transformMat4Dir(out: Vec3, a: Vec3Like, m: ArrayLike<number>): Vec3 {
  const x = a[0], y = a[1], z = a[2];
  out[0] = m[0] * x + m[4] * y + m[8] * z;
  out[1] = m[1] * x + m[5] * y + m[9] * z;
  out[2] = m[2] * x + m[6] * y + m[10] * z;
  return out;
}

/** Rotate by a unit quaternion [x, y, z, w]. */
export function transformQuat(out: Vec3, a: Vec3Like, q: ArrayLike<number>): Vec3 {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const x = a[0], y = a[1], z = a[2];
  // t = 2 · cross(q.xyz, v); v' = v + w·t + cross(q.xyz, t)
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  out[0] = x + qw * tx + (qy * tz - qz * ty);
  out[1] = y + qw * ty + (qz * tx - qx * tz);
  out[2] = z + qw * tz + (qx * ty - qy * tx);
  return out;
}

export function equalsApprox(a: Vec3Like, b: Vec3Like, eps = 1e-6): boolean {
  return Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps && Math.abs(a[2] - b[2]) <= eps;
}
