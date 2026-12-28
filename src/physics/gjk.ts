// GJK distance between two convex cores and EPA penetration depth when the
// cores overlap. Minkowski difference D = B − A, so the closest point of D to
// the origin is pB − pA and points from A to B. Fixed iteration caps and
// preallocated buffers: no allocation, deterministic.

import { support, type Convex } from './convex.ts';

const MAX_GJK_ITERS = 48;
const MAX_EPA_ITERS = 48;
const EPA_MAX_VERTS = 128;
const EPA_MAX_FACES = 256;
const EPA_MAX_EDGES = 128;

export class GjkResult {
  /** Distance between the cores; 0 when they overlap. */
  distance = 0;
  /** Closest points on the cores (or deepest points from EPA). */
  readonly pa = new Float64Array(3);
  readonly pb = new Float64Array(3);
  /** Unit direction from A to B (valid when distance > 0, or after EPA). */
  readonly n = new Float64Array(3);
  /** EPA depth of core overlap (≥ 0). */
  depth = 0;
  /** Simplex at termination. */
  count = 0;
  readonly w = new Float64Array(12);
  readonly a = new Float64Array(12);
  readonly b = new Float64Array(12);
  readonly lambda = new Float64Array(4);
  iterations = 0;
}

const tmpA = new Float64Array(3);
const tmpB = new Float64Array(3);
/** Search directions for A (dir[0..3)) and B (dir[3..6)). */
const dir = new Float64Array(6);

function copyVert(r: GjkResult, to: number, from: number): void {
  const w = r.w, a = r.a, b = r.b;
  w[3 * to] = w[3 * from]; w[3 * to + 1] = w[3 * from + 1]; w[3 * to + 2] = w[3 * from + 2];
  a[3 * to] = a[3 * from]; a[3 * to + 1] = a[3 * from + 1]; a[3 * to + 2] = a[3 * from + 2];
  b[3 * to] = b[3 * from]; b[3 * to + 1] = b[3 * from + 1]; b[3 * to + 2] = b[3 * from + 2];
}

const vout = new Float64Array(3);

/** Closest point on segment (i0, i1) of the simplex to the origin; reduces the simplex. */
function solve2(r: GjkResult): void {
  const w = r.w;
  const ax = w[0], ay = w[1], az = w[2];
  const ex = w[3] - ax, ey = w[4] - ay, ez = w[5] - az;
  const ee = ex * ex + ey * ey + ez * ez;
  const t = ee > 0 ? -(ax * ex + ay * ey + az * ez) / ee : 0;
  if (t <= 0) { r.count = 1; r.lambda[0] = 1; vout[0] = ax; vout[1] = ay; vout[2] = az; return; }
  if (t >= 1) { copyVert(r, 0, 1); r.count = 1; r.lambda[0] = 1; vout[0] = w[0]; vout[1] = w[1]; vout[2] = w[2]; return; }
  r.lambda[0] = 1 - t; r.lambda[1] = t;
  vout[0] = ax + ex * t; vout[1] = ay + ey * t; vout[2] = az + ez * t;
}

