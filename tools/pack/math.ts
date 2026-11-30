// Small double-precision matrix helpers private to the packer. Column-major
// 4×4 matrices (glTF and ARCHITECTURE.md §2), quaternions [x, y, z, w].
// Load-time tooling: allocation is fine here.

export type Mat4 = Float64Array;

export function mat4Identity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function mat4FromArray(a: readonly number[]): Mat4 {
  return Float64Array.from(a);
}

/** out = a · b */
export function mat4Mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

export function mat4FromTRS(t: readonly number[], q: readonly number[], s: readonly number[]): Mat4 {
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const m = new Float64Array(16);
  m[0] = (1 - (yy + zz)) * s[0];
  m[1] = (xy + wz) * s[0];
  m[2] = (xz - wy) * s[0];
  m[4] = (xy - wz) * s[1];
  m[5] = (1 - (xx + zz)) * s[1];
  m[6] = (yz + wx) * s[1];
  m[8] = (xz + wy) * s[2];
  m[9] = (yz - wx) * s[2];
  m[10] = (1 - (xx + yy)) * s[2];
  m[12] = t[0];
  m[13] = t[1];
  m[14] = t[2];
  m[15] = 1;
  return m;
}

/**
 * The unit quaternion along `q`, or null when `q` has no length. glTF asks for
 * unit quaternions but files carry them rounded (float32, normalised integers).
 * Node rotations and instance rotations both go through here, so the same TRS
 * gives the same matrix whichever way a file states it.
 */
export function quatNormalized(q: readonly number[]): number[] | null {
  const l = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(l > 0)) return null;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

/** Determinant of the upper-left 3×3 block. */
export function mat4Det3(m: Mat4): number {
  return (
    m[0] * (m[5] * m[10] - m[9] * m[6]) -
    m[4] * (m[1] * m[10] - m[9] * m[2]) +
    m[8] * (m[1] * m[6] - m[5] * m[2])
  );
}

/** Inverse of an affine matrix (last row 0 0 0 1), or null when its 3×3 block is singular. */
export function mat4InvertAffine(m: Mat4): Mat4 | null {
  // Rows of the 3×3 block: (a b c), (d e f), (g h i).
  const a = m[0], b = m[4], c = m[8];
  const d = m[1], e = m[5], f = m[9];
  const g = m[2], h = m[6], i = m[10];
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!(Math.abs(det) > 1e-30)) return null;
  const id = 1 / det;
  const r00 = A * id, r01 = (c * h - b * i) * id, r02 = (b * f - c * e) * id;
  const r10 = B * id, r11 = (a * i - c * g) * id, r12 = (c * d - a * f) * id;
  const r20 = C * id, r21 = (b * g - a * h) * id, r22 = (a * e - b * d) * id;
  const tx = m[12], ty = m[13], tz = m[14];
  const out = new Float64Array(16);
  out[0] = r00; out[4] = r01; out[8] = r02; out[12] = -(r00 * tx + r01 * ty + r02 * tz);
  out[1] = r10; out[5] = r11; out[9] = r12; out[13] = -(r10 * tx + r11 * ty + r12 * tz);
  out[2] = r20; out[6] = r21; out[10] = r22; out[14] = -(r20 * tx + r21 * ty + r22 * tz);
  out[15] = 1;
  return out;
}

/** Inverse-transpose of the upper-left 3×3 block, as a column-major 3×3 array, or null if singular. */
export function normalMatrix(m: Mat4): Float64Array | null {
  const a00 = m[0], a01 = m[1], a02 = m[2];
  const a10 = m[4], a11 = m[5], a12 = m[6];
  const a20 = m[8], a21 = m[9], a22 = m[10];
  const b01 = a22 * a11 - a12 * a21;
  const b11 = -a22 * a10 + a12 * a20;
  const b21 = a21 * a10 - a11 * a20;
  const det = a00 * b01 + a01 * b11 + a02 * b21;
  if (!(Math.abs(det) > 1e-30)) return null;
  const id = 1 / det;
  // inverse (column-major), then transpose
  const inv = [
    b01 * id, (-a22 * a01 + a02 * a21) * id, (a12 * a01 - a02 * a11) * id,
    b11 * id, (a22 * a00 - a02 * a20) * id, (-a12 * a00 + a02 * a10) * id,
    b21 * id, (-a21 * a00 + a01 * a20) * id, (a11 * a00 - a01 * a10) * id,
  ];
  return Float64Array.from([inv[0], inv[3], inv[6], inv[1], inv[4], inv[7], inv[2], inv[5], inv[8]]);
}

