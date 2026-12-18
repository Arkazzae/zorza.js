// Contact manifold construction shared by every convex pair:
//
//  1. a contact normal from a pair routine (GJK/EPA, SAT, or analytic);
//  2. "face snapping": when a flat face of either shape realises the same
//     separation (within a tolerance), its exact normal replaces the GJK/EPA
//     one, so a disc resting on a disc gets the cap normal and not EPA noise;
//  3. supporting features of both shapes along the normal (polygon, segment
//     or point), clipped against each other to up to 32 candidate points;
//  4. reduction to at most 4 points that keep the largest contact area.
//
// Point feature ids are built from face and vertex numbers so the same
// physical contact keeps its id from step to step and inherits its impulse.

import { bestFaceNormal, center, support, supportingFace, MAX_FACE, type Convex } from './convex.ts';
import { epa, gjk, GjkResult } from './gjk.ts';

export const MAX_RAW_POINTS = 64;

/**
 * Per-call parameters of the pair routines: [speculative distance, face
 * tolerance, feature id base]. Passed through this array rather than as
 * arguments, because doubles passed to calls V8 does not inline are boxed
 * and these routines run once per contact per step.
 */
export const NP = new Float64Array(3);
export const NP_SPEC = 0, NP_FACE_TOL = 1, NP_ID_BASE = 2;

/** Raw contact points of one manifold before they are merged into a contact. */
export class ManifoldBuilder {
  count = 0;
  /** Unit normal from A to B. */
  readonly n = new Float64Array(3);
  /** Contact positions (midway between the surfaces), world space. */
  readonly pts = new Float64Array(3 * MAX_RAW_POINTS);
  /** Signed separation along n (negative = penetration). */
  readonly sep = new Float64Array(MAX_RAW_POINTS);
  readonly ids = new Float64Array(MAX_RAW_POINTS);

  reset(): void { this.count = 0; }

  /**
   * Index of a new point, or −1 when full; the caller writes pts/sep/ids.
   * (No add(x, y, z, …) on purpose: double arguments of calls V8 does not
   * inline are boxed, and points are added in the hot narrow phase.)
   */
  next(): number {
    const k = this.count;
    if (k >= MAX_RAW_POINTS) return -1;
    this.count = k + 1;
    return k;
  }

  /** Whether a point separates by `limit` or less (the least separation ≤ limit); a boolean, which V8 never boxes. */
  within(limit: number): boolean {
    for (let i = 0; i < this.count; i++) if (this.sep[i] <= limit) return true;
    return false;
  }
}

// ---- scratch ----------------------------------------------------------------
const faceA = new Float64Array(3 * MAX_FACE);
const faceB = new Float64Array(3 * MAX_FACE);
const idsA = new Float64Array(MAX_FACE);
const idsB = new Float64Array(MAX_FACE);
const faceIdA = new Int32Array(1);
const faceIdB = new Int32Array(1);
const clipIn = new Float64Array(3 * 2 * MAX_RAW_POINTS);
const clipOut = new Float64Array(3 * 2 * MAX_RAW_POINTS);
const keyIn = new Float64Array(2 * MAX_RAW_POINTS);
const keyOut = new Float64Array(2 * MAX_RAW_POINTS);
const nrm = new Float64Array(3);
const cA = new Float64Array(3);
const cB = new Float64Array(3);
const tb = new Float64Array(6);
const gjkResult = new GjkResult();

/** Unit normal of a planar polygon (Newell), written to nrm. */
function polygonNormal(v: Float64Array, k: number): void {
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < k; i++) {
    const j = i + 1 === k ? 0 : i + 1;
    const ax = v[3 * i], ay = v[3 * i + 1], az = v[3 * i + 2];
    const bx = v[3 * j], by = v[3 * j + 1], bz = v[3 * j + 2];
    x += (ay - by) * (az + bz);
    y += (az - bz) * (ax + bx);
    z += (ax - bx) * (ay + by);
  }
  const l = Math.sqrt(x * x + y * y + z * z);
  if (l > 0) { nrm[0] = x / l; nrm[1] = y / l; nrm[2] = z / l; } else { nrm[0] = 0; nrm[1] = 0; nrm[2] = 0; }
}

