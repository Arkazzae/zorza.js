// Double-precision math for the physics module. It uses only + − × ÷ and
// Math.sqrt (plus the exactly specified Math.abs, min, max, floor and round),
// never Math.sin, cos, atan2, hypot, pow, exp or log: those are not required
// to round identically across JavaScript engines (ARCHITECTURE §12).
// The step uses atan2 and acos below. The
// set-up helpers that need angles (builders, the character controller, the
// mesh builder, debug lines) use sin and cos below, so what they hand the
// world is the same in every engine too.
//
// src/core/math works on Float32Array and its quat module uses trigonometry,
// so the step path keeps its own f64 helpers. Layout conventions:
// vectors are 3 consecutive numbers at an offset, quaternions [x, y, z, w],
// 3×3 matrices row-major (m[0..2] is row 0), symmetric 3×3 matrices stored as
// [xx, yy, zz, xy, xz, yz].

import { PI, HALF_PI } from '../core/math/deterministic-angle.ts';
export { PI, TWO_PI, HALF_PI, sin, cos, sinCosInto, wrapAngle } from '../core/math/deterministic-angle.ts';

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Row-major rotation matrix from quaternion q at qo, written to m at mo. */
export function quatToMat3(q: ArrayLike<number>, qo: number, m: Float64Array, mo: number): void {
  const x = q[qo], y = q[qo + 1], z = q[qo + 2], w = q[qo + 3];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, yy = y * y2, zz = z * z2;
  const xy = x * y2, xz = x * z2, yz = y * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  m[mo] = 1 - (yy + zz); m[mo + 1] = xy - wz; m[mo + 2] = xz + wy;
  m[mo + 3] = xy + wz; m[mo + 4] = 1 - (xx + zz); m[mo + 5] = yz - wx;
  m[mo + 6] = xz - wy; m[mo + 7] = yz + wx; m[mo + 8] = 1 - (xx + yy);
}

