// Pair routines. Shapes are ordered so A's type ≤ B's type; the manifold
// normal points from A to B. Simple pairs have analytic routines; box–box
// uses the 15-axis separating-axis test with face clipping; everything else
// goes through the general GJK/EPA routine in manifold.ts.

import { Convex, support, supportingFace } from './convex.ts';
import { BF, BF_PX, BF_PY, BF_PZ, BF_SEP, BF_WSEP, buildFromFeatures, collideConvex, ManifoldBuilder, NP, NP_FACE_TOL, NP_ID_BASE, NP_SPEC, reduceManifold } from './manifold.ts';
import { SHAPE_BOX, SHAPE_CAPSULE, SHAPE_CYLINDER, SHAPE_PLANE, SHAPE_SPHERE } from './shapes.ts';

const face = new Float64Array(3 * 32);
const faceIds = new Float64Array(32);
const faceId = new Int32Array(1);
const nTmp = new Float64Array(3);
const sup = new Float64Array(3);
const dirB = new Float64Array(3);

/** Sphere A vs sphere B. */
function sphereSphere(A: Convex, B: Convex, out: ManifoldBuilder): void {
  const spec = NP[NP_SPEC];
  const dx = B.p[0] - A.p[0], dy = B.p[1] - A.p[1], dz = B.p[2] - A.p[2];
  const d2 = dx * dx + dy * dy + dz * dz;
  const R = A.radius + B.radius;
  if (d2 > (R + spec) * (R + spec)) return;
  const d = Math.sqrt(d2);
  let nx = 0, ny = 1, nz = 0;
  if (d > 0) { nx = dx / d; ny = dy / d; nz = dz / d; }
  const s = d - R;
  out.n[0] = nx; out.n[1] = ny; out.n[2] = nz;
  const k = A.radius + 0.5 * s;
  { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = A.p[0] + nx * k; out.pts[3 * k_ + 1] = A.p[1] + ny * k; out.pts[3 * k_ + 2] = A.p[2] + nz * k; out.sep[k_] = s; out.ids[k_] = 0; } };
}

/** Point (centre of sphere A) against the capsule segment of B. */
function sphereCapsule(A: Convex, B: Convex, out: ManifoldBuilder): void {
  const spec = NP[NP_SPEC];
  const m = B.m, h = B.hy;
  // Capsule axis is local +Y: world axis = column 1.
  const ax = m[1], ay = m[4], az = m[7];
  const cx = A.p[0] - B.p[0], cy = A.p[1] - B.p[1], cz = A.p[2] - B.p[2];
  let t = cx * ax + cy * ay + cz * az;
  if (t > h) t = h; else if (t < -h) t = -h;
  const qx = B.p[0] + ax * t, qy = B.p[1] + ay * t, qz = B.p[2] + az * t;
  const dx = qx - A.p[0], dy = qy - A.p[1], dz = qz - A.p[2];
  const d2 = dx * dx + dy * dy + dz * dz;
  const R = A.radius + B.radius;
  if (d2 > (R + spec) * (R + spec)) return;
  const d = Math.sqrt(d2);
  let nx = 0, ny = 1, nz = 0;
  if (d > 0) { nx = dx / d; ny = dy / d; nz = dz / d; }
  else {
    // Centre on the axis: any direction perpendicular to it.
    nx = ay; ny = -ax; nz = 0;
    let l = Math.sqrt(nx * nx + ny * ny);
    if (l < 1e-9) { nx = 0; ny = az; nz = -ay; l = Math.sqrt(ny * ny + nz * nz); }
    nx /= l; ny /= l; nz /= l;
  }
  const s = d - R;
  out.n[0] = nx; out.n[1] = ny; out.n[2] = nz;
  const k = A.radius + 0.5 * s;
  { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = A.p[0] + nx * k; out.pts[3 * k_ + 1] = A.p[1] + ny * k; out.pts[3 * k_ + 2] = A.p[2] + nz * k; out.sep[k_] = s; out.ids[k_] = 0; } };
}