/** Signed distance of each polygon vertex to the current side plane (clipToReference). */
const clipDist = new Float64Array(2 * MAX_RAW_POINTS);
/** Result of the last clipToReference: points and keys (one of the two buffer pairs). */
let clipRes = clipIn, keyRes = keyIn;

/**
 * Clips the incident polygon/segment/point `inc` (k points with keys) against
 * the side planes of the reference polygon `ref` (r points, outward normal
 * nRef). Result in clipRes / keyRes; returns the count. The two buffer pairs
 * alternate between edges (no copying), and each vertex's distance to a side
 * plane is computed once.
 */
function clipToReference(ref: Float64Array, r: number, nr: Float64Array,
  inc: Float64Array, incIds: Float64Array, k: number): number {
  const nx = nr[0], ny = nr[1], nz = nr[2];
  let count = k;
  let src = clipIn, srcK = keyIn, dst = clipOut, dstK = keyOut;
  for (let i = 0; i < 3 * k; i++) src[i] = inc[i];
  for (let i = 0; i < k; i++) srcK[i] = incIds[i];
  const isSegment = k === 2;
  const dist = clipDist;
  for (let e = 0; e < r && count > 0; e++) {
    const e2 = e + 1 === r ? 0 : e + 1;
    const ax = ref[3 * e], ay = ref[3 * e + 1], az = ref[3 * e + 2];
    const ex = ref[3 * e2] - ax, ey = ref[3 * e2 + 1] - ay, ez = ref[3 * e2 + 2] - az;
    // Outward side plane: m = edge × nRef.
    const mx = ey * nz - ez * ny, my = ez * nx - ex * nz, mz = ex * ny - ey * nx;
    const off = mx * ax + my * ay + mz * az;
    let out = 0;
    if (count === 1) {
      const d = mx * src[0] + my * src[1] + mz * src[2] - off;
      if (d <= 0) { dst[0] = src[0]; dst[1] = src[1]; dst[2] = src[2]; dstK[0] = srcK[0]; out = 1; }
    } else if (isSegment && count === 2) {
      const d0 = mx * src[0] + my * src[1] + mz * src[2] - off;
      const d1 = mx * src[3] + my * src[4] + mz * src[5] - off;
      if (d0 <= 0 && d1 <= 0) {
        for (let c = 0; c < 6; c++) dst[c] = src[c];
        dstK[0] = srcK[0]; dstK[1] = srcK[1]; out = 2;
      } else if (d0 <= 0 || d1 <= 0) {
        const t = d0 / (d0 - d1);
        const px = src[0] + (src[3] - src[0]) * t, py = src[1] + (src[4] - src[1]) * t, pz = src[2] + (src[5] - src[2]) * t;
        if (d0 <= 0) {
          dst[0] = src[0]; dst[1] = src[1]; dst[2] = src[2]; dstK[0] = srcK[0];
          dst[3] = px; dst[4] = py; dst[5] = pz; dstK[1] = 1000 + 64 * e + 1;
        } else {
          dst[0] = px; dst[1] = py; dst[2] = pz; dstK[0] = 1000 + 64 * e;
          dst[3] = src[3]; dst[4] = src[4]; dst[5] = src[5]; dstK[1] = srcK[1];
        }
        out = 2;
      }
    } else {
      // Sutherland–Hodgman on a closed polygon.
      for (let i = 0; i < count; i++) dist[i] = mx * src[3 * i] + my * src[3 * i + 1] + mz * src[3 * i + 2] - off;
      for (let i = 0; i < count; i++) {
        const j = i + 1 === count ? 0 : i + 1;
        const px = src[3 * i], py = src[3 * i + 1], pz = src[3 * i + 2];
        const dp = dist[i], dq = dist[j];
        if (dp <= 0) {
          if (out < 2 * MAX_RAW_POINTS) { dst[3 * out] = px; dst[3 * out + 1] = py; dst[3 * out + 2] = pz; dstK[out] = srcK[i]; out++; }
        }
        if ((dp <= 0) !== (dq <= 0)) {
          const t = dp / (dp - dq);
          if (out < 2 * MAX_RAW_POINTS) {
            const qx = src[3 * j], qy = src[3 * j + 1], qz = src[3 * j + 2];
            dst[3 * out] = px + (qx - px) * t; dst[3 * out + 1] = py + (qy - py) * t; dst[3 * out + 2] = pz + (qz - pz) * t;
            dstK[out] = 1000 + 64 * e + (srcK[i] % 64);
            out++;
          }
        }
      }
    }
    count = out;
    const t = src, tK = srcK; src = dst; srcK = dstK; dst = t; dstK = tK;
  }
  clipRes = src; keyRes = srcK;
  return count;
}

