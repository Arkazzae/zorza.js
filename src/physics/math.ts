// Double-precision math for the physics module. It uses only + − × ÷ and
// Math.sqrt (plus the exactly specified Math.abs, min, max, floor and round),
// never Math.sin, cos, atan2, hypot, pow, exp or log: those are not required
// to round identically across JavaScript engines (ARCHITECTURE §12), and they
// do not: Node 26 and Chrome 158 return different last bits for about 3 % of
// the sines and cosines compared. The step uses atan2 and acos below; the
// set-up helpers that need angles (builders, the character controller, the
// mesh builder, debug lines) use sin and cos below, so what they hand the
// world is the same in every engine too.
//
// src/core/math works on Float32Array and its quat module uses trigonometry,
// so the step path keeps its own f64 helpers. Layout conventions:
// vectors are 3 consecutive numbers at an offset, quaternions [x, y, z, w],
// 3×3 matrices row-major (m[0..2] is row 0), symmetric 3×3 matrices stored as
// [xx, yy, zz, xy, xz, yz].

export const PI = 3.141592653589793;
export const TWO_PI = 6.283185307179586;
export const HALF_PI = 1.5707963267948966;

/** Squared length of (x, y, z). */
export function lenSq(x: number, y: number, z: number): number {
  return x * x + y * y + z * z;
}

export function len(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** out[o..o+3) = normalized (x, y, z); zero input gives (0, 0, 0). Returns the length. */
export function normalizeInto(out: Float64Array, o: number, x: number, y: number, z: number): number {
  const l2 = x * x + y * y + z * z;
  if (l2 > 0) {
    const l = Math.sqrt(l2), s = 1 / l;
    out[o] = x * s; out[o + 1] = y * s; out[o + 2] = z * s;
    return l;
  }
  out[o] = 0; out[o + 1] = 0; out[o + 2] = 0;
  return 0;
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

/** Inverse of a symmetric 3×3 (6 numbers). Singular input gives zeros. */
export function invertSym(out: Float64Array, oo: number, s: ArrayLike<number>, so: number): void {
  const a = s[so], d = s[so + 1], f = s[so + 2], b = s[so + 3], c = s[so + 4], e = s[so + 5];
  // [[a b c] [b d e] [c e f]]
  const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d;
  const det = a * A + b * B + c * C;
  if (det === 0) {
    out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0; out[oo + 3] = 0; out[oo + 4] = 0; out[oo + 5] = 0;
    return;
  }
  const inv = 1 / det;
  out[oo] = A * inv;
  out[oo + 1] = (a * f - c * c) * inv;
  out[oo + 2] = (a * d - b * b) * inv;
  out[oo + 3] = B * inv;
  out[oo + 4] = C * inv;
  out[oo + 5] = (b * c - a * e) * inv;
}

/**
 * Solves the symmetric 3×3 system S·x = (bx, by, bz) into out. Falls back to
 * zero when singular; callers use it for block constraints that are never
 * singular unless both bodies are static.
 */
export function solveSym(out: Float64Array, oo: number, s: ArrayLike<number>, so: number, bx: number, by: number, bz: number): void {
  const a = s[so], d = s[so + 1], f = s[so + 2], b = s[so + 3], c = s[so + 4], e = s[so + 5];
  const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d;
  let det = a * A + b * B + c * C;
  if (det === 0) { out[oo] = 0; out[oo + 1] = 0; out[oo + 2] = 0; return; }
  det = 1 / det;
  const E = a * f - c * c, F = b * c - a * e, G = a * d - b * b;
  out[oo] = (A * bx + B * by + C * bz) * det;
  out[oo + 1] = (B * bx + E * by + F * bz) * det;
  out[oo + 2] = (C * bx + F * by + G * bz) * det;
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

// π/2 in three parts for the argument reduction of sin and cos (Cody and
// Waite): the first two have 33 significant bits, so n·part is exact for
// |n| < 2^20, i.e. |x| below about 1.6 million radians.
const PIO2_1 = 1.57079632673412561417e+00;
const PIO2_2 = 6.07710050630396597660e-11;
const PIO2_2T = 2.02226624879595063154e-21;
const INV_PIO2 = 6.36619772367581382433e-01;

/**
 * sin(r) for |r| ≤ π/4: the Taylor series to r¹⁷ in Horner form (the first
 * term left out reaches 10⁻¹⁹ at π/4, far below one ulp).
 */
function sinKernel(r: number): number {
  const z = r * r;
  return r + r * z * (-1 / 6 + z * (1 / 120 + z * (-1 / 5040 + z * (1 / 362880 + z * (-1 / 39916800 + z * (1 / 6227020800 + z * (-1 / 1307674368000 + z * (1 / 355687428096000))))))));
}

/** cos(r) for |r| ≤ π/4: the Taylor series to r¹⁸, with 1 − z/2 rounded once at the end. */
function cosKernel(r: number): number {
  const z = r * r;
  const p = 1 / 24 + z * (-1 / 720 + z * (1 / 40320 + z * (-1 / 3628800 + z * (1 / 479001600 + z * (-1 / 87178291200 + z * (1 / 20922789888000 + z * (-1 / 6402373705728000)))))));
  return 1 - (0.5 * z - z * z * p);
}

/** Quadrant n of x (x ≈ n·π/2 + r) and the remainder r, in red[0], red[1]. */
const red = new Float64Array(2);
function reduce(x: number): void {
  // Rounded away from zero at halves on both sides, so sin(−x) is exactly −sin(x).
  const t = x * INV_PIO2;
  const n = t < 0 ? -Math.round(-t) : Math.round(t);
  red[0] = n - 4 * Math.floor(n / 4);
  red[1] = ((x - n * PIO2_1) - n * PIO2_2) - n * PIO2_2T;
}

/**
 * Deterministic sine (radians): arithmetic only, so every JavaScript engine
 * returns the same bits. Within 2 ulp of Math.sin up to 20 000 rad and 1 ulp
 * within ±2π (test/physics/math.test.ts); usable to about 1.6·10⁶ rad.
 */
export function sin(x: number): number {
  if (x === 0) return x;
  reduce(x);
  const q = red[0], r = red[1];
  return q === 0 ? sinKernel(r) : q === 1 ? cosKernel(r) : q === 2 ? -sinKernel(r) : -cosKernel(r);
}

/** Deterministic cosine (radians), as sin(). */
export function cos(x: number): number {
  reduce(x);
  const q = red[0], r = red[1];
  return q === 0 ? cosKernel(r) : q === 1 ? -sinKernel(r) : q === 2 ? -cosKernel(r) : sinKernel(r);
}

/** Replaces an angle with its sine and cosine, sharing the range reduction. */
export function sinCosInto(out: Float64Array, o: number): void {
  const x = out[o];
  if (x === 0) { out[o + 1] = 1; return; }
  reduce(x);
  const q = red[0], r = red[1];
  const s = sinKernel(r), c = cosKernel(r);
  out[o] = q === 0 ? s : q === 1 ? c : q === 2 ? -s : -c;
  out[o + 1] = q === 0 ? c : q === 1 ? -s : q === 2 ? -c : s;
}

/**
 * Wraps an angle to (−π, π] with arithmetic only. Joint angles come from
 * atan2 and stay in range; this guards accumulated motor targets.
 */
export function wrapAngle(a: number): number {
  if (a > PI || a <= -PI) {
    const k = Math.floor((a + PI) / TWO_PI);
    a -= k * TWO_PI;
    if (a <= -PI) a += TWO_PI;
  }
  return a;
}