// Closest point on triangle (i, j, k) of the simplex to the origin (Ericson,
// Real-Time Collision Detection §5.1.5). Writes the point to vout and the
// barycentric weights to bary[0..3]; returns a bit mask of the vertices used.
const bary = new Float64Array(3);
function triangleClosest(w: Float64Array, i: number, j: number, k: number): number {
  const ax = w[3 * i], ay = w[3 * i + 1], az = w[3 * i + 2];
  const bx = w[3 * j], by = w[3 * j + 1], bz = w[3 * j + 2];
  const cx = w[3 * k], cy = w[3 * k + 1], cz = w[3 * k + 2];
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const d1 = -(abx * ax + aby * ay + abz * az);
  const d2 = -(acx * ax + acy * ay + acz * az);
  if (d1 <= 0 && d2 <= 0) { bary[0] = 1; bary[1] = 0; bary[2] = 0; vout[0] = ax; vout[1] = ay; vout[2] = az; return 1; }
  const d3 = -(abx * bx + aby * by + abz * bz);
  const d4 = -(acx * bx + acy * by + acz * bz);
  if (d3 >= 0 && d4 <= d3) { bary[0] = 0; bary[1] = 1; bary[2] = 0; vout[0] = bx; vout[1] = by; vout[2] = bz; return 2; }
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const t = d1 / (d1 - d3);
    bary[0] = 1 - t; bary[1] = t; bary[2] = 0;
    vout[0] = ax + abx * t; vout[1] = ay + aby * t; vout[2] = az + abz * t;
    return 3;
  }
  const d5 = -(abx * cx + aby * cy + abz * cz);
  const d6 = -(acx * cx + acy * cy + acz * cz);
  if (d6 >= 0 && d5 <= d6) { bary[0] = 0; bary[1] = 0; bary[2] = 1; vout[0] = cx; vout[1] = cy; vout[2] = cz; return 4; }
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const t = d2 / (d2 - d6);
    bary[0] = 1 - t; bary[1] = 0; bary[2] = t;
    vout[0] = ax + acx * t; vout[1] = ay + acy * t; vout[2] = az + acz * t;
    return 5;
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const t = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    bary[0] = 0; bary[1] = 1 - t; bary[2] = t;
    vout[0] = bx + (cx - bx) * t; vout[1] = by + (cy - by) * t; vout[2] = bz + (cz - bz) * t;
    return 6;
  }
  const denom = 1 / (va + vb + vc);
  const v = vb * denom, u = vc * denom;
  bary[0] = 1 - v - u; bary[1] = v; bary[2] = u;
  vout[0] = ax + abx * v + acx * u; vout[1] = ay + aby * v + acy * u; vout[2] = az + abz * v + acz * u;
  return 7;
}

const reorder = new Int32Array(4);
const lamTmp = new Float64Array(4);
const scratchW = new Float64Array(12);
const scratchA = new Float64Array(12);
const scratchB = new Float64Array(12);

/** Keeps the simplex vertices listed in reorder[0..n) with weights lamTmp. */
function compact(r: GjkResult, n: number): void {
  // Common case: the vertices stay where they are.
  let inPlace = true;
  for (let k = 0; k < n; k++) if (reorder[k] !== k) { inPlace = false; break; }
  if (inPlace) {
    for (let k = 0; k < n; k++) r.lambda[k] = lamTmp[k];
    r.count = n;
    return;
  }
  for (let i = 0; i < 12; i++) { scratchW[i] = r.w[i]; scratchA[i] = r.a[i]; scratchB[i] = r.b[i]; }
  for (let k = 0; k < n; k++) {
    const s = reorder[k];
    for (let c = 0; c < 3; c++) {
      r.w[3 * k + c] = scratchW[3 * s + c]; r.a[3 * k + c] = scratchA[3 * s + c]; r.b[3 * k + c] = scratchB[3 * s + c];
    }
    r.lambda[k] = lamTmp[k];
  }
  r.count = n;
}

function applyTriangleMask(r: GjkResult, mask: number, i: number, j: number, k: number): void {
  let n = 0;
  if (mask & 1) { reorder[n] = i; lamTmp[n++] = bary[0]; }
  if (mask & 2) { reorder[n] = j; lamTmp[n++] = bary[1]; }
  if (mask & 4) { reorder[n] = k; lamTmp[n++] = bary[2]; }
  compact(r, n);
}

function solve3(r: GjkResult): void {
  const mask = triangleClosest(r.w, 0, 1, 2);
  applyTriangleMask(r, mask, 0, 1, 2);
}

const best = new Float64Array(3);
const bestBary = new Float64Array(3);

/** Sign of the tetrahedron determinant, or zero when it is within roundoff. */
function tetrahedronOrientation(w: Float64Array): number {
  const ax = w[0], ay = w[1], az = w[2];
  const bx = w[3] - ax, by = w[4] - ay, bz = w[5] - az;
  const cx = w[6] - ax, cy = w[7] - ay, cz = w[8] - az;
  const dx = w[9] - ax, dy = w[10] - ay, dz = w[11] - az;
  const cyDz = cy * dz, czDy = cz * dy;
  const czDx = cz * dx, cxDz = cx * dz;
  const cxDy = cx * dy, cyDx = cy * dx;
  const determinant = bx * (cyDz - czDy) + by * (czDx - cxDz) + bz * (cxDy - cyDx);
  // Shewchuk's orient3d roundoff bound, rounded up to 4 * Number.EPSILON.
  // https://www.cs.cmu.edu/~quake/robust.html
  const bound = 4 * Number.EPSILON * (
    Math.abs(bx) * (Math.abs(cyDz) + Math.abs(czDy))
    + Math.abs(by) * (Math.abs(czDx) + Math.abs(cxDz))
    + Math.abs(bz) * (Math.abs(cxDy) + Math.abs(cyDx))
  );
  return Math.abs(determinant) > bound ? Math.sign(determinant) : 0;
}