/**
 * Builds manifold points from reference polygon `ref` (r ≥ 3 points, owned by
 * A when refIsA) and incident feature `inc`. Faces are already offset by the
 * rounding radii. n is the contact normal A→B.
 */
function faceContact(out: ManifoldBuilder, ref: Float64Array, r: number, refFace: number, refIsA: boolean,
  inc: Float64Array, incIds: Float64Array, k: number, incFace: number, n: Float64Array, sMinArr: Float64Array): void {
  const spec = NP[NP_SPEC], idBase = NP[NP_ID_BASE], sMin = sMinArr[0];
  polygonNormal(ref, r);
  const rnx = nrm[0], rny = nrm[1], rnz = nrm[2];
  const nx = n[0], ny = n[1], nz = n[2];
  const cosA = rnx * nx + rny * ny + rnz * nz;
  const denom = cosA < 0 ? -cosA : cosA;
  if (denom < 0.7) return;
  const count = clipToReference(ref, r, nrm, inc, incIds, k);
  const ox = ref[0], oy = ref[1], oz = ref[2];
  // Move from the incident point towards the reference plane along ±n.
  const toward = refIsA ? -0.5 : 0.5;
  const base = idBase + ((refIsA ? 0 : 64) + refFace + 1) * 1e6 + (incFace + 1) * 1e4;
  for (let i = 0; i < count; i++) {
    const px = clipRes[3 * i], py = clipRes[3 * i + 1], pz = clipRes[3 * i + 2];
    let s = ((px - ox) * rnx + (py - oy) * rny + (pz - oz) * rnz) / denom;
    // No local gap along n is smaller than the support-plane separation; a
    // tilted reference plane can suggest more depth than exists.
    if (s < sMin) s = sMin;
    if (s > spec) continue;
    { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = px + toward * s * nx; out.pts[3 * k_ + 1] = py + toward * s * ny; out.pts[3 * k_ + 2] = pz + toward * s * nz; out.sep[k_] = s; out.ids[k_] = base + keyRes[i]; } };
  }
}