/** Sphere A against (rounded) box B, exact. */
function sphereBox(A: Convex, B: Convex, out: ManifoldBuilder): void {
  const spec = NP[NP_SPEC];
  const m = B.m;
  const wx = A.p[0] - B.p[0], wy = A.p[1] - B.p[1], wz = A.p[2] - B.p[2];
  const lx = m[0] * wx + m[3] * wy + m[6] * wz;
  const ly = m[1] * wx + m[4] * wy + m[7] * wz;
  const lz = m[2] * wx + m[5] * wy + m[8] * wz;
  const hx = B.hx, hy = B.hy, hz = B.hz;
  const R = A.radius + B.radius;
  const inside = lx <= hx && lx >= -hx && ly <= hy && ly >= -hy && lz <= hz && lz >= -hz;
  let nlx: number, nly: number, nlz: number, s: number, qx: number, qy: number, qz: number, id: number;
  if (!inside) {
    qx = lx > hx ? hx : lx < -hx ? -hx : lx;
    qy = ly > hy ? hy : ly < -hy ? -hy : ly;
    qz = lz > hz ? hz : lz < -hz ? -hz : lz;
    const dx = qx - lx, dy = qy - ly, dz = qz - lz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > R + spec) return;
    nlx = dx / d; nly = dy / d; nlz = dz / d;
    s = d - R;
    id = 1;
  } else {
    // Push out through the nearest face.
    const px = hx - (lx < 0 ? -lx : lx), py = hy - (ly < 0 ? -ly : ly), pz = hz - (lz < 0 ? -lz : lz);
    nlx = 0; nly = 0; nlz = 0;
    qx = lx; qy = ly; qz = lz;
    if (px <= py && px <= pz) { nlx = lx >= 0 ? -1 : 1; qx = lx >= 0 ? hx : -hx; s = -px - R; }
    else if (py <= pz) { nly = ly >= 0 ? -1 : 1; qy = ly >= 0 ? hy : -hy; s = -py - R; }
    else { nlz = lz >= 0 ? -1 : 1; qz = lz >= 0 ? hz : -hz; s = -pz - R; }
    id = 2;
  }
  const nx = m[0] * nlx + m[1] * nly + m[2] * nlz;
  const ny = m[3] * nlx + m[4] * nly + m[5] * nlz;
  const nz = m[6] * nlx + m[7] * nly + m[8] * nlz;
  out.n[0] = nx; out.n[1] = ny; out.n[2] = nz;
  const k = A.radius + 0.5 * s;
  { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = A.p[0] + nx * k; out.pts[3 * k_ + 1] = A.p[1] + ny * k; out.pts[3 * k_ + 2] = A.p[2] + nz * k; out.sep[k_] = s; out.ids[k_] = id; } };
  void qx; void qy; void qz;
}

/** Sphere A against (rounded) cylinder B, exact. */
function sphereCylinder(A: Convex, B: Convex, out: ManifoldBuilder): void {
  const spec = NP[NP_SPEC];
  const m = B.m;
  const wx = A.p[0] - B.p[0], wy = A.p[1] - B.p[1], wz = A.p[2] - B.p[2];
  const lx = m[0] * wx + m[3] * wy + m[6] * wz;
  const ly = m[1] * wx + m[4] * wy + m[7] * wz;
  const lz = m[2] * wx + m[5] * wy + m[8] * wz;
  const rc = B.hx, hc = B.hy;
  const R = A.radius + B.radius;
  const rho = Math.sqrt(lx * lx + lz * lz);
  let nlx = 0, nly = 0, nlz = 0, s: number;
  if (rho <= rc && ly <= hc && ly >= -hc) {
    const pc = hc - (ly < 0 ? -ly : ly), ps = rc - rho;
    if (pc <= ps || rho === 0) { nly = ly >= 0 ? -1 : 1; s = -pc - R; }
    else { nlx = -lx / rho; nlz = -lz / rho; s = -ps - R; }
  } else {
    let qx = lx, qz = lz;
    if (rho > rc) { const k = rc / rho; qx = lx * k; qz = lz * k; }
    const qy = ly > hc ? hc : ly < -hc ? -hc : ly;
    const dx = qx - lx, dy = qy - ly, dz = qz - lz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > R + spec) return;
    nlx = dx / d; nly = dy / d; nlz = dz / d;
    s = d - R;
  }
  const nx = m[0] * nlx + m[1] * nly + m[2] * nlz;
  const ny = m[3] * nlx + m[4] * nly + m[5] * nlz;
  const nz = m[6] * nlx + m[7] * nly + m[8] * nlz;
  out.n[0] = nx; out.n[1] = ny; out.n[2] = nz;
  const k = A.radius + 0.5 * s;
  { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = A.p[0] + nx * k; out.pts[3 * k_ + 1] = A.p[1] + ny * k; out.pts[3 * k_ + 2] = A.p[2] + nz * k; out.sep[k_] = s; out.ids[k_] = 3; } };
}

/** Any convex A against the half-space of plane B (n·x ≤ d in world space). */
function convexPlane(A: Convex, B: Convex, out: ManifoldBuilder): void {
  const spec = NP[NP_SPEC];
  // B's plane is local +Y through its origin after world transform: see planeWorld().
  const pnx = B.triN[0], pny = B.triN[1], pnz = B.triN[2], pd = B.hx;
  sup[0] = -pnx; sup[1] = -pny; sup[2] = -pnz;
  const k = supportingFace(A, sup, 0, face, faceIds, faceId);
  const r = A.radius;
  out.n[0] = -pnx; out.n[1] = -pny; out.n[2] = -pnz;
  const fbase = (faceId[0] + 1) * 1e4;
  for (let i = 0; i < k; i++) {
    const vx = face[3 * i] - pnx * r, vy = face[3 * i + 1] - pny * r, vz = face[3 * i + 2] - pnz * r;
    const s = pnx * vx + pny * vy + pnz * vz - pd;
    if (s > spec) continue;
    { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = vx - 0.5 * s * pnx; out.pts[3 * k_ + 1] = vy - 0.5 * s * pny; out.pts[3 * k_ + 2] = vz - 0.5 * s * pnz; out.sep[k_] = s; out.ids[k_] = fbase + faceIds[i]; } };
  }
  reduceManifold(out);
}