/** Returns true when the origin is inside the tetrahedron. */
function solve4(r: GjkResult): boolean {
  const w = r.w;
  const interior = tetrahedronOrientation(w);
  // These face windings give the same interior sign: (0,1,2) (0,2,3) (0,3,1) (1,3,2).
  // If the tetrahedron is flat, look for the closest point on any face.
  let bestD = Infinity, bestMask = 0, bi = 0, bj = 0, bk = 0;
  let anyOutside = false;
  for (let f = 0; f < 4; f++) {
    const i = f === 3 ? 1 : 0;
    const j = f === 0 ? 1 : f === 1 ? 2 : f === 2 ? 3 : 3;
    const k = f === 0 ? 2 : f === 1 ? 3 : f === 2 ? 1 : 2;
    const ax = w[3 * i], ay = w[3 * i + 1], az = w[3 * i + 2];
    const e1x = w[3 * j] - ax, e1y = w[3 * j + 1] - ay, e1z = w[3 * j + 2] - az;
    const e2x = w[3 * k] - ax, e2y = w[3 * k + 1] - ay, e2z = w[3 * k + 2] - az;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const sp = -(ax * nx + ay * ny + az * nz);
    if (interior !== 0 && sp * interior >= 0) {
      // The subtetrahedron volume weights the vertex opposite this face.
      r.lambda[6 - i - j - k] = Math.abs(sp);
      continue;
    }
    anyOutside = true;
    const mask = triangleClosest(w, i, j, k);
    const d = vout[0] * vout[0] + vout[1] * vout[1] + vout[2] * vout[2];
    if (d < bestD) {
      bestD = d; bestMask = mask; bi = i; bj = j; bk = k;
      best[0] = vout[0]; best[1] = vout[1]; best[2] = vout[2];
      bestBary[0] = bary[0]; bestBary[1] = bary[1]; bestBary[2] = bary[2];
    }
  }
  if (!anyOutside) {
    const l = r.lambda, sum = l[0] + l[1] + l[2] + l[3];
    for (let i = 0; i < 4; i++) l[i] = sum > 0 ? l[i] / sum : 0.25;
    r.count = 4;
    vout[0] = 0; vout[1] = 0; vout[2] = 0;
    return true;
  }
  bary[0] = bestBary[0]; bary[1] = bestBary[1]; bary[2] = bestBary[2];
  vout[0] = best[0]; vout[1] = best[1]; vout[2] = best[2];
  applyTriangleMask(r, bestMask, bi, bj, bk);
  return false;
}

/**
 * Distance between the cores of A and B. (dx, dy, dz) seeds the search
 * (e.g. the cached separating direction, or B's centre minus A's).
 * Writes r.distance: 0 with r.count 4 (or the origin on the simplex) when the
 * cores overlap.
 */