/** Two near-parallel segments (A's a0–a1, B's b0–b1): up to two points. */
function segmentContact(out: ManifoldBuilder, sa: Float64Array, sb: Float64Array, n: Float64Array): boolean {
  const spec = NP[NP_SPEC], idBase = NP[NP_ID_BASE];
  const ax = sa[0], ay = sa[1], az = sa[2];
  let ux = sa[3] - ax, uy = sa[4] - ay, uz = sa[5] - az;
  const la = Math.sqrt(ux * ux + uy * uy + uz * uz);
  if (!(la > 0)) return false;
  ux /= la; uy /= la; uz /= la;
  let vx = sb[3] - sb[0], vy = sb[4] - sb[1], vz = sb[5] - sb[2];
  const lb = Math.sqrt(vx * vx + vy * vy + vz * vz);
  if (!(lb > 0)) return false;
  vx /= lb; vy /= lb; vz /= lb;
  const cosv = ux * vx + uy * vy + uz * vz;
  if (cosv < 0.98 && cosv > -0.98) return false;
  // Parameters of B's endpoints along A's axis, clipped to [0, la].
  const t0 = (sb[0] - ax) * ux + (sb[1] - ay) * uy + (sb[2] - az) * uz;
  const t1 = (sb[3] - ax) * ux + (sb[4] - ay) * uy + (sb[5] - az) * uz;
  const lo = Math.max(0, Math.min(t0, t1)), hi = Math.min(la, Math.max(t0, t1));
  if (lo > hi) return false;
  const nx = n[0], ny = n[1], nz = n[2];
  const added0 = out.count;
  for (let e = 0; e < 2; e++) {
    const t = e === 0 ? lo : hi;
    // Point on B at A-parameter t.
    const f = t1 !== t0 ? (t - t0) / (t1 - t0) : 0;
    const bx = sb[0] + (sb[3] - sb[0]) * f, by = sb[1] + (sb[4] - sb[1]) * f, bz = sb[2] + (sb[5] - sb[2]) * f;
    const qx = ax + ux * t, qy = ay + uy * t, qz = az + uz * t;
    const s = (bx - qx) * nx + (by - qy) * ny + (bz - qz) * nz;
    if (s > spec) continue;
    { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = (bx + qx) * 0.5; out.pts[3 * k_ + 1] = (by + qy) * 0.5; out.pts[3 * k_ + 2] = (bz + qz) * 0.5; out.sep[k_] = s; out.ids[k_] = idBase + 2e6 + e; } };
    if (hi - lo < 1e-9 * la) break;
  }
  return out.count > added0;
}