/** Closest points between segments p1–q1 and p2–q2 (Ericson §5.1.9); returns s, t in segScratch. */
const segST = new Float64Array(2);
/** Inputs: p1 (0..2), d1 (3..5), p2 (6..8), d2 (9..11). */
const SEG = new Float64Array(12);
function closestSegments(): void {
  const p1x = SEG[0], p1y = SEG[1], p1z = SEG[2], d1x = SEG[3], d1y = SEG[4], d1z = SEG[5];
  const p2x = SEG[6], p2y = SEG[7], p2z = SEG[8], d2x = SEG[9], d2y = SEG[10], d2z = SEG[11];
  const rx = p1x - p2x, ry = p1y - p2y, rz = p1z - p2z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  let s = 0, t = 0;
  if (a <= 1e-30 && e <= 1e-30) { segST[0] = 0; segST[1] = 0; return; }
  if (a <= 1e-30) { s = 0; t = f / e; t = t < 0 ? 0 : t > 1 ? 1 : t; }
  else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-30) { t = 0; s = -c / a; s = s < 0 ? 0 : s > 1 ? 1 : s; }
    else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      s = denom > 1e-14 * a * e ? (b * f - c * e) / denom : 0;
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = -c / a; s = s < 0 ? 0 : s > 1 ? 1 : s; }
      else if (t > 1) { t = 1; s = (b - c) / a; s = s < 0 ? 0 : s > 1 ? 1 : s; }
    }
  }
  segST[0] = s; segST[1] = t;
}

const segA = new Float64Array(6);
const segB = new Float64Array(6);

function capsuleCapsule(A: Convex, B: Convex, out: ManifoldBuilder): void {
  const spec = NP[NP_SPEC];
  const ma = A.m, mb = B.m;
  const ax = ma[1] * A.hy, ay = ma[4] * A.hy, az = ma[7] * A.hy;
  const bx = mb[1] * B.hy, by = mb[4] * B.hy, bz = mb[7] * B.hy;
  const p1x = A.p[0] - ax, p1y = A.p[1] - ay, p1z = A.p[2] - az;
  const p2x = B.p[0] - bx, p2y = B.p[1] - by, p2z = B.p[2] - bz;
  { SEG[0] = p1x; SEG[1] = p1y; SEG[2] = p1z; SEG[3] = 2 * ax; SEG[4] = 2 * ay; SEG[5] = 2 * az; SEG[6] = p2x; SEG[7] = p2y; SEG[8] = p2z; SEG[9] = 2 * bx; SEG[10] = 2 * by; SEG[11] = 2 * bz; } closestSegments();
  const s = segST[0], t = segST[1];
  const cax = p1x + 2 * ax * s, cay = p1y + 2 * ay * s, caz = p1z + 2 * az * s;
  const cbx = p2x + 2 * bx * t, cby = p2y + 2 * by * t, cbz = p2z + 2 * bz * t;
  const dx = cbx - cax, dy = cby - cay, dz = cbz - caz;
  const d2 = dx * dx + dy * dy + dz * dz;
  const R = A.radius + B.radius;
  if (d2 > (R + spec) * (R + spec)) return;
  const d = Math.sqrt(d2);
  let nx: number, ny: number, nz: number;
  if (d > 1e-12) { nx = dx / d; ny = dy / d; nz = dz / d; }
  else {
    // Crossing axes: normal from the axis cross product, else any perpendicular.
    nx = ay * bz - az * by; ny = az * bx - ax * bz; nz = ax * by - ay * bx;
    let l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (l < 1e-12) { nx = ay; ny = -ax; nz = 0; l = Math.sqrt(nx * nx + ny * ny); if (l < 1e-12) { nx = 0; ny = az; nz = -ay; l = Math.sqrt(ny * ny + nz * nz); } }
    if (!(l > 0)) { nx = 0; ny = 1; nz = 0; l = 1; }
    nx /= l; ny /= l; nz /= l;
  }
  const sep = d - R;
  nTmp[0] = nx; nTmp[1] = ny; nTmp[2] = nz;
  out.n[0] = nx; out.n[1] = ny; out.n[2] = nz;
  // Parallel overlapping capsules lie on a line: two points.
  const la = A.hy, lb = B.hy;
  if (la > 0 && lb > 0) {
    const c = (ax * bx + ay * by + az * bz) / (la * lb);
    if (c > 0.98 || c < -0.98) {
      segA[0] = p1x + nx * A.radius; segA[1] = p1y + ny * A.radius; segA[2] = p1z + nz * A.radius;
      segA[3] = A.p[0] + ax + nx * A.radius; segA[4] = A.p[1] + ay + ny * A.radius; segA[5] = A.p[2] + az + nz * A.radius;
      segB[0] = p2x - nx * B.radius; segB[1] = p2y - ny * B.radius; segB[2] = p2z - nz * B.radius;
      segB[3] = B.p[0] + bx - nx * B.radius; segB[4] = B.p[1] + by - ny * B.radius; segB[5] = B.p[2] + bz - nz * B.radius;
      const before = out.count;
      buildSegments(out, nTmp);
      if (out.count > before) return;
    }
  }
  const k = A.radius + 0.5 * sep;
  { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = cax + nx * k; out.pts[3 * k_ + 1] = cay + ny * k; out.pts[3 * k_ + 2] = caz + nz * k; out.sep[k_] = sep; out.ids[k_] = 0; } };
}