export function mat4Equal(a: Mat4, b: Mat4, eps: number): boolean {
  for (let i = 0; i < 16; i++) if (Math.abs(a[i] - b[i]) > eps) return false;
  return true;
}

export function isIdentity(m: Mat4): boolean {
  return mat4Equal(m, mat4Identity(), 0);
}

/**
 * Decomposes an affine matrix into translation, rotation and scale. A negative
 * determinant is folded into a negative X scale.
 */
export function mat4Decompose(m: Mat4): { t: number[]; r: number[]; s: number[] } {
  let sx = Math.hypot(m[0], m[1], m[2]);
  const sy = Math.hypot(m[4], m[5], m[6]);
  const sz = Math.hypot(m[8], m[9], m[10]);
  if (mat4Det3(m) < 0) sx = -sx;
  const r00 = sx ? m[0] / sx : 1, r01 = sx ? m[1] / sx : 0, r02 = sx ? m[2] / sx : 0;
  const r10 = sy ? m[4] / sy : 0, r11 = sy ? m[5] / sy : 1, r12 = sy ? m[6] / sy : 0;
  const r20 = sz ? m[8] / sz : 0, r21 = sz ? m[9] / sz : 0, r22 = sz ? m[10] / sz : 1;
  // Shoemake: rotation matrix (columns r0*, r1*, r2*) to quaternion.
  const trace = r00 + r11 + r22;
  let x: number, y: number, z: number, w: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    w = 0.25 * s;
    x = (r12 - r21) / s;
    y = (r20 - r02) / s;
    z = (r01 - r10) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1 + r00 - r11 - r22) * 2;
    w = (r12 - r21) / s;
    x = 0.25 * s;
    y = (r10 + r01) / s;
    z = (r20 + r02) / s;
  } else if (r11 > r22) {
    const s = Math.sqrt(1 + r11 - r00 - r22) * 2;
    w = (r20 - r02) / s;
    x = (r10 + r01) / s;
    y = 0.25 * s;
    z = (r21 + r12) / s;
  } else {
    const s = Math.sqrt(1 + r22 - r00 - r11) * 2;
    w = (r01 - r10) / s;
    x = (r20 + r02) / s;
    y = (r21 + r12) / s;
    z = 0.25 * s;
  }
  const ql = Math.hypot(x, y, z, w) || 1;
  return { t: [m[12], m[13], m[14]], r: [x / ql, y / ql, z / ql, w / ql], s: [sx, sy, sz] };
}

export function transformPoint(m: Mat4, x: number, y: number, z: number, out: number[]): void {
  out[0] = m[0] * x + m[4] * y + m[8] * z + m[12];
  out[1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

export function transformVector(m: Mat4, x: number, y: number, z: number, out: number[]): void {
  out[0] = m[0] * x + m[4] * y + m[8] * z;
  out[1] = m[1] * x + m[5] * y + m[9] * z;
  out[2] = m[2] * x + m[6] * y + m[10] * z;
}

/** 3×3 column-major multiply. */
export function transform3(n: Float64Array, x: number, y: number, z: number, out: number[]): void {
  out[0] = n[0] * x + n[3] * y + n[6] * z;
  out[1] = n[1] * x + n[4] * y + n[7] * z;
  out[2] = n[2] * x + n[5] * y + n[8] * z;
}

export function normalize3(v: number[]): number {
  const l = Math.hypot(v[0], v[1], v[2]);
  if (l > 0) {
    v[0] /= l;
    v[1] /= l;
    v[2] /= l;
  }
  return l;
}

/** A unit vector perpendicular to the unit vector (x, y, z), chosen deterministically. */
export function anyPerpendicular(x: number, y: number, z: number, out: number[]): void {
  // Cross with the coordinate axis least aligned with n.
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (ax <= ay && ax <= az) {
    out[0] = 0; out[1] = z; out[2] = -y; // n × (1,0,0) = (0, z, −y)
  } else if (ay <= az) {
    out[0] = -z; out[1] = 0; out[2] = x; // n × (0,1,0) = (−z, 0, x)
  } else {
    out[0] = y; out[1] = -x; out[2] = 0; // n × (0,0,1) = (y, −x, 0)
  }
  normalize3(out);
}