/** Keeps at most 4 points spanning the largest area, plus the deepest. */
export function reduceManifold(m: ManifoldBuilder): void {
  const k = m.count;
  if (k <= 4) return;
  const P = m.pts, n = m.n;
  tangentDir(n);
  const tx = tb[0], ty = tb[1], tz = tb[2];
  // 1. extreme along a fixed tangent; 2. farthest from it; 3./4. largest areas on either side.
  let i0 = 0, bd = -Infinity;
  for (let i = 0; i < k; i++) {
    const d = P[3 * i] * tx + P[3 * i + 1] * ty + P[3 * i + 2] * tz;
    if (d > bd) { bd = d; i0 = i; }
  }
  let i1 = -1; bd = -1;
  for (let i = 0; i < k; i++) {
    const dx = P[3 * i] - P[3 * i0], dy = P[3 * i + 1] - P[3 * i0 + 1], dz = P[3 * i + 2] - P[3 * i0 + 2];
    const d = dx * dx + dy * dy + dz * dz;
    if (d > bd) { bd = d; i1 = i; }
  }
  const ex = P[3 * i1] - P[3 * i0], ey = P[3 * i1 + 1] - P[3 * i0 + 1], ez = P[3 * i1 + 2] - P[3 * i0 + 2];
  let i2 = -1, i3 = -1, amax = 0, amin = 0;
  for (let i = 0; i < k; i++) {
    const dx = P[3 * i] - P[3 * i0], dy = P[3 * i + 1] - P[3 * i0 + 1], dz = P[3 * i + 2] - P[3 * i0 + 2];
    const a = (ey * dz - ez * dy) * n[0] + (ez * dx - ex * dz) * n[1] + (ex * dy - ey * dx) * n[2];
    if (a > amax) { amax = a; i2 = i; }
    if (a < amin) { amin = a; i3 = i; }
  }
  if (i2 < 0) { i2 = i3; i3 = -1; }
  if (i3 < 0 && i2 >= 0) {
    // All on one side: the point that adds the most area to triangle (i0, i1, i2).
    let worst = 0;
    for (let i = 0; i < k; i++) {
      if (i === i0 || i === i1 || i === i2) continue;
      let w = 0;
      for (let e = 0; e < 3; e++) {
        const a = e === 0 ? i0 : e === 1 ? i1 : i2, b = e === 0 ? i1 : e === 1 ? i2 : i0;
        const fx = P[3 * b] - P[3 * a], fy = P[3 * b + 1] - P[3 * a + 1], fz = P[3 * b + 2] - P[3 * a + 2];
        const dx = P[3 * i] - P[3 * a], dy = P[3 * i + 1] - P[3 * a + 1], dz = P[3 * i + 2] - P[3 * a + 2];
        const ar = (fy * dz - fz * dy) * n[0] + (fz * dx - fx * dz) * n[1] + (fx * dy - fy * dx) * n[2];
        if (ar < w) w = ar;
      }
      if (w < worst) { worst = w; i3 = i; }
    }
  }
  // Compact the chosen indices (order i0, i1, i2, i3) without duplicates.
  let w = 0;
  for (let c = 0; c < 4; c++) {
    const i = c === 0 ? i0 : c === 1 ? i1 : c === 2 ? i2 : i3;
    if (i < 0) continue;
    let dup = false;
    for (let d = 0; d < w; d++) if (keyOut[d] === i) dup = true;
    if (!dup) { keyOut[w] = i; w++; }
  }
  // The deepest point replaces the nearest chosen one when it is clearly deeper.
  let deep = 0;
  for (let i = 1; i < k; i++) if (m.sep[i] < m.sep[deep]) deep = i;
  let minSel = Infinity, inSet = false;
  for (let c = 0; c < w; c++) { const i = keyOut[c]; if (i === deep) inSet = true; if (m.sep[i] < minSel) minSel = m.sep[i]; }
  if (!inSet && m.sep[deep] < minSel - 1e-4) {
    let near = 0, nd = Infinity;
    for (let c = 0; c < w; c++) {
      const i = keyOut[c];
      const dx = P[3 * i] - P[3 * deep], dy = P[3 * i + 1] - P[3 * deep + 1], dz = P[3 * i + 2] - P[3 * deep + 2];
      const d = dx * dx + dy * dy + dz * dz;
      if (d < nd) { nd = d; near = c; }
    }
    keyOut[near] = deep;
  }
  for (let c = 0; c < w; c++) {
    const i = keyOut[c];
    tmpPts[3 * c] = P[3 * i]; tmpPts[3 * c + 1] = P[3 * i + 1]; tmpPts[3 * c + 2] = P[3 * i + 2];
    tmpSep[c] = m.sep[i]; tmpIds[c] = m.ids[i];
  }
  for (let c = 0; c < w; c++) {
    P[3 * c] = tmpPts[3 * c]; P[3 * c + 1] = tmpPts[3 * c + 1]; P[3 * c + 2] = tmpPts[3 * c + 2];
    m.sep[c] = tmpSep[c]; m.ids[c] = tmpIds[c];
  }
  m.count = w;
}
const tmpPts = new Float64Array(12);
const tmpSep = new Float64Array(4);
const tmpIds = new Float64Array(4);

function tangentDir(n: Float64Array): void {
  const nx = n[0], ny = n[1], nz = n[2];
  if (nx >= 0.57735 || nx <= -0.57735) {
    const inv = 1 / Math.sqrt(nx * nx + ny * ny);
    tb[0] = ny * inv; tb[1] = -nx * inv; tb[2] = 0;
  } else {
    const inv = 1 / Math.sqrt(ny * ny + nz * nz);
    tb[0] = 0; tb[1] = nz * inv; tb[2] = -ny * inv;
  }
}

const negU = new Float64Array(3);

/** Result slot of separationAlong. */
export const SEP = new Float64Array(1);
const sepTmp = new Float64Array(6);