function buildSegments(out: ManifoldBuilder, n: Float64Array): void {
  const spec = NP[NP_SPEC];
  // Clip B's segment to A's extent along A's axis.
  const ax = segA[0], ay = segA[1], az = segA[2];
  let ux = segA[3] - ax, uy = segA[4] - ay, uz = segA[5] - az;
  const la = Math.sqrt(ux * ux + uy * uy + uz * uz);
  ux /= la; uy /= la; uz /= la;
  const t0 = (segB[0] - ax) * ux + (segB[1] - ay) * uy + (segB[2] - az) * uz;
  const t1 = (segB[3] - ax) * ux + (segB[4] - ay) * uy + (segB[5] - az) * uz;
  const lo = Math.max(0, Math.min(t0, t1)), hi = Math.min(la, Math.max(t0, t1));
  if (lo >= hi) return;
  for (let e = 0; e < 2; e++) {
    const t = e === 0 ? lo : hi;
    const f = (t - t0) / (t1 - t0);
    const bx = segB[0] + (segB[3] - segB[0]) * f, by = segB[1] + (segB[4] - segB[1]) * f, bz = segB[2] + (segB[5] - segB[2]) * f;
    const qx = ax + ux * t, qy = ay + uy * t, qz = az + uz * t;
    const s = (bx - qx) * n[0] + (by - qy) * n[1] + (bz - qz) * n[2];
    if (s > spec) continue;
    { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = (bx + qx) * 0.5; out.pts[3 * k_ + 1] = (by + qy) * 0.5; out.pts[3 * k_ + 2] = (bz + qz) * 0.5; out.sep[k_] = s; out.ids[k_] = 10 + e; } };
  }
}

// ---- box–box SAT ------------------------------------------------------------

const Rm = new Float64Array(9);
const AR = new Float64Array(9);

/**
 * Oriented boxes: 3 + 3 face axes and 9 edge axes (Gottschalk's OBB test),
 * face axes preferred unless an edge axis separates clearly more. Face
 * contacts clip the incident face against the reference face.
 */
