// Affine 3×4 matrices as three rows of vec4 (the GPU instance and joint
// layout): [m00 m01 m02 tx | m10 m11 m12 ty | m20 m21 m22 tz].
// Row-major on purpose: a WGSL shader computes dot(row_i, vec4(p, 1)).

export type Mat34 = Float32Array;

export function create(): Mat34 {
  const out = new Float32Array(12);
  out[0] = 1; out[5] = 1; out[10] = 1;
  return out;
}

export function identity(out: Mat34): Mat34 {
  out.fill(0);
  out[0] = 1; out[5] = 1; out[10] = 1;
  return out;
}

/** Rows of a column-major mat4 (the bottom row is dropped). */
export function fromMat4(out: Mat34, m: ArrayLike<number>): Mat34 {
  out[0] = m[0]; out[1] = m[4]; out[2] = m[8]; out[3] = m[12];
  out[4] = m[1]; out[5] = m[5]; out[6] = m[9]; out[7] = m[13];
  out[8] = m[2]; out[9] = m[6]; out[10] = m[10]; out[11] = m[14];
  return out;
}

/** Column-major mat4 from a 3×4 (bottom row 0 0 0 1). */
export function toMat4(out: Float32Array, a: ArrayLike<number>): Float32Array {
  out[0] = a[0]; out[4] = a[1]; out[8] = a[2]; out[12] = a[3];
  out[1] = a[4]; out[5] = a[5]; out[9] = a[6]; out[13] = a[7];
  out[2] = a[8]; out[6] = a[9]; out[10] = a[10]; out[14] = a[11];
  out[3] = 0; out[7] = 0; out[11] = 0; out[15] = 1;
  return out;
}

/**
 * Writes translation · rotation · uniform scale as three rows at out[o..o+12).
 * Scalar arguments so hot loops can feed it from flat typed arrays.
 */
export function writeTRS(
  out: Float32Array, o: number,
  px: number, py: number, pz: number,
  qx: number, qy: number, qz: number, qw: number,
  s: number,
): void {
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  out[o] = (1 - (yy + zz)) * s; out[o + 1] = (xy - wz) * s; out[o + 2] = (xz + wy) * s; out[o + 3] = px;
  out[o + 4] = (xy + wz) * s; out[o + 5] = (1 - (xx + zz)) * s; out[o + 6] = (yz - wx) * s; out[o + 7] = py;
  out[o + 8] = (xz - wy) * s; out[o + 9] = (yz + wx) * s; out[o + 10] = (1 - (xx + yy)) * s; out[o + 11] = pz;
}

/**
 * Writes translation · rotation · per-axis scale (sx, sy, sz; negative for a mirrored axis) as three rows at
 * out[o..o+12): writeTRS with each column scaled by its own factor.
 */
export function writeTRS3(
  out: Float32Array, o: number,
  px: number, py: number, pz: number,
  qx: number, qy: number, qz: number, qw: number,
  sx: number, sy: number, sz: number,
): void {
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  out[o] = (1 - (yy + zz)) * sx; out[o + 1] = (xy - wz) * sy; out[o + 2] = (xz + wy) * sz; out[o + 3] = px;
  out[o + 4] = (xy + wz) * sx; out[o + 5] = (1 - (xx + zz)) * sy; out[o + 6] = (yz - wx) * sz; out[o + 7] = py;
  out[o + 8] = (xz - wy) * sx; out[o + 9] = (yz + wx) * sy; out[o + 10] = (1 - (xx + yy)) * sz; out[o + 11] = pz;
}

/**
 * writeTRS reading its inputs from flat arrays: position xyz at pos[pi],
 * quaternion at rot[ri], scale at scl[si]. Hot loops use this form because
 * passing many doubles to a call that V8 does not inline boxes each one.
 */
export function writeTRSFrom(
  out: Float32Array, o: number,
  pos: Float32Array, pi: number, rot: Float32Array, ri: number, scl: Float32Array, si: number,
): void {
  const qx = rot[ri], qy = rot[ri + 1], qz = rot[ri + 2], qw = rot[ri + 3], s = scl[si];
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  out[o] = (1 - (yy + zz)) * s; out[o + 1] = (xy - wz) * s; out[o + 2] = (xz + wy) * s; out[o + 3] = pos[pi];
  out[o + 4] = (xy + wz) * s; out[o + 5] = (1 - (xx + zz)) * s; out[o + 6] = (yz - wx) * s; out[o + 7] = pos[pi + 1];
  out[o + 8] = (xz - wy) * s; out[o + 9] = (yz + wx) * s; out[o + 10] = (1 - (xx + yy)) * s; out[o + 11] = pos[pi + 2];
}

/** out = a · b, both affine. out may alias a or b. */
export function mul(out: Mat34, a: ArrayLike<number>, b: ArrayLike<number>): Mat34 {
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
  const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
  const b00 = b[0], b01 = b[1], b02 = b[2], b03 = b[3];
  const b10 = b[4], b11 = b[5], b12 = b[6], b13 = b[7];
  const b20 = b[8], b21 = b[9], b22 = b[10], b23 = b[11];
  out[0] = a00 * b00 + a01 * b10 + a02 * b20;
  out[1] = a00 * b01 + a01 * b11 + a02 * b21;
  out[2] = a00 * b02 + a01 * b12 + a02 * b22;
  out[3] = a00 * b03 + a01 * b13 + a02 * b23 + a03;
  out[4] = a10 * b00 + a11 * b10 + a12 * b20;
  out[5] = a10 * b01 + a11 * b11 + a12 * b21;
  out[6] = a10 * b02 + a11 * b12 + a12 * b22;
  out[7] = a10 * b03 + a11 * b13 + a12 * b23 + a13;
  out[8] = a20 * b00 + a21 * b10 + a22 * b20;
  out[9] = a20 * b01 + a21 * b11 + a22 * b21;
  out[10] = a20 * b02 + a21 * b12 + a22 * b22;
  out[11] = a20 * b03 + a21 * b13 + a22 * b23 + a23;
  return out;
}

/** Copies 12 floats of a into out at offset o. */
export function write(out: Float32Array, o: number, a: ArrayLike<number>): void {
  for (let i = 0; i < 12; i++) out[o + i] = a[i];
}

export function transformPoint(out: Float32Array, m: ArrayLike<number>, p: ArrayLike<number>): Float32Array {
  const x = p[0], y = p[1], z = p[2];
  out[0] = m[0] * x + m[1] * y + m[2] * z + m[3];
  out[1] = m[4] * x + m[5] * y + m[6] * z + m[7];
  out[2] = m[8] * x + m[9] * y + m[10] * z + m[11];
  return out;
}

export function transformDir(out: Float32Array, m: ArrayLike<number>, d: ArrayLike<number>): Float32Array {
  const x = d[0], y = d[1], z = d[2];
  out[0] = m[0] * x + m[1] * y + m[2] * z;
  out[1] = m[4] * x + m[5] * y + m[6] * z;
  out[2] = m[8] * x + m[9] * y + m[10] * z;
  return out;
}

/** Length of the first column: the uniform scale of the transform. */
export function uniformScale(m: ArrayLike<number>): number {
  return Math.sqrt(m[0] * m[0] + m[4] * m[4] + m[8] * m[8]);
}