/**
 * Separation of the rounded shapes along unit axis u[uo..] (A→B), written to
 * SEP[0]. A double returned from a call V8 does not inline is boxed, so the
 * result goes through an array.
 */
export function separationAlong(A: Convex, B: Convex, u: Float64Array, uo: number): void {
  const ux = u[uo], uy = u[uo + 1], uz = u[uo + 2];
  negU[0] = -ux; negU[1] = -uy; negU[2] = -uz;
  support(A, u, uo, sepTmp, 0); support(B, negU, 0, sepTmp, 3);
  SEP[0] = (sepTmp[3] - sepTmp[0]) * ux + (sepTmp[4] - sepTmp[1]) * uy + (sepTmp[5] - sepTmp[2]) * uz - A.radius - B.radius;
}

/** Inputs of buildFromFeatures besides the normal: separation, fallback point, witness gap. */
export const BF = new Float64Array(5);
export const BF_SEP = 0, BF_PX = 1, BF_PY = 2, BF_PZ = 3, BF_WSEP = 4;
const sMinBox = new Float64Array(1);
const negN = new Float64Array(3);

/**
 * Builds feature points for normal n (already decided) from the supporting
 * features of both shapes. `snapped` says which face realised n: 1 = A's
 * face, 2 = B's face, 0 = none. BF holds the separation along n, a fallback
 * point and (deepIsReal) the gap of a real witness pair along n.
 */
export function buildFromFeatures(A: Convex, B: Convex, n: Float64Array, snapped: number, out: ManifoldBuilder, deepIsReal: boolean): void {
  const spec = NP[NP_SPEC], idBase = NP[NP_ID_BASE];
  const sep = BF[BF_SEP], px = BF[BF_PX], py = BF[BF_PY], pz = BF[BF_PZ], wSep = BF[BF_WSEP];
  const nx = n[0], ny = n[1], nz = n[2];
  out.n[0] = nx; out.n[1] = ny; out.n[2] = nz;
  negN[0] = -nx; negN[1] = -ny; negN[2] = -nz;
  const kA = supportingFace(A, n, 0, faceA, idsA, faceIdA);
  const kB = supportingFace(B, negN, 0, faceB, idsB, faceIdB);
  const rA = A.radius, rB = B.radius;
  if (rA !== 0) for (let i = 0; i < kA; i++) { faceA[3 * i] += nx * rA; faceA[3 * i + 1] += ny * rA; faceA[3 * i + 2] += nz * rA; }
  if (rB !== 0) for (let i = 0; i < kB; i++) { faceB[3 * i] -= nx * rB; faceB[3 * i + 1] -= ny * rB; faceB[3 * i + 2] -= nz * rB; }
  const before = out.count;
  separationAlong(A, B, n, 0);
  const sN = SEP[0];
  sMinBox[0] = sN;
  if (kA >= 3 || kB >= 3) {
    let refIsA: boolean;
    if (snapped === 1 && kA >= 3) refIsA = true;
    else if (snapped === 2 && kB >= 3) refIsA = false;
    else if (kA >= 3 && kB >= 3) {
      polygonNormal(faceA, kA); const ca = nrm[0] * nx + nrm[1] * ny + nrm[2] * nz;
      polygonNormal(faceB, kB); const cb = -(nrm[0] * nx + nrm[1] * ny + nrm[2] * nz);
      refIsA = ca >= cb;
    } else refIsA = kA >= 3;
    if (refIsA) faceContact(out, faceA, kA, faceIdA[0], true, faceB, idsB, kB, faceIdB[0], n, sMinBox);
    else faceContact(out, faceB, kB, faceIdB[0], false, faceA, idsA, kA, faceIdA[0], n, sMinBox);
  } else if (kA === 2 && kB === 2) {
    segmentContact(out, faceA, faceB, n);
  }
  // Segment contacts can also suggest more depth than exists.
  for (let i = before; i < out.count; i++) if (out.sep[i] < sN) out.sep[i] = sN;
  if (out.count === before) {
    const s = sep > sN ? sep : sN;
    if (s <= spec) { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = px; out.pts[3 * k_ + 1] = py; out.pts[3 * k_ + 2] = pz; out.sep[k_] = s; out.ids[k_] = idBase + 9e8; } };
    return;
  }
  if (!deepIsReal) return;
  // The closest region must be represented: features can miss it when the
  // closest approach is at an edge or corner outside the reference face.
  // (px, py, pz) is the witness point and wSep its gap along n.
  let minS = Infinity;
  for (let i = before; i < out.count; i++) if (out.sep[i] < minS) minS = out.sep[i];
  const tol = 0.01 * (minS < 0 ? -minS : minS) + 1e-6;
  if (wSep < minS - tol && wSep <= spec) { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = px; out.pts[3 * k_ + 1] = py; out.pts[3 * k_ + 2] = pz; out.sep[k_] = wSep > sN ? wSep : sN; out.ids[k_] = idBase + 9e8; } };
}