export function gjk(A: Convex, B: Convex, seed: Float64Array, so: number, r: GjkResult): void {
  let dx = seed[so], dy = seed[so + 1], dz = seed[so + 2];
  if (dx * dx + dy * dy + dz * dz < 1e-30) { dx = 1; dy = 0; dz = 0; }
  // First vertex: support of D in direction −d.
  dir[0] = dx; dir[1] = dy; dir[2] = dz; dir[3] = -dx; dir[4] = -dy; dir[5] = -dz;
  support(A, dir, 0, tmpA, 0);
  support(B, dir, 3, tmpB, 0);
  const w = r.w, a = r.a, b = r.b;
  a[0] = tmpA[0]; a[1] = tmpA[1]; a[2] = tmpA[2];
  b[0] = tmpB[0]; b[1] = tmpB[1]; b[2] = tmpB[2];
  w[0] = b[0] - a[0]; w[1] = b[1] - a[1]; w[2] = b[2] - a[2];
  r.count = 1; r.lambda[0] = 1;
  let vx = w[0], vy = w[1], vz = w[2];
  let vv = vx * vx + vy * vy + vz * vz;
  let overlap = false;
  let it = 0;
  for (; it < MAX_GJK_ITERS; it++) {
    if (vv < 1e-28) { overlap = true; break; }
    dir[0] = vx; dir[1] = vy; dir[2] = vz; dir[3] = -vx; dir[4] = -vy; dir[5] = -vz;
    support(A, dir, 0, tmpA, 0);
    support(B, dir, 3, tmpB, 0);
    const wx = tmpB[0] - tmpA[0], wy = tmpB[1] - tmpA[1], wz = tmpB[2] - tmpA[2];
    const vw = vx * wx + vy * wy + vz * wz;
    // No further progress towards the origin: v is the closest point to within tolerance.
    if (vv - vw <= 1e-11 * vv + 1e-24) break;
    // Repeated vertex: numerical stall.
    let dup = false;
    for (let i = 0; i < r.count; i++) {
      if (w[3 * i] === wx && w[3 * i + 1] === wy && w[3 * i + 2] === wz) { dup = true; break; }
    }
    if (dup) break;
    const n = r.count;
    w[3 * n] = wx; w[3 * n + 1] = wy; w[3 * n + 2] = wz;
    a[3 * n] = tmpA[0]; a[3 * n + 1] = tmpA[1]; a[3 * n + 2] = tmpA[2];
    b[3 * n] = tmpB[0]; b[3 * n + 1] = tmpB[1]; b[3 * n + 2] = tmpB[2];
    r.count = n + 1;
    if (r.count === 2) solve2(r);
    else if (r.count === 3) solve3(r);
    else if (solve4(r)) { overlap = true; break; }
    const nvv = vout[0] * vout[0] + vout[1] * vout[1] + vout[2] * vout[2];
    vx = vout[0]; vy = vout[1]; vz = vout[2];
    if (nvv >= vv) { vv = nvv; break; }
    vv = nvv;
  }
  r.iterations = it;
  // Casts also need fresh witnesses when the cores overlap.
  let pax = 0, pay = 0, paz = 0, pbx = 0, pby = 0, pbz = 0;
  for (let i = 0; i < r.count; i++) {
    const l = r.lambda[i];
    pax += l * a[3 * i]; pay += l * a[3 * i + 1]; paz += l * a[3 * i + 2];
    pbx += l * b[3 * i]; pby += l * b[3 * i + 1]; pbz += l * b[3 * i + 2];
  }
  r.pa[0] = pax; r.pa[1] = pay; r.pa[2] = paz;
  r.pb[0] = pbx; r.pb[1] = pby; r.pb[2] = pbz;
  const d = overlap ? 0 : Math.sqrt(vv);
  r.distance = d;
  if (d > 0) { r.n[0] = vx / d; r.n[1] = vy / d; r.n[2] = vz / d; }
}

// ---- EPA ----------------------------------------------------------------

const ev = new Float64Array(EPA_MAX_VERTS * 3);
const ea = new Float64Array(EPA_MAX_VERTS * 3);
const eb = new Float64Array(EPA_MAX_VERTS * 3);
const fi = new Int32Array(EPA_MAX_FACES * 3);
const fn = new Float64Array(EPA_MAX_FACES * 3);
const fd = new Float64Array(EPA_MAX_FACES);
const falive = new Uint8Array(EPA_MAX_FACES);
const edges = new Int32Array(EPA_MAX_EDGES * 2);

let vcount = 0, fcount = 0;
/** Diagnostics of the last EPA call: iterations and exit (1 converged, 2 no face, 3 vertex cap, 4 edge overflow, 5 face cap, 6 iteration cap). */
export const epaInfo = { iterations: 0, exit: 0 };

function addFace(i: number, j: number, k: number): boolean {
  if (fcount >= EPA_MAX_FACES) return false;
  const ax = ev[3 * i], ay = ev[3 * i + 1], az = ev[3 * i + 2];
  const e1x = ev[3 * j] - ax, e1y = ev[3 * j + 1] - ay, e1z = ev[3 * j + 2] - az;
  const e2x = ev[3 * k] - ax, e2y = ev[3 * k + 1] - ay, e2z = ev[3 * k + 2] - az;
  let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (!(l > 1e-30)) return true; // degenerate sliver: skip, the horizon stays closed by neighbours
  nx /= l; ny /= l; nz /= l;
  const f = fcount++;
  fi[3 * f] = i; fi[3 * f + 1] = j; fi[3 * f + 2] = k;
  fn[3 * f] = nx; fn[3 * f + 1] = ny; fn[3 * f + 2] = nz;
  fd[f] = nx * ax + ny * ay + nz * az;
  falive[f] = 1;
  return true;
}

