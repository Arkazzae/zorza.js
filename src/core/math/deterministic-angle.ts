// Deterministic double-precision angle helpers shared by both physics worlds.
export const PI = 3.141592653589793;
export const TWO_PI = 6.283185307179586;
export const HALF_PI = 1.5707963267948966;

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

/** Replace x in red[1] by its quadrant and remainder (x ≈ n·π/2 + r) without boxing the argument. */
const red = new Float64Array(2);
function reduce(): void {
  const x = red[1];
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
  red[1] = x; reduce();
  const q = red[0], r = red[1];
  return q === 0 ? sinKernel(r) : q === 1 ? cosKernel(r) : q === 2 ? -sinKernel(r) : -cosKernel(r);
}

/** Deterministic cosine (radians), as sin(). */
export function cos(x: number): number {
  red[1] = x; reduce();
  const q = red[0], r = red[1];
  return q === 0 ? cosKernel(r) : q === 1 ? -sinKernel(r) : q === 2 ? -cosKernel(r) : sinKernel(r);
}

/** Replaces an angle with its sine and cosine, sharing the range reduction. */
export function sinCosInto(out: Float64Array, o: number): void {
  const x = out[o];
  if (x === 0) { out[o + 1] = 1; return; }
  red[1] = x; reduce();
  const q = red[0], r = red[1];
  // sinKernel and cosKernel written out, term for term: a fraction a function returns is boxed when V8 does not
  // inline it, and the 2D bodies turn here every step.
  const z = r * r;
  const s = r + r * z * (-1 / 6 + z * (1 / 120 + z * (-1 / 5040 + z * (1 / 362880 + z * (-1 / 39916800 + z * (1 / 6227020800 + z * (-1 / 1307674368000 + z * (1 / 355687428096000))))))));
  const p = 1 / 24 + z * (-1 / 720 + z * (1 / 40320 + z * (-1 / 3628800 + z * (1 / 479001600 + z * (-1 / 87178291200 + z * (1 / 20922789888000 + z * (-1 / 6402373705728000)))))));
  const c = 1 - (0.5 * z - z * z * p);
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
