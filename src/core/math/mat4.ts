// Column-major 4×4 matrices on Float32Array(16), column vectors:
// element (row r, column c) is m[c * 4 + r]; mul(out, a, b) computes a · b.
//
// invert matches gl-matrix v3.4.4's mat4.invert, MIT License, Copyright (c)
// 2015-2025, Brandon Jones, Colin MacKenzie IV; full notice in
// THIRD_PARTY_NOTICES.md.

export type Mat4 = Float32Array;
export type Mat4Like = ArrayLike<number>;

export function create(): Mat4 {
  const out = new Float32Array(16);
  out[0] = 1; out[5] = 1; out[10] = 1; out[15] = 1;
  return out;
}

export function identity(out: Mat4): Mat4 {
  out.fill(0);
  out[0] = 1; out[5] = 1; out[10] = 1; out[15] = 1;
  return out;
}

export function copy(out: Mat4, a: Mat4Like): Mat4 {
  for (let i = 0; i < 16; i++) out[i] = a[i];
  return out;
}

export function mul(out: Mat4, a: Mat4Like, b: Mat4Like): Mat4 {
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
  const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
  const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
    out[c * 4] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[c * 4 + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[c * 4 + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[c * 4 + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
  return out;
}

export function transpose(out: Mat4, a: Mat4Like): Mat4 {
  if (out === a) {
    let t;
    t = a[1]; out[1] = a[4]; out[4] = t;
    t = a[2]; out[2] = a[8]; out[8] = t;
    t = a[3]; out[3] = a[12]; out[12] = t;
    t = a[6]; out[6] = a[9]; out[9] = t;
    t = a[7]; out[7] = a[13]; out[13] = t;
    t = a[11]; out[11] = a[14]; out[14] = t;
    return out;
  }
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) out[c * 4 + r] = a[r * 4 + c];
  return out;
}

/** Returns false (and leaves out untouched) when a is singular. */
export function invert(out: Mat4, a: Mat4Like): boolean {
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
  const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
  const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  // det − det is NaN for ±Infinity and NaN; avoids a Number.isFinite call in the frame path.
  if (det === 0 || det - det !== 0) return false;
  const d = 1 / det;
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * d;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * d;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * d;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * d;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * d;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * d;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * d;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * d;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * d;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * d;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * d;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * d;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * d;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * d;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * d;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * d;
  return true;
}

/** Translation · rotation (unit quaternion [x, y, z, w]) · uniform scale. */
export function fromTRS(out: Mat4, t: ArrayLike<number>, q: ArrayLike<number>, s: number): Mat4 {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  out[0] = (1 - (yy + zz)) * s; out[1] = (xy + wz) * s; out[2] = (xz - wy) * s; out[3] = 0;
  out[4] = (xy - wz) * s; out[5] = (1 - (xx + zz)) * s; out[6] = (yz + wx) * s; out[7] = 0;
  out[8] = (xz + wy) * s; out[9] = (yz - wx) * s; out[10] = (1 - (xx + yy)) * s; out[11] = 0;
  out[12] = t[0]; out[13] = t[1]; out[14] = t[2]; out[15] = 1;
  return out;
}

export function fromTranslation(out: Mat4, t: ArrayLike<number>): Mat4 {
  identity(out);
  out[12] = t[0]; out[13] = t[1]; out[14] = t[2];
  return out;
}

/**
 * World-to-view matrix for a camera at `eye` looking at `target`.
 * View space is right-handed with the camera looking down −Z.
 */
export function lookAt(out: Mat4, eye: ArrayLike<number>, target: ArrayLike<number>, up: ArrayLike<number>): Mat4 {
  let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  // Math.sqrt, not Math.hypot: hypot is variadic and allocates in V8.
  let l = Math.sqrt(zx * zx + zy * zy + zz * zz);
  if (l === 0) { zz = 1; l = 1; }
  zx /= l; zy /= l; zz /= l;
  let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx;
  l = Math.sqrt(xx * xx + xy * xy + xz * xz);
  if (l === 0) {
    // up is parallel to the view direction: pick any perpendicular axis.
    if (Math.abs(zz) < 0.9) { xx = -zy; xy = zx; xz = 0; } else { xx = 0; xy = zz; xz = -zy; }
    l = Math.sqrt(xx * xx + xy * xy + xz * xz);
  }
  xx /= l; xy /= l; xz /= l;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

/**
 * The renderer's only perspective projection: reverse-Z with an infinite far
 * plane, WebGPU clip space. View-space z = −near maps to NDC depth 1, and
 * depth tends to 0 as distance tends to infinity.
 */
export function perspectiveReverseZ(out: Mat4, fovY: number, aspect: number, near: number): Mat4 {
  const f = 1 / Math.tan(fovY * 0.5);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[11] = -1;
  out[14] = near;
  return out;
}

/**
 * Frustum planes (a, b, c, d) with inward normals, normalised, from a
 * view-projection matrix in WebGPU clip space (0 ≤ z ≤ w). Writes 6 planes
 * to out[0..24): left, right, bottom, top, near, far. With an infinite
 * reverse-Z projection the far plane is degenerate and always passes.
 */
export function frustumPlanes(out: Float32Array, m: Mat4Like): Float32Array {
  for (let p = 0; p < 6; p++) {
    const axis = p >> 1; // 0: x, 1: y, 2: z
    let a: number, b: number, c: number, d: number;
    if (axis < 2) {
      const s = (p & 1) === 0 ? 1 : -1; // w + x ≥ 0, w − x ≥ 0, …
      a = m[3] + s * m[axis]; b = m[7] + s * m[4 + axis]; c = m[11] + s * m[8 + axis]; d = m[15] + s * m[12 + axis];
    } else if (p === 4) {
      // reverse-Z near plane: z ≤ w
      a = m[3] - m[2]; b = m[7] - m[6]; c = m[11] - m[10]; d = m[15] - m[14];
    } else {
      // reverse-Z far plane: z ≥ 0
      a = m[2]; b = m[6]; c = m[10]; d = m[14];
    }
    const l = Math.sqrt(a * a + b * b + c * c);
    const il = l > 0 ? 1 / l : 0;
    out[p * 4] = a * il; out[p * 4 + 1] = b * il; out[p * 4 + 2] = c * il;
    out[p * 4 + 3] = l > 0 ? d * il : (d >= 0 ? 1 : -1);
  }
  return out;
}