function boxBox(A: Convex, B: Convex, cache: Float64Array, co: number, out: ManifoldBuilder): void {
  const spec = NP[NP_SPEC], faceTol = NP[NP_FACE_TOL];
  const ma = A.m, mb = B.m;
  const a0 = A.hx, a1 = A.hy, a2 = A.hz, b0 = B.hx, b1 = B.hy, b2 = B.hz;
  const R = A.radius + B.radius;
  const limit = R + spec;
  // R_ij = A_i · B_j with A_i = column i of ma.
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    const v = ma[i] * mb[j] + ma[3 + i] * mb[3 + j] + ma[6 + i] * mb[6 + j];
    Rm[3 * i + j] = v;
    AR[3 * i + j] = (v < 0 ? -v : v) + 1e-12;
  }
  const dx = B.p[0] - A.p[0], dy = B.p[1] - A.p[1], dz = B.p[2] - A.p[2];
  const t0 = ma[0] * dx + ma[3] * dy + ma[6] * dz;
  const t1 = ma[1] * dx + ma[4] * dy + ma[7] * dz;
  const t2 = ma[2] * dx + ma[5] * dy + ma[8] * dz;
  const ha0 = a0, ha1 = a1, ha2 = a2;
  // Face axes of A.
  let bestA = -Infinity, axisA = 0;
  for (let i = 0; i < 3; i++) {
    const t = i === 0 ? t0 : i === 1 ? t1 : t2;
    const ra = i === 0 ? ha0 : i === 1 ? ha1 : ha2;
    const rb = b0 * AR[3 * i] + b1 * AR[3 * i + 1] + b2 * AR[3 * i + 2];
    const s = (t < 0 ? -t : t) - ra - rb;
    if (s > limit) { cache[co + 3] = 10 + i; return; }
    if (s > bestA) { bestA = s; axisA = i; }
  }
  let bestB = -Infinity, axisB = 0;
  for (let j = 0; j < 3; j++) {
    const t = t0 * Rm[j] + t1 * Rm[3 + j] + t2 * Rm[6 + j];
    const ra = ha0 * AR[j] + ha1 * AR[3 + j] + ha2 * AR[6 + j];
    const rb = j === 0 ? b0 : j === 1 ? b1 : b2;
    const s = (t < 0 ? -t : t) - ra - rb;
    if (s > limit) { cache[co + 3] = 13 + j; return; }
    if (s > bestB) { bestB = s; axisB = j; }
  }
  // Edge axes A_i × B_j (in A's frame).
  let bestE = -Infinity, ei = -1, ej = -1, enx = 0, eny = 0, enz = 0;
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    // L = e_i × col_j(R)
    let lx: number, ly: number, lz: number;
    const r0 = Rm[j], r1 = Rm[3 + j], r2 = Rm[6 + j];
    if (i === 0) { lx = 0; ly = -r2; lz = r1; }
    else if (i === 1) { lx = r2; ly = 0; lz = -r0; }
    else { lx = -r1; ly = r0; lz = 0; }
    const ll = lx * lx + ly * ly + lz * lz;
    if (ll < 1e-10) continue;
    const l = Math.sqrt(ll);
    const t = t0 * lx + t1 * ly + t2 * lz;
    const ra = ha0 * (lx < 0 ? -lx : lx) + ha1 * (ly < 0 ? -ly : ly) + ha2 * (lz < 0 ? -lz : lz);
    // |L · B_k| in A's frame = |Σ_m L_m R_mk|
    let rb = 0;
    for (let k = 0; k < 3; k++) {
      const v = lx * Rm[k] + ly * Rm[3 + k] + lz * Rm[6 + k];
      rb += (k === 0 ? b0 : k === 1 ? b1 : b2) * (v < 0 ? -v : v);
    }
    const s = ((t < 0 ? -t : t) - ra - rb) / l;
    if (s > limit) { cache[co + 3] = 16 + 3 * i + j; return; }
    if (s > bestE) {
      bestE = s; ei = i; ej = j;
      const sg = t < 0 ? -1 / l : 1 / l;
      enx = lx * sg; eny = ly * sg; enz = lz * sg;
    }
  }
  const last = cache[co + 3];
  // Face A unless face B is clearly better (hysteresis towards last step's choice).
  const useB = last === 2 ? bestB > bestA - faceTol : bestB > bestA + faceTol;
  const faceBest = useB ? bestB : bestA;
  // An edge axis wins only when clearly better and not nearly parallel to the
  // chosen face normal: two almost parallel faces with a slight tilt give an
  // edge–edge axis a little better than either face, which would reduce a
  // resting face contact to one point.
  let edgeWins = ei >= 0 && bestE > faceBest + faceTol + 0.05 * (faceBest < 0 ? -faceBest : 0);
  if (edgeWins) {
    // Edge normal in A's frame vs the face normal: A's axis or B's axis.
    const c = useB ? enx * Rm[axisB] + eny * Rm[3 + axisB] + enz * Rm[6 + axisB] : (axisA === 0 ? enx : axisA === 1 ? eny : enz);
    if (c > 0.98 || c < -0.98) edgeWins = false;
  }
  if (edgeWins) {
    // Edge–edge: closest points of the two supporting edges.
    const nx = ma[0] * enx + ma[1] * eny + ma[2] * enz;
    const ny = ma[3] * enx + ma[4] * eny + ma[5] * enz;
    const nz = ma[6] * enx + ma[7] * eny + ma[8] * enz;
    out.n[0] = nx; out.n[1] = ny; out.n[2] = nz;
    // A's edge along A_ei at the support of A in +n.
    let pax = A.p[0], pay = A.p[1], paz = A.p[2];
    for (let k = 0; k < 3; k++) {
      if (k === ei) continue;
      const ak = ma[k] * nx + ma[3 + k] * ny + ma[6 + k] * nz;
      const h = (k === 0 ? a0 : k === 1 ? a1 : a2) * (ak >= 0 ? 1 : -1);
      pax += ma[k] * h; pay += ma[3 + k] * h; paz += ma[6 + k] * h;
    }
    let pbx = B.p[0], pby = B.p[1], pbz = B.p[2];
    for (let k = 0; k < 3; k++) {
      if (k === ej) continue;
      const bk = mb[k] * nx + mb[3 + k] * ny + mb[6 + k] * nz;
      const h = (k === 0 ? b0 : k === 1 ? b1 : b2) * (bk >= 0 ? -1 : 1);
      pbx += mb[k] * h; pby += mb[3 + k] * h; pbz += mb[6 + k] * h;
    }
    const ea = ei === 0 ? a0 : ei === 1 ? a1 : a2, eb = ej === 0 ? b0 : ej === 1 ? b1 : b2;
    const uax = ma[ei], uay = ma[3 + ei], uaz = ma[6 + ei];
    const ubx = mb[ej], uby = mb[3 + ej], ubz = mb[6 + ej];
    { SEG[0] = pax - uax * ea; SEG[1] = pay - uay * ea; SEG[2] = paz - uaz * ea; SEG[3] = 2 * ea * uax; SEG[4] = 2 * ea * uay; SEG[5] = 2 * ea * uaz; SEG[6] = pbx - ubx * eb; SEG[7] = pby - uby * eb; SEG[8] = pbz - ubz * eb; SEG[9] = 2 * eb * ubx; SEG[10] = 2 * eb * uby; SEG[11] = 2 * eb * ubz; } closestSegments();
    const s = segST[0], t = segST[1];
    const qax = pax + uax * ea * (2 * s - 1), qay = pay + uay * ea * (2 * s - 1), qaz = paz + uaz * ea * (2 * s - 1);
    const qbx = pbx + ubx * eb * (2 * t - 1), qby = pby + uby * eb * (2 * t - 1), qbz = pbz + ubz * eb * (2 * t - 1);
    const sep = bestE - R;
    const sx = qax + nx * A.radius, sy = qay + ny * A.radius, sz = qaz + nz * A.radius;
    const ex = qbx - nx * B.radius, ey = qby - ny * B.radius, ez = qbz - nz * B.radius;
    cache[co + 3] = 3;
    if (sep > spec) return;
    { const k_ = out.next(); if (k_ >= 0) { out.pts[3 * k_] = 0.5 * (sx + ex); out.pts[3 * k_ + 1] = 0.5 * (sy + ey); out.pts[3 * k_ + 2] = 0.5 * (sz + ez); out.sep[k_] = sep; out.ids[k_] = 5e8 + ei * 3 + ej; } };
    return;
  }
  let nx: number, ny: number, nz: number, sep: number;
  if (!useB) {
    const t = axisA === 0 ? t0 : axisA === 1 ? t1 : t2;
    const sg = t >= 0 ? 1 : -1;
    nx = ma[axisA] * sg; ny = ma[3 + axisA] * sg; nz = ma[6 + axisA] * sg;
    sep = bestA - R;
    cache[co + 3] = 1;
  } else {
    const t = t0 * Rm[axisB] + t1 * Rm[3 + axisB] + t2 * Rm[6 + axisB];
    const sg = t >= 0 ? 1 : -1;
    nx = mb[axisB] * sg; ny = mb[3 + axisB] * sg; nz = mb[6 + axisB] * sg;
    sep = bestB - R;
    cache[co + 3] = 2;
  }
  if (sep > spec) return;
  if (sep > 0) {
    // Separated (speculative): GJK gives the exact closest features, which a
    // face manifold can miss when a corner overhangs an edge.
    collideConvex(A, B, cache, co, out);
    reduceManifold(out);
    return;
  }
  nTmp[0] = nx; nTmp[1] = ny; nTmp[2] = nz;
  // Fallback point when clipping finds nothing: B's deepest vertex.
  dirB[0] = -nx; dirB[1] = -ny; dirB[2] = -nz;
  support(B, dirB, 0, sup, 0);
  const k = B.radius + 0.5 * sep;
  BF[BF_SEP] = sep; BF[BF_PX] = sup[0] - nx * k; BF[BF_PY] = sup[1] - ny * k; BF[BF_PZ] = sup[2] - nz * k; BF[BF_WSEP] = sep;
  buildFromFeatures(A, B, nTmp, useB ? 2 : 1, out, false);
  reduceManifold(out);
}

