// Quadric error metrics of Garland and Heckbert (1997) with the attribute metric of Hoppe (1999), on Float64Array
// slices so that the simplifier keeps them in flat typed arrays.
//
// A geometric quadric stores E(x) = xᵀAx + 2b·x + c as the upper triangle of A, then b, then c.
//
// An attribute quadric belongs to one wedge (one set of attribute values at a position). For every triangle around
// the wedge and every attribute lane j it adds area · (g_j·x + d_j − s_j)², where g_j·x + d_j is the lane's linear
// interpolation over the triangle, constant along the triangle's normal. Summed, it reads
//   E(x, s) = xᵀAx + 2b·x + c + Σ_j (w s_j² − 2 s_j (e_j·x + f_j))
// with A, b, c in the geometric layout, then e_j and f_j for each lane, then w, the summed area. For a fixed position
// the best value of lane j is (e_j·x + f_j) / w, and substituting it leaves a geometric quadric in x alone, the
// reduced quadric, which is what the placement solve minimises.

/** Doubles per geometric quadric. */
export const GEO = 10;
/** Attribute lanes per wedge: normal x, y, z, then u, v. */
export const LANES = 5;
/** Doubles per attribute quadric. */
export const ATTR = GEO + 4 * LANES + 1;
const W = ATTR - 1;

/** Adds weight · (n·x + d)² for a unit normal n. */
export function addPlane(q: Float64Array, o: number, nx: number, ny: number, nz: number, d: number, weight: number): void {
  const wx = weight * nx, wy = weight * ny, wz = weight * nz;
  q[o] += wx * nx; q[o + 1] += wx * ny; q[o + 2] += wx * nz;
  q[o + 3] += wy * ny; q[o + 4] += wy * nz; q[o + 5] += wz * nz;
  q[o + 6] += wx * d; q[o + 7] += wy * d; q[o + 8] += wz * d;
  q[o + 9] += weight * d * d;
}

/** Adds the first `length` doubles of one quadric to another. */
export function addQuadric(to: Float64Array, o: number, from: Float64Array, p: number, length: number): void {
  for (let i = 0; i < length; i++) to[o + i] += from[p + i];
}

export function evaluate(q: Float64Array, o: number, x: number, y: number, z: number): number {
  return q[o] * x * x + q[o + 3] * y * y + q[o + 5] * z * z
    + 2 * (q[o + 1] * x * y + q[o + 2] * x * z + q[o + 4] * y * z + q[o + 6] * x + q[o + 7] * y + q[o + 8] * z) + q[o + 9];
}

/**
 * The attribute quadric of one triangle, written to `out` at `o` (ATTR doubles), for corner positions p (9 doubles)
 * and corner lanes s (3 · LANES doubles, corner-major), weighted by `area`. Returns false for a degenerate triangle.
 */
export function faceAttributes(p: ArrayLike<number>, s: ArrayLike<number>, area: number, out: Float64Array, o: number): boolean {
  out.fill(0, o, o + ATTR);
  const e1x = p[3] - p[0], e1y = p[4] - p[1], e1z = p[5] - p[2];
  const e2x = p[6] - p[0], e2y = p[7] - p[1], e2z = p[8] - p[2];
  const d11 = e1x * e1x + e1y * e1y + e1z * e1z, d12 = e1x * e2x + e1y * e2y + e1z * e2z, d22 = e2x * e2x + e2y * e2y + e2z * e2z;
  const det = d11 * d22 - d12 * d12;
  if (!(det > 1e-30 * d11 * d22)) return false;
  for (let j = 0; j < LANES; j++) {
    const s0 = s[j], ds1 = s[LANES + j] - s0, ds2 = s[2 * LANES + j] - s0;
    // The gradient lies in the triangle's plane: g = α e1 + β e2 with g·e1 = ds1 and g·e2 = ds2.
    const alpha = (d22 * ds1 - d12 * ds2) / det, beta = (d11 * ds2 - d12 * ds1) / det;
    const gx = alpha * e1x + beta * e2x, gy = alpha * e1y + beta * e2y, gz = alpha * e1z + beta * e2z;
    const d = s0 - (gx * p[0] + gy * p[1] + gz * p[2]);
    addPlane(out, o, gx, gy, gz, d, area);
    const lane = o + GEO + 4 * j;
    out[lane] = area * gx; out[lane + 1] = area * gy; out[lane + 2] = area * gz; out[lane + 3] = area * d;
  }
  out[o + W] = area;
  return true;
}

/** E(x, s) of an attribute quadric at a position and given lanes. */
export function evaluateAttributes(q: Float64Array, o: number, x: number, y: number, z: number, s: ArrayLike<number>, so: number): number {
  let e = evaluate(q, o, x, y, z);
  const w = q[o + W];
  for (let j = 0; j < LANES; j++) {
    const lane = o + GEO + 4 * j, value = s[so + j];
    e += w * value * value - 2 * value * (q[lane] * x + q[lane + 1] * y + q[lane + 2] * z + q[lane + 3]);
  }
  return e;
}

/** Lanes that minimise an attribute quadric at a position. */
export function bestLanes(q: Float64Array, o: number, x: number, y: number, z: number, out: Float64Array, so: number): void {
  const w = q[o + W];
  for (let j = 0; j < LANES; j++) {
    const lane = o + GEO + 4 * j;
    out[so + j] = w > 0 ? (q[lane] * x + q[lane + 1] * y + q[lane + 2] * z + q[lane + 3]) / w : 0;
  }
}

/** Adds the reduced form of an attribute quadric (its minimum over the lanes, as a function of x) to a geometric quadric. */
export function addReduced(to: Float64Array, o: number, q: Float64Array, p: number): void {
  addQuadric(to, o, q, p, GEO);
  const w = q[p + W];
  if (!(w > 0)) return;
  for (let j = 0; j < LANES; j++) {
    const lane = p + GEO + 4 * j, ex = q[lane], ey = q[lane + 1], ez = q[lane + 2], f = q[lane + 3];
    to[o] -= ex * ex / w; to[o + 1] -= ex * ey / w; to[o + 2] -= ex * ez / w;
    to[o + 3] -= ey * ey / w; to[o + 4] -= ey * ez / w; to[o + 5] -= ez * ez / w;
    to[o + 6] -= ex * f / w; to[o + 7] -= ey * f / w; to[o + 8] -= ez * f / w;
    to[o + 9] -= f * f / w;
  }
}

/**
 * Minimises a geometric quadric: solves A x = −b. Writes the point to out and returns true, or returns false when A is
 * too close to singular for the point to be trusted.
 */
export function minimise(q: Float64Array, o: number, out: Float64Array): boolean {
  const a = q[o], b = q[o + 1], c = q[o + 2], d = q[o + 3], e = q[o + 4], f = q[o + 5];
  const c00 = d * f - e * e, c01 = c * e - b * f, c02 = b * e - c * d;
  const det = a * c00 + b * c01 + c * c02, trace = a + d + f;
  if (!(trace > 0) || !(det > 1e-10 * trace * trace * trace)) return false;
  const c11 = a * f - c * c, c12 = b * c - a * e, c22 = a * d - b * b;
  const rx = -q[o + 6], ry = -q[o + 7], rz = -q[o + 8];
  out[0] = (c00 * rx + c01 * ry + c02 * rz) / det;
  out[1] = (c01 * rx + c11 * ry + c12 * rz) / det;
  out[2] = (c02 * rx + c12 * ry + c22 * rz) / det;
  return true;
}