/**
 * General convex–convex manifold. `cache` (4 numbers at co) holds the last
 * separating direction and which face won the last snap, for warm starting
 * GJK and for hysteresis. NP gives the speculative distance and the face
 * tolerance: the separation slack within which a face axis is preferred over
 * the GJK/EPA normal.
 */
export function collideConvex(A: Convex, B: Convex, cache: Float64Array, co: number, out: ManifoldBuilder): void {
  const spec = NP[NP_SPEC], faceTol = NP[NP_FACE_TOL];
  let dx = cache[co], dy = cache[co + 1], dz = cache[co + 2];
  if (dx !== 0 || dy !== 0 || dz !== 0) {
    // Last step's axis still separates by more than the speculative distance: no contact, no GJK.
    seedDir[0] = dx; seedDir[1] = dy; seedDir[2] = dz;
    separationAlong(A, B, seedDir, 0);
    if (SEP[0] > spec) return;
  } else {
    center(A, cA, 0); center(B, cB, 0);
    dx = cB[0] - cA[0]; dy = cB[1] - cA[1]; dz = cB[2] - cA[2];
  }
  seedDir[0] = dx; seedDir[1] = dy; seedDir[2] = dz;
  const r = gjkResult;
  gjk(A, B, seedDir, 0, r);
  const dist = r.distance;
  const R = A.radius + B.radius;
  if (dist > R + spec) {
    cache[co] = r.n[0]; cache[co + 1] = r.n[1]; cache[co + 2] = r.n[2];
    return;
  }
  const n = nrm2;
  let sep: number, px: number, py: number, pz: number;
  if (dist > 0) {
    n[0] = r.n[0]; n[1] = r.n[1]; n[2] = r.n[2];
    sep = dist - R;
    px = 0.5 * (r.pa[0] + r.pb[0] + n[0] * (A.radius - B.radius));
    py = 0.5 * (r.pa[1] + r.pb[1] + n[1] * (A.radius - B.radius));
    pz = 0.5 * (r.pa[2] + r.pb[2] + n[2] * (A.radius - B.radius));
  } else if (epa(A, B, r)) {
    n[0] = r.n[0]; n[1] = r.n[1]; n[2] = r.n[2];
    sep = -r.depth - R;
    px = 0.5 * (r.pa[0] + r.pb[0] + n[0] * (A.radius - B.radius));
    py = 0.5 * (r.pa[1] + r.pb[1] + n[1] * (A.radius - B.radius));
    pz = 0.5 * (r.pa[2] + r.pb[2] + n[2] * (A.radius - B.radius));
  } else {
    // Touching cores or EPA failure: use the cached or centre direction.
    let l = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(l > 0)) { dx = 0; dy = 1; dz = 0; l = 1; }
    n[0] = dx / l; n[1] = dy / l; n[2] = dz / l;
    separationAlong(A, B, n, 0); sep = SEP[0];
    // The witness points are not set by an overlapping GJK run: derive them
    // from the simplex here (never read leftovers of an earlier query).
    let ax = 0, ay = 0, az = 0, bx = 0, by = 0, bz = 0;
    if (r.count > 0) {
      for (let i = 0; i < r.count; i++) { const w = r.lambda[i]; ax += w * r.a[3 * i]; ay += w * r.a[3 * i + 1]; az += w * r.a[3 * i + 2]; bx += w * r.b[3 * i]; by += w * r.b[3 * i + 1]; bz += w * r.b[3 * i + 2]; }
    } else {
      center(A, cA, 0); center(B, cB, 0);
      ax = cA[0]; ay = cA[1]; az = cA[2]; bx = cB[0]; by = cB[1]; bz = cB[2];
    }
    r.pa[0] = ax; r.pa[1] = ay; r.pa[2] = az; r.pb[0] = bx; r.pb[1] = by; r.pb[2] = bz;
    px = 0.5 * (ax + bx); py = 0.5 * (ay + by); pz = 0.5 * (az + bz);
  }
  // Face snapping with hysteresis towards the face that won last time. A
  // face whose normal is within ~11° of the GJK/EPA normal is also accepted
  // when it penetrates up to 50 % more: near-parallel faces with a slight tilt
  // must give a face manifold, not a single rim or edge point.
  let snapped = 0;
  const last = cache[co + 3];
  const depth = sep < 0 ? -sep : 0;
  let bestS = -Infinity, bx = 0, by = 0, bz = 0;
  if (bestFaceNormal(A, n, 0, fa, 0) >= 0) {
    separationAlong(A, B, fa, 0);
    const s = SEP[0];
    const c = fa[0] * n[0] + fa[1] * n[1] + fa[2] * n[2];
    const slack = faceTol + (c > 0.98 ? 0.5 * depth : 0);
    if (s >= sep - slack) { bestS = s + (last === 1 ? faceTol : 0); snapped = 1; bx = fa[0]; by = fa[1]; bz = fa[2]; }
  }
  negN[0] = -n[0]; negN[1] = -n[1]; negN[2] = -n[2];
  if (bestFaceNormal(B, negN, 0, fa, 0) >= 0) {
    fa[0] = -fa[0]; fa[1] = -fa[1]; fa[2] = -fa[2];
    separationAlong(A, B, fa, 0);
    const s = SEP[0];
    const c = fa[0] * n[0] + fa[1] * n[1] + fa[2] * n[2];
    const slack = faceTol + (c > 0.98 ? 0.5 * depth : 0);
    const score = s + (last === 2 ? faceTol : 0);
    if (s >= sep - slack && score > bestS) { bestS = score; snapped = 2; bx = fa[0]; by = fa[1]; bz = fa[2]; }
  }
  if (snapped !== 0) {
    n[0] = bx; n[1] = by; n[2] = bz;
    separationAlong(A, B, n, 0); sep = SEP[0];
  }
  cache[co] = n[0]; cache[co + 1] = n[1]; cache[co + 2] = n[2]; cache[co + 3] = snapped;
  if (sep > spec) return;
  // Gap of the GJK/EPA witness pair along the final normal.
  BF[BF_WSEP] = (r.pb[0] - r.pa[0]) * n[0] + (r.pb[1] - r.pa[1]) * n[1] + (r.pb[2] - r.pa[2]) * n[2] - A.radius - B.radius;
  BF[BF_SEP] = sep; BF[BF_PX] = px; BF[BF_PY] = py; BF[BF_PZ] = pz;
  buildFromFeatures(A, B, n, snapped, out, true);
}
const nrm2 = new Float64Array(3);
const fa = new Float64Array(3);
const seedDir = new Float64Array(3);