/**
 * Collides two convex proxies (or a convex and a plane). typeA ≤ typeB.
 * Writes into `out` (already reset); `cache` holds 4 numbers per contact.
 * NP holds the speculative distance, face tolerance and feature id base.
 */
// ---- cylinder cap on cylinder cap -------------------------------------------

/** Lens support points in reference-plane coordinates (u, v) and their kind. */
const LP = new Float64Array(8);
const LK = new Int32Array(4);
const LDIR = new Float64Array([1, 0, -1, 0, 0, 1, 0, -1]);
/**
 * Largest angle between the axes handled as a cap-on-cap contact: pairs
 * start using it below 70° and keep it up to 75°, so a disc leaning at the
 * limit does not switch routines (and normals) every step.
 */
const CAP_ENTER = 0.3420201433256687, CAP_EXIT = 0.25881904510252074;

/**
 * Two cylinders with nearly parallel axes touching cap to cap: the contact
 * region is the intersection of the two discs. Its four extreme points (in
 * the reference cap's plane, along the direction in which the incident cap
 * descends and the perpendicular) become the manifold, with the gap between
 * the cap planes at each. The reference is the disc whose face the other's
 * rim rests on. Returns false when the pair is not in this configuration
 * (axes too far apart, rim against rim, or side against side), so the
 * general routine takes it.
 */