/** out = a · b (apply b first). Arrays and offsets may alias. */
export function quatMul(out: Float64Array, oo: number, a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number): void {
  const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3];
  const bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3];
  out[oo] = aw * bx + ax * bw + ay * bz - az * by;
  out[oo + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[oo + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[oo + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** out = conj(a) · b. */
export function quatMulConjA(out: Float64Array, oo: number, a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number): void {
  const ax = -a[ao], ay = -a[ao + 1], az = -a[ao + 2], aw = a[ao + 3];
  const bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3];
  out[oo] = aw * bx + ax * bw + ay * bz - az * by;
  out[oo + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[oo + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[oo + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

export function quatNormalize(q: Float64Array, o: number): void {
  const x = q[o], y = q[o + 1], z = q[o + 2], w = q[o + 3];
  const l2 = x * x + y * y + z * z + w * w;
  if (l2 > 0) {
    const s = 1 / Math.sqrt(l2);
    q[o] = x * s; q[o + 1] = y * s; q[o + 2] = z * s; q[o + 3] = w * s;
  } else {
    q[o] = 0; q[o + 1] = 0; q[o + 2] = 0; q[o + 3] = 1;
  }
}

/** Rotates (x, y, z) by quaternion q at qo into out[oo..oo+3). */
export function quatRotate(out: Float64Array, oo: number, q: ArrayLike<number>, qo: number, x: number, y: number, z: number): void {
  const qx = q[qo], qy = q[qo + 1], qz = q[qo + 2], qw = q[qo + 3];
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  out[oo] = x + qw * tx + (qy * tz - qz * ty);
  out[oo + 1] = y + qw * ty + (qz * tx - qx * tz);
  out[oo + 2] = z + qw * tz + (qx * ty - qy * tx);
}

/** Rotates by the inverse (conjugate) of q. */
export function quatRotateInv(out: Float64Array, oo: number, q: ArrayLike<number>, qo: number, x: number, y: number, z: number): void {
  const qx = -q[qo], qy = -q[qo + 1], qz = -q[qo + 2], qw = q[qo + 3];
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  out[oo] = x + qw * tx + (qy * tz - qz * ty);
  out[oo + 1] = y + qw * ty + (qz * tx - qx * tz);
  out[oo + 2] = z + qw * tz + (qx * ty - qy * tx);
}

/**
 * World-space symmetric tensor R · S · Rᵀ for a body-frame symmetric tensor S
 * (6 numbers at so) and rotation matrix m (row-major, 9 numbers at mo).
 */
export function rotateSym(out: Float64Array, oo: number, m: ArrayLike<number>, mo: number, s: ArrayLike<number>, so: number): void {
  const sxx = s[so], syy = s[so + 1], szz = s[so + 2], sxy = s[so + 3], sxz = s[so + 4], syz = s[so + 5];
  const r00 = m[mo], r01 = m[mo + 1], r02 = m[mo + 2];
  const r10 = m[mo + 3], r11 = m[mo + 4], r12 = m[mo + 5];
  const r20 = m[mo + 6], r21 = m[mo + 7], r22 = m[mo + 8];
  // A = R · S
  const a00 = r00 * sxx + r01 * sxy + r02 * sxz, a01 = r00 * sxy + r01 * syy + r02 * syz, a02 = r00 * sxz + r01 * syz + r02 * szz;
  const a10 = r10 * sxx + r11 * sxy + r12 * sxz, a11 = r10 * sxy + r11 * syy + r12 * syz, a12 = r10 * sxz + r11 * syz + r12 * szz;
  const a20 = r20 * sxx + r21 * sxy + r22 * sxz, a21 = r20 * sxy + r21 * syy + r22 * syz, a22 = r20 * sxz + r21 * syz + r22 * szz;
  // A · Rᵀ
  out[oo] = a00 * r00 + a01 * r01 + a02 * r02;
  out[oo + 1] = a10 * r10 + a11 * r11 + a12 * r12;
  out[oo + 2] = a20 * r20 + a21 * r21 + a22 * r22;
  out[oo + 3] = a00 * r10 + a01 * r11 + a02 * r12;
  out[oo + 4] = a00 * r20 + a01 * r21 + a02 * r22;
  out[oo + 5] = a10 * r20 + a11 * r21 + a12 * r22;
}

/**
 * Relative size below which a symmetric positive semi-definite block counts as
 * singular: its determinant against the product of its diagonal (a scale-free
 * ratio, 1 for a diagonal block and 0 for a singular one), or a pivot against
 * the block's trace. Joint blocks in real scenes measure above 1e-2; rounding
 * leaves a singular block near 1e-16. Only blocks of bodies with a locked axis
 * are tested against it, and only where geometry decides their rank (a body
 * that cannot translate, held at an arm): a block without locks is positive
 * definite, and a thin body legitimately gives one far below this.
 */
export const SINGULAR = 1e-10;

/**
 * Inverse of a symmetric 3×3 (6 numbers). Singular input gives zeros, and so
 * does a determinant so small (subnormal) that its reciprocal overflows.
 */
export function invertSym(out: Float64Array, oo: number, s: ArrayLike<number>, so: number): void {
  const a = s[so], d = s[so + 1], f = s[so + 2], b = s[so + 3], c = s[so + 4], e = s[so + 5];
  // [[a b c] [b d e] [c e f]]
  const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d;
  const det = a * A + b * B + c * C;
  const inv = 1 / det;
  if (!(Math.abs(inv) < Infinity)) {
    out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0; out[oo + 3] = 0; out[oo + 4] = 0; out[oo + 5] = 0;
    return;
  }
  out[oo] = A * inv;
  out[oo + 1] = (a * f - c * c) * inv;
  out[oo + 2] = (a * d - b * b) * inv;
  out[oo + 3] = B * inv;
  out[oo + 4] = C * inv;
  out[oo + 5] = (b * c - a * e) * inv;
}

/**
 * Solves the symmetric 3×3 system S·x = b in place by Cramer's rule: b is
 * read from out[oo..oo+3) and x written over it (the right-hand side goes
 * through the array because V8 boxes doubles passed to a call it does not
 * inline). For the joint blocks of bodies with no locked axis, which are
 * positive definite by construction however thin or heavy the bodies are:
 * the arithmetic is the one joints always used, so their states stay
 * bit-identical, and an ill-conditioned block gets the answer Cramer's rule
 * gives rather than being judged singular. Only a determinant whose
 * reciprocal is zero, infinite or NaN (exactly singular, or out of the
 * floating-point range), where the plain rule returned zeros, Infinity or
 * NaN, goes on to solveSymSingular, which solves it at unit scale. Blocks of
 * locked bodies go to solveSymLocked.
 */
export function solveSym(out: Float64Array, oo: number, s: ArrayLike<number>, so: number): void {
  const bx = out[oo], by = out[oo + 1], bz = out[oo + 2];
  const a = s[so], d = s[so + 1], f = s[so + 2], b = s[so + 3], c = s[so + 4], e = s[so + 5];
  const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d;
  const det = 1 / (a * A + b * B + c * C);
  // False for ±0 (an overflowed determinant), ±Infinity (a zero or subnormal one) and NaN.
  if (det !== 0 && det - det === 0) {
    const E = a * f - c * c, F = b * c - a * e, G = a * d - b * b;
    out[oo] = (A * bx + B * by + C * bz) * det;
    out[oo + 1] = (B * bx + E * by + F * bz) * det;
    out[oo + 2] = (C * bx + F * by + G * bz) * det;
    return;
  }
  solveSymSingular(out, oo, s, so);
}

/**
 * Solves S·x = b in place (as solveSym) for the block of a joint one of whose
 * bodies locks an axis. A lock zeroes a body's rows of inverse mass and
 * inertia, so where both bodies lock an axis (or one is static and the other
 * locks it) the block has an exactly zero row and column, with an exactly zero
 * diagonal: x is zero there and the rest is solved as the smaller system it
 * is. `definite` 1 says that system is positive definite by construction (an
 * angular block: an axis neither body locks is one at least one of them turns
 * about), and it is solved directly. `definite` 0 (a point block) says it may
 * still be singular: a body that cannot translate, held at an anchor off its
 * centre, gives a block of rank 2 with no zero row, null along its arm. That
 * block gets the minimum-norm least-squares solution: rows the bodies can
 * satisfy are satisfied, directions they cannot move in get zero.
 * A coupled hinge may prove that its three point rows are independent
 * from the available motion of the bodies (`fullRankPoint`).
 */
export function solveSymLocked(out: Float64Array, oo: number, s: ArrayLike<number>, so: number, definite: number, fullRankPoint = false): void {
  const zx = s[so] === 0, zy = s[so + 1] === 0, zz = s[so + 2] === 0;
  if (!zx && !zy && !zz) {
    if (definite) { solveSym(out, oo, s, so); return; }
    const bx = out[oo], by = out[oo + 1], bz = out[oo + 2];
    const a = s[so], d = s[so + 1], f = s[so + 2], b = s[so + 3], c = s[so + 4], e = s[so + 5];
    const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d;
    let det = a * A + b * B + c * C;
    // Keep the relative rank test for ambiguous blocks. With independent
    // rows a small determinant can come from real mass disparity. Accept
    // that direction if it clears the roundoff scale of a 3×3 determinant.
    const trace = a + d + f, scale = trace * trace * trace;
    if (det > SINGULAR * (a * d * f) || (fullRankPoint && det > Number.EPSILON * scale)) {
      const refine = fullRankPoint && det < Math.sqrt(Number.EPSILON) * scale;
      det = 1 / det;
      if (det < Infinity) {
        const E = a * f - c * c, F = b * c - a * e, G = a * d - b * b;
        out[oo] = (A * bx + B * by + C * bz) * det;
        out[oo + 1] = (B * bx + E * by + F * bz) * det;
        out[oo + 2] = (C * bx + F * by + G * bz) * det;
        // Below √ε the cofactor solve can lose half its digits. Subtracting
        // its response from the angular block then gives a spurious pivot.
        // Reuse the cofactors for one residual correction, x += K⁻¹(b − Kx).
        if (refine) {
          const x = out[oo], y = out[oo + 1], z = out[oo + 2];
          const rx = bx - (a * x + b * y + c * z);
          const ry = by - (b * x + d * y + e * z);
          const rz = bz - (c * x + e * y + f * z);
          out[oo] += (A * rx + B * ry + C * rz) * det;
          out[oo + 1] += (B * rx + E * ry + F * rz) * det;
          out[oo + 2] += (C * rx + F * ry + G * rz) * det;
        }
        return;
      }
    }
    solveSymSingular(out, oo, s, so);
    return;
  }
  if ((zx ? 1 : 0) + (zy ? 1 : 0) + (zz ? 1 : 0) > 1) {
    // At most one axis left: a 1×1 block.
    const at = !zx ? 0 : !zy ? 1 : 2, k = s[so + at], v = out[oo + at] / k;
    out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0;
    if (k > 0 && v - v === 0) out[oo + at] = v;
    return;
  }
  // One zero row leaves the 2×2 block [p q; q r] on the other two axes (i, j).
  let i = 0, j = 1, p = s[so], q = s[so + 3], r = s[so + 1];
  if (zx) { i = 1; j = 2; p = s[so + 1]; q = s[so + 5]; r = s[so + 2]; }
  else if (zy) { i = 0; j = 2; p = s[so]; q = s[so + 4]; r = s[so + 2]; }
  const bi = out[oo + i], bj = out[oo + j];
  out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0;
  // Scaled to unit trace, so that the rank test is relative to the block's size.
  const t = p + r;
  if (!(t > 0 && t < Infinity)) return;
  const u = 1 / t;
  const P = p * u, Q = q * u, R = r * u;
  const det = P * R - Q * Q;
  let xi = 0, xj = 0;
  if (definite ? det > 0 : det > SINGULAR * (P * R)) {
    const m = u / det;
    xi = (R * bi - Q * bj) * m; xj = (P * bj - Q * bi) * m;
  } else {
    // Rank 1: the block over its trace is u·uᵀ with |u| = 1, its own pseudo-inverse.
    xi = (P * bi + Q * bj) * u; xj = (Q * bi + R * bj) * u;
  }
  if (xi - xi === 0 && xj - xj === 0) { out[oo + i] = xi; out[oo + j] = xj; }
}

/**
 * The solve of a block that is singular or whose determinant left the
 * floating-point range: a point block of locked bodies with no zero row that
 * the determinant test judged singular, or a block of bodies without locks
 * whose determinant has no usable reciprocal. Works on S scaled to unit trace,
 * so that the rank tests are relative to the block's own size: a heavy pair
 * has a legitimately tiny block. Regular after scaling, it is solved; else it
 * gets the minimum-norm least-squares solution. The result is finite.
 */
function solveSymSingular(out: Float64Array, oo: number, s: ArrayLike<number>, so: number): void {
  const bx = out[oo], by = out[oo + 1], bz = out[oo + 2];
  out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0;
  const tr = s[so] + s[so + 1] + s[so + 2];
  const k = 1 / tr;
  // A zero block (no row can move either body) or one beyond range gets no impulse.
  if (!(tr > 0 && k > 0 && k < Infinity)) return;
  const a = s[so] * k, d = s[so + 1] * k, f = s[so + 2] * k, b = s[so + 3] * k, c = s[so + 4] * k, e = s[so + 5] * k;
  const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d;
  const E = a * f - c * c, F = b * c - a * e, G = a * d - b * b;
  const det = a * A + b * B + c * C;
  let x = 0, y = 0, z = 0;
  if (det > SINGULAR * (a * d * f)) {
    // Regular after all: only the scale was out of range.
    const q = k / det;
    x = (A * bx + B * by + C * bz) * q;
    y = (B * bx + E * by + F * bz) * q;
    z = (C * bx + F * by + G * bz) * q;
  } else if (A + E + G > SINGULAR) {
    // The principal 2×2 minors A, E, G sum to λ1λ2 + λ1λ3 + λ2λ3, here about
    // λ1λ2: rank 2. The adjugate is (A + E + G)·n·nᵀ for the unit null vector
    // n; its column with the largest diagonal gives n. Remove n from the
    // right-hand side, solve the 2×2 principal block with the largest
    // determinant (the third row then holds too), and remove n from the
    // result: that is the pseudo-inverse.
    const pick = A >= E && A >= G ? 0 : E >= G ? 1 : 2;
    let n0 = C, n1 = F, n2 = G;
    if (pick === 0) { n0 = A; n1 = B; n2 = C; } else if (pick === 1) { n0 = B; n1 = E; n2 = F; }
    const l = Math.sqrt(n0 * n0 + n1 * n1 + n2 * n2);
    n0 = n0 / l; n1 = n1 / l; n2 = n2 / l;
    let nb = n0 * bx + n1 * by + n2 * bz;
    const rx = bx - n0 * nb, ry = by - n1 * nb, rz = bz - n2 * nb;
    let x0 = 0, x1 = 0, x2 = 0;
    if (pick === 0) { x1 = (f * ry - e * rz) / A; x2 = (d * rz - e * ry) / A; }
    else if (pick === 1) { x0 = (f * rx - c * rz) / E; x2 = (a * rz - c * rx) / E; }
    else { x0 = (d * rx - b * ry) / G; x1 = (a * ry - b * rx) / G; }
    nb = n0 * x0 + n1 * x1 + n2 * x2;
    x = (x0 - n0 * nb) * k;
    y = (x1 - n1 * nb) * k;
    z = (x2 - n2 * nb) * k;
  } else {
    // Rank 1: S scaled to unit trace is u·uᵀ with |u| = 1, its own pseudo-inverse.
    x = (a * bx + b * by + c * bz) * k;
    y = (b * bx + d * by + e * bz) * k;
    z = (c * bx + e * by + f * bz) * k;
  }
  // An answer beyond the floating-point range (a block near 1e-300) is dropped, not returned as Infinity.
  if (x - x === 0 && y - y === 0 && z - z === 0) { out[oo] = x; out[oo + 1] = y; out[oo + 2] = z; }
}

/**
 * Deterministic tangent basis for unit normal n[no..]: writes t1 at out[o], t2 at out[o+3].
 * The usual plane-space construction (largest-component branch), so the basis only changes when n does.
 */
export function tangentBasis(out: Float64Array, o: number, n: ArrayLike<number>, no: number): void {
  const nx = n[no], ny = n[no + 1], nz = n[no + 2];
  let tx: number, ty: number, tz: number;
  if (nx >= 0.57735 || nx <= -0.57735) {
    const inv = 1 / Math.sqrt(nx * nx + ny * ny);
    tx = ny * inv; ty = -nx * inv; tz = 0;
  } else {
    const inv = 1 / Math.sqrt(ny * ny + nz * nz);
    tx = 0; ty = nz * inv; tz = -ny * inv;
  }
  out[o] = tx; out[o + 1] = ty; out[o + 2] = tz;
  out[o + 3] = ny * tz - nz * ty;
  out[o + 4] = nz * tx - nx * tz;
  out[o + 5] = nx * ty - ny * tx;
}

/**
 * atan(z) for |z| ≤ 1 from arithmetic only. One half-angle reduction
 * (atan z = 2·atan(z / (1 + √(1 + z²)))) brings |z| below 0.415, then a
 * second one below 0.21, where 12 odd Taylor terms reach double precision.
 */
function atanUnit(out: Float64Array, o: number): void {
  const z = out[o];
  const z1 = z / (1 + Math.sqrt(1 + z * z));
  const z2 = z1 / (1 + Math.sqrt(1 + z1 * z1));
  const t = z2 * z2;
  // Horner form of z − z³/3 + z⁵/5 − … up to z²³/23.
  let p = -1 / 23;
  p = p * t + 1 / 21;
  p = p * t - 1 / 19;
  p = p * t + 1 / 17;
  p = p * t - 1 / 15;
  p = p * t + 1 / 13;
  p = p * t - 1 / 11;
  p = p * t + 1 / 9;
  p = p * t - 1 / 7;
  p = p * t + 1 / 5;
  p = p * t - 1 / 3;
  p = p * t + 1;
  out[o] = 4 * z2 * p;
}

const atanScratch = new Float64Array(2);

/** Deterministic atan2 (radians, (−π, π]). */
export function atan2(y: number, x: number): number {
  atanScratch[0] = y; atanScratch[1] = x;
  atan2Into(atanScratch, 0);
  return atanScratch[0];
}

/** Replaces y at out[o] with atan2(y, x), where x is at out[o+1]. */
export function atan2Into(out: Float64Array, o: number): void {
  const y = out[o], x = out[o + 1];
  if (x === 0 && y === 0) { out[o] = 0; return; }
  const ax = x < 0 ? -x : x, ay = y < 0 ? -y : y;
  const swap = ax < ay;
  out[o] = swap ? ax / ay : ay / ax;
  atanUnit(out, o);
  let a = swap ? HALF_PI - out[o] : out[o];
  if (x < 0) a = PI - a;
  out[o] = y < 0 ? -a : a;
}

/** Deterministic acos, input clamped to [−1, 1]. */
export function acos(c: number): number {
  if (c >= 1) return 0;
  if (c <= -1) return PI;
  return atan2(Math.sqrt(1 - c * c), c);
}