/**
 * Penetration of overlapping cores, starting from a GJK simplex of 4
 * vertices that encloses the origin. On success fills r.n (A→B), r.depth and
 * r.pa / r.pb (deepest points) and returns true.
 */
export function epa(A: Convex, B: Convex, r: GjkResult): boolean {
  if (r.count !== 4) return false;
  vcount = 0; fcount = 0;
  for (let i = 0; i < 4; i++) {
    ev[3 * i] = r.w[3 * i]; ev[3 * i + 1] = r.w[3 * i + 1]; ev[3 * i + 2] = r.w[3 * i + 2];
    ea[3 * i] = r.a[3 * i]; ea[3 * i + 1] = r.a[3 * i + 1]; ea[3 * i + 2] = r.a[3 * i + 2];
    eb[3 * i] = r.b[3 * i]; eb[3 * i + 1] = r.b[3 * i + 1]; eb[3 * i + 2] = r.b[3 * i + 2];
  }
  vcount = 4;
  // Orient the tetrahedron so face normals point outward.
  const orientation = tetrahedronOrientation(ev);
  if (orientation === 0) return false;
  if (orientation < 0) {
    addFace(0, 1, 2); addFace(0, 3, 1); addFace(0, 2, 3); addFace(1, 3, 2);
  } else {
    addFace(0, 2, 1); addFace(0, 1, 3); addFace(0, 3, 2); addFace(1, 2, 3);
  }
  let found = false;
  let nx = 0, ny = 0, nz = 0, d = 0, i = 0, j = 0, k = 0;
  // Best upper bound on the depth: the support distance along a tested normal.
  let bnx = 0, bny = 0, bnz = 0, bestW = Infinity;
  epaInfo.exit = 6;
  for (let it = 0; it < MAX_EPA_ITERS; it++) {
    epaInfo.iterations = it;
    // Closest live face; its data is copied because later compaction moves faces.
    let f = -1, fdist = Infinity;
    for (let g = 0; g < fcount; g++) if (falive[g] && fd[g] < fdist) { fdist = fd[g]; f = g; }
    if (f < 0) { epaInfo.exit = 2; break; }
    found = true;
    nx = fn[3 * f]; ny = fn[3 * f + 1]; nz = fn[3 * f + 2]; d = fdist;
    i = fi[3 * f]; j = fi[3 * f + 1]; k = fi[3 * f + 2];
    dir[0] = -nx; dir[1] = -ny; dir[2] = -nz; dir[3] = nx; dir[4] = ny; dir[5] = nz;
    support(B, dir, 3, tmpB, 0);
    support(A, dir, 0, tmpA, 0);
    const wx = tmpB[0] - tmpA[0], wy = tmpB[1] - tmpA[1], wz = tmpB[2] - tmpA[2];
    const wd = wx * nx + wy * ny + wz * nz;
    if (wd < bestW) { bestW = wd; bnx = nx; bny = ny; bnz = nz; }
    if (wd - fdist <= 1e-8 + 1e-5 * (fdist < 0 ? -fdist : fdist)) { epaInfo.exit = 1; break; }
    if (vcount >= EPA_MAX_VERTS) { epaInfo.exit = 3; break; }
    // Stored here, not in a helper: three doubles handed to a call that is not
    // inlined are three boxed numbers per iteration.
    const nv = vcount++;
    ev[3 * nv] = wx; ev[3 * nv + 1] = wy; ev[3 * nv + 2] = wz;
    ea[3 * nv] = tmpA[0]; ea[3 * nv + 1] = tmpA[1]; ea[3 * nv + 2] = tmpA[2];
    eb[3 * nv] = tmpB[0]; eb[3 * nv + 1] = tmpB[1]; eb[3 * nv + 2] = tmpB[2];
    // Remove faces visible from w and collect the horizon.
    let ecount = 0;
    let overflow = false;
    for (let g = 0; g < fcount; g++) {
      if (!falive[g]) continue;
      const i0 = fi[3 * g];
      const vis = fn[3 * g] * (wx - ev[3 * i0]) + fn[3 * g + 1] * (wy - ev[3 * i0 + 1]) + fn[3 * g + 2] * (wz - ev[3 * i0 + 2]);
      if (vis <= 0) continue;
      falive[g] = 0;
      for (let e = 0; e < 3; e++) {
        const u = fi[3 * g + e], v = fi[3 * g + (e === 2 ? 0 : e + 1)];
        // Shared edge between two visible faces cancels.
        let match = -1;
        for (let h = 0; h < ecount; h++) if (edges[2 * h] === v && edges[2 * h + 1] === u) { match = h; break; }
        if (match >= 0) {
          ecount--;
          edges[2 * match] = edges[2 * ecount]; edges[2 * match + 1] = edges[2 * ecount + 1];
        } else if (ecount < EPA_MAX_EDGES) {
          edges[2 * ecount] = u; edges[2 * ecount + 1] = v; ecount++;
        } else overflow = true;
      }
    }
    if (overflow) { epaInfo.exit = 4; break; }
    // Compact dead faces when the table fills.
    if (fcount + ecount > EPA_MAX_FACES) {
      let kk = 0;
      for (let g = 0; g < fcount; g++) {
        if (!falive[g]) continue;
        if (kk !== g) {
          fi[3 * kk] = fi[3 * g]; fi[3 * kk + 1] = fi[3 * g + 1]; fi[3 * kk + 2] = fi[3 * g + 2];
          fn[3 * kk] = fn[3 * g]; fn[3 * kk + 1] = fn[3 * g + 1]; fn[3 * kk + 2] = fn[3 * g + 2];
          fd[kk] = fd[g]; falive[kk] = 1;
        }
        kk++;
      }
      fcount = kk;
      if (fcount + ecount > EPA_MAX_FACES) { epaInfo.exit = 5; break; }
    }
    for (let h = 0; h < ecount; h++) addFace(edges[2 * h], edges[2 * h + 1], nv);
  }
  if (!found) return false;
  // Barycentric coordinates of the origin's projection on the face.
  const px = nx * d, py = ny * d, pz = nz * d;
  const ax = ev[3 * i], ay = ev[3 * i + 1], az = ev[3 * i + 2];
  const v0x = ev[3 * j] - ax, v0y = ev[3 * j + 1] - ay, v0z = ev[3 * j + 2] - az;
  const v1x = ev[3 * k] - ax, v1y = ev[3 * k + 1] - ay, v1z = ev[3 * k + 2] - az;
  const v2x = px - ax, v2y = py - ay, v2z = pz - az;
  const d00 = v0x * v0x + v0y * v0y + v0z * v0z, d01 = v0x * v1x + v0y * v1y + v0z * v1z, d11 = v1x * v1x + v1y * v1y + v1z * v1z;
  const d20 = v2x * v0x + v2y * v0y + v2z * v0z, d21 = v2x * v1x + v2y * v1y + v2z * v1z;
  const den = d00 * d11 - d01 * d01;
  let bv = 0, bw = 0;
  if (den !== 0) { bv = (d11 * d20 - d01 * d21) / den; bw = (d00 * d21 - d01 * d20) / den; }
  const bu = 1 - bv - bw;
  for (let c = 0; c < 3; c++) {
    r.pa[c] = bu * ea[3 * i + c] + bv * ea[3 * j + c] + bw * ea[3 * k + c];
    r.pb[c] = bu * eb[3 * i + c] + bv * eb[3 * j + c] + bw * eb[3 * k + c];
  }
  // Face normal points out of D = B − A; B separates along −n. If EPA did
  // not converge, the tested direction with the smallest support distance
  // is the best normal available and its support distance bounds the depth.
  if (epaInfo.exit === 1) {
    r.n[0] = -nx; r.n[1] = -ny; r.n[2] = -nz;
    r.depth = d > 0 ? d : 0;
  } else {
    r.n[0] = -bnx; r.n[1] = -bny; r.n[2] = -bnz;
    r.depth = bestW > 0 ? bestW : 0;
  }
  return true;
}