function capOnCap(A: Convex, B: Convex, cache: Float64Array, co: number, out: ManifoldBuilder): boolean {
  const ma = A.m, mb = B.m;
  const ax = ma[1], ay = ma[4], az = ma[7];
  const bx = mb[1], by = mb[4], bz = mb[7];
  const dot = ax * bx + ay * by + az * bz;
  const last = cache[co + 3];
  const limit = last === 4 || last === 5 ? CAP_EXIT : CAP_ENTER;
  if (dot < limit && dot > -limit) return false;
  const dx = B.p[0] - A.p[0], dy = B.p[1] - A.p[1], dz = B.p[2] - A.p[2];
  // Try A as the reference first, or the one that won last time.
  const firstB = last === 5;
  for (let attempt = 0; attempt < 2; attempt++) {
    const refB = (attempt === 0) === firstB;
    DOFF[3] = attempt; // the second try keeps its reference
    const sg = refB ? -1 : 1;
    DOFF[0] = sg * dx; DOFF[1] = sg * dy; DOFF[2] = sg * dz;
    const r = capOnCapRef(refB ? B : A, refB ? A : B, out);
    if (r === 0) return false;
    if (r === 1 || attempt === 1) {
      if (refB) { out.n[0] = -out.n[0]; out.n[1] = -out.n[1]; out.n[2] = -out.n[2]; }
      cache[co] = out.n[0]; cache[co + 1] = out.n[1]; cache[co + 2] = out.n[2]; cache[co + 3] = refB ? 5 : 4;
      return true;
    }
    // r === 2: the other disc's face takes the rim; try it as the reference.
    out.reset();
  }
  return true;
}

/** Offset from reference R to incident I (0..2) and the attempt number (3); an array, not arguments, so no doubles are boxed. */
const DOFF = new Float64Array(4);


/**
 * Cap-on-cap manifold with R's cap as the reference face (normal from R to
 * I). Returns 0: not a cap-on-cap contact; 1: done; 2: the deepest point is
 * R's rim inside I's disc, so I's face should be the reference.
 */
