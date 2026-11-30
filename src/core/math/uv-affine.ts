// 2×3 affine maps of UV coordinates: [a, b, c, d, tx, ty], u' = a·u + b·v + tx, v' = c·u + d·v + ty.
// fn(out, a, b?) → out; only create() allocates. Plain number arrays (doubles): these are computed
// when packing and loading, never per frame, and go into JSON and into Float32 buffers from there.

export type UvAffine = number[];
export type UvAffineLike = ArrayLike<number>;
type Out = ArrayLike<number> & { [i: number]: number };

/** A new identity map. */
export function create(): UvAffine {
  return [1, 0, 0, 1, 0, 0];
}

export function set<T extends Out>(out: T, a: number, b: number, c: number, d: number, tx: number, ty: number): T {
  out[0] = a; out[1] = b; out[2] = c; out[3] = d; out[4] = tx; out[5] = ty;
  return out;
}

/** a ∘ b: b is applied first. `out` may be `a` or `b`. */
export function compose<T extends Out>(out: T, a: UvAffineLike, b: UvAffineLike): T {
  return set(
    out,
    a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
    a[0] * b[4] + a[1] * b[5] + a[4], a[2] * b[4] + a[3] * b[5] + a[5],
  );
}

/** The inverse map, or null (out untouched) when the map collapses UVs onto a line or a point. */
export function invert<T extends Out>(out: T, m: UvAffineLike): T | null {
  const det = determinant(m);
  if (det === 0 || !Number.isFinite(det)) return null;
  const a = m[3] / det, b = -m[1] / det, c = -m[2] / det, d = m[0] / det;
  return set(out, a, b, c, d, -(a * m[4] + b * m[5]), -(c * m[4] + d * m[5]));
}

/** Determinant of the linear part; also accepts a bare [a, b, c, d]. */
export function determinant(m: UvAffineLike): number {
  return m[0] * m[3] - m[1] * m[2];
}

export function isIdentity(m: UvAffineLike, eps = 0): boolean {
  return Math.abs(m[0] - 1) <= eps && Math.abs(m[1]) <= eps && Math.abs(m[2]) <= eps && Math.abs(m[3] - 1) <= eps
    && Math.abs(m[4]) <= eps && Math.abs(m[5]) <= eps;
}

/** Writes the image of (u, v) to out[o], out[o + 1]. */
export function apply(out: Out, o: number, m: UvAffineLike, u: number, v: number): void {
  out[o] = m[0] * u + m[1] * v + m[4];
  out[o + 1] = m[2] * u + m[3] * v + m[5];
}

/**
 * The tangent frame of a surface whose UVs went through the linear part of `m` (a bare [a, b, c, d]
 * works too). With T the unit tangent (along growing u) and B the unit bitangent of §2 (along
 * falling v, as green-up normal maps have it) before, the tangent after is out[0]·T + out[1]·B and
 * the handedness is multiplied by out[2] (±1). Exact where the UV mapping is conformal (T ⟂ B, equal
 * stretch), which is all a tangent and a sign per vertex can describe.
 */
export function tangentFrame<T extends Out>(out: T, m: UvAffineLike): T {
  const sign = determinant(m) < 0 ? -1 : 1;
  // ∂p/∂u' is the first column of the inverse linear part, (d, −c) / det, on (∂p/∂u, ∂p/∂v) = (T, −B).
  const x = sign * m[3], y = sign * m[2];
  const l = Math.hypot(x, y);
  out[0] = l > 0 ? x / l : 1;
  out[1] = l > 0 ? y / l : 0;
  out[2] = l > 0 ? sign : 1;
  return out;
}
