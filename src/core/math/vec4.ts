// 4-component vectors on Float32Array. fn(out, a, b?) → out; only create() allocates.

export type Vec4 = Float32Array;
export type Vec4Like = ArrayLike<number>;

export function create(x = 0, y = 0, z = 0, w = 0): Vec4 {
  const out = new Float32Array(4);
  out[0] = x; out[1] = y; out[2] = z; out[3] = w;
  return out;
}

export function set(out: Vec4, x: number, y: number, z: number, w: number): Vec4 {
  out[0] = x; out[1] = y; out[2] = z; out[3] = w;
  return out;
}

export function copy(out: Vec4, a: Vec4Like): Vec4 {
  out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; out[3] = a[3];
  return out;
}

export function scale(out: Vec4, a: Vec4Like, s: number): Vec4 {
  out[0] = a[0] * s; out[1] = a[1] * s; out[2] = a[2] * s; out[3] = a[3] * s;
  return out;
}

export function dot(a: Vec4Like, b: Vec4Like): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

export function lerp(out: Vec4, a: Vec4Like, b: Vec4Like, t: number): Vec4 {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  out[3] = a[3] + (b[3] - a[3]) * t;
  return out;
}

/** Column-major mat4 × column vector. */
export function transformMat4(out: Vec4, a: Vec4Like, m: ArrayLike<number>): Vec4 {
  const x = a[0], y = a[1], z = a[2], w = a[3];
  out[0] = m[0] * x + m[4] * y + m[8] * z + m[12] * w;
  out[1] = m[1] * x + m[5] * y + m[9] * z + m[13] * w;
  out[2] = m[2] * x + m[6] * y + m[10] * z + m[14] * w;
  out[3] = m[3] * x + m[7] * y + m[11] * z + m[15] * w;
  return out;
}