function capOnCapRef(R: Convex, I: Convex, out: ManifoldBuilder): number {
  const spec = NP[NP_SPEC];
  const mr = R.m, mi = I.m;
  const dx = DOFF[0], dy = DOFF[1], dz = DOFF[2];
  // Reference cap: the one facing I.
  let nx = mr[1], ny = mr[4], nz = mr[7];
  if (nx * dx + ny * dy + nz * dz < 0) { nx = -nx; ny = -ny; nz = -nz; }
  const hr = R.hy, rr = R.hx, hi = I.hy, ri = I.hx, rad = R.radius + I.radius;
  const crx = R.p[0] + nx * hr, cry = R.p[1] + ny * hr, crz = R.p[2] + nz * hr;
  // Incident cap: the one facing R (outward normal against n).
  let mx = mi[1], my = mi[4], mz = mi[7];
  if (mx * nx + my * ny + mz * nz > 0) { mx = -mx; my = -my; mz = -mz; }
  const cix = I.p[0] + mx * hi, ciy = I.p[1] + my * hi, ciz = I.p[2] + mz * hi;
  const mn = mx * nx + my * ny + mz * nz; // ≈ −1
  // Frame in the reference plane: u along the incident cap's descent, blended
  // with R's local x axis so it stays defined (and continuous) when parallel.
  const tx = mx - mn * nx, ty = my - mn * ny, tz = mz - mn * nz;
  const rxx = mr[0], rxy = mr[3], rxz = mr[6];
  let ux = -tx + 0.002 * rxx, uy = -ty + 0.002 * rxy, uz = -tz + 0.002 * rxz;
  const un = ux * nx + uy * ny + uz * nz;
  ux -= un * nx; uy -= un * ny; uz -= un * nz;
  let ul = Math.sqrt(ux * ux + uy * uy + uz * uz);
  if (!(ul > 1e-12)) { ux = rxx; uy = rxy; uz = rxz; ul = 1; }
  ux /= ul; uy /= ul; uz /= ul;
  const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
  // Incident disc centre in reference-plane coordinates.
  const ox = cix - crx, oy = ciy - cry, oz = ciz - crz;
  const ex = ox * ux + oy * uy + oz * uz, ey = ox * vx + oy * vy + oz * vz;
  const e2 = ex * ex + ey * ey, d = Math.sqrt(e2);
  if (d >= rr + ri) return 0;
  // Side against side: deeper sideways than through the caps.
  const axial = -(ox * nx + oy * ny + oz * nz) + rad;
  if (axial > 0 && axial > rr + ri - d) return 0;
  // Extreme points of the lens in ±u, ±v. The incident disc, seen along n,
  // is an ellipse: ri·|cos tilt| along u (the tilt direction) and ri along v.
  const rr2 = rr * rr, ri2 = ri * ri;
  const cu = mn < 0 ? -mn : mn;
  const ai = ri * cu;
  for (let k = 0; k < 4; k++) {
    const wx = LDIR[2 * k], wy = LDIR[2 * k + 1];
    let px = rr * wx, py = rr * wy, kind = 1;
    const qx = (px - ex) / ai, qy = (py - ey) / ri;
    if (qx * qx + qy * qy > 1 + 1e-12) {
      px = ex + ai * wx; py = ey + ri * wy; kind = 2;
      if (px * px + py * py > rr2 * (1 + 1e-12)) {
        // A corner where the two circles cross.
        kind = 3;
        const x0 = (e2 + rr2 - ri2) / (2 * d);
        const hh = rr2 - x0 * x0;
        const h = hh > 0 ? Math.sqrt(hh) : 0;
        const fx = ex / d, fy = ey / d;
        const c1x = x0 * fx - h * fy, c1y = x0 * fy + h * fx;
        const c2x = x0 * fx + h * fy, c2y = x0 * fy - h * fx;
        if (c1x * wx + c1y * wy >= c2x * wx + c2y * wy) { px = c1x; py = c1y; } else { px = c2x; py = c2y; }
        // The crossing was found for the circle; squeeze it into the ellipse.
        px = ex + (px - ex) * cu;
      }
    }
    LP[2 * k] = px; LP[2 * k + 1] = py; LK[k] = kind;
  }
  // The deepest point (along +u) on R's own rim inside I's disc means R's rim
  // presses into I's face: I's face is the better reference.
  const tl2 = tx * tx + ty * ty + tz * tz;
  if (DOFF[3] === 0 && LK[0] === 1 && tl2 > 1e-6 && e2 > 1e-12) return 2;
  // The deepest point must be a face point: rim against rim (a corner of the
  // lens) and deep or sideways overlaps are left to the general routine.
  if (LK[0] === 3) return 0;
  {
    const pu = LP[0], pv = LP[1];
    const xx = crx + pu * ux + pv * vx, xy = cry + pu * uy + pv * vy, xz = crz + pu * uz + pv * vz;
    const depth = rad - (mx * (cix - xx) + my * (ciy - xy) + mz * (ciz - xz)) / mn;
    const hmin = hr < hi ? hr : hi;
    if (depth > 0) {
      if (depth > hmin) return 0;
    } else if (-depth > hmin) {
      // Far apart: the closest direction need not be the cap normal.
      return 0;
    }
  }
  out.n[0] = nx; out.n[1] = ny; out.n[2] = nz;
  const idBase = NP[NP_ID_BASE];
  for (let k = 0; k < 4; k++) {
    const pu = LP[2 * k], pv = LP[2 * k + 1];
    // Skip duplicates (lens corners shared by two directions).
    let dup = false;
    for (let j = 0; j < k; j++) { const qx = LP[2 * j] - pu, qy = LP[2 * j + 1] - pv; if (qx * qx + qy * qy < 1e-12 * rr2) { dup = true; break; } }
    if (dup) continue;
    const xx = crx + pu * ux + pv * vx, xy = cry + pu * uy + pv * vy, xz = crz + pu * uz + pv * vz;
    // Gap from the reference plane to the incident cap plane along n.
    const t = (mx * (cix - xx) + my * (ciy - xy) + mz * (ciz - xz)) / mn;
    const sep = t - rad;
    if (sep > spec) continue;
    const j = out.next();
    if (j < 0) break;
    const hm = R.radius + 0.5 * sep;
    out.pts[3 * j] = xx + nx * hm; out.pts[3 * j + 1] = xy + ny * hm; out.pts[3 * j + 2] = xz + nz * hm;
    out.sep[j] = sep;
    out.ids[j] = idBase + 7e8 + k;
  }
  return 1;
}

export function collideConvexPair(A: Convex, B: Convex, cache: Float64Array, co: number, out: ManifoldBuilder): void {
  const ta = A.type, tb = B.type;
  if (tb === SHAPE_PLANE) { convexPlane(A, B, out); return; }
  if (ta === SHAPE_SPHERE) {
    if (tb === SHAPE_SPHERE) { sphereSphere(A, B, out); return; }
    if (tb === SHAPE_CAPSULE) { sphereCapsule(A, B, out); return; }
    if (tb === SHAPE_BOX) { sphereBox(A, B, out); return; }
    if (tb === SHAPE_CYLINDER) { sphereCylinder(A, B, out); return; }
  } else if (ta === SHAPE_CAPSULE && tb === SHAPE_CAPSULE) {
    capsuleCapsule(A, B, out); return;
  } else if (ta === SHAPE_CYLINDER && tb === SHAPE_CYLINDER) {
    if (capOnCap(A, B, cache, co, out)) return;
    out.reset();
  } else if (ta === SHAPE_BOX && tb === SHAPE_BOX && A.radius === 0 && B.radius === 0) {
    // Rounded boxes go through GJK: SAT on the cores misses corner–corner directions.
    boxBox(A, B, cache, co, out); return;
  }
  collideConvex(A, B, cache, co, out);
  reduceManifold(out);
}

