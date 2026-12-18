// Shape casts and closest points against the triangles of a mesh or heightfield collider.
//
// A cast walks the mesh hierarchy front to back along the sweep, or a heightfield in slices along it, and cuts every
// box the probe cannot reach before the best hit so far: no fixed candidate buffer, so a long sweep over a dense mesh
// misses nothing. Each triangle is swept by conservative advancement on GJK distances, as the convex colliders are.
//
// Triangles are one-sided as for the contacts (mesh-collide.ts): a triangle whose plane has the probe's start centre
// behind it, or that the probe first touches from its side or back, does not stop it. A hit on a triangle's interior
// or on an inactive edge (flat or concave seam; every edge of a heightfield) reports the face normal when the face
// opposes the motion, so a probe sliding over a seam does not catch on it. A probe whose core starts inside a triangle
// gets the face normal, the way out.
//
// Closest points are two-sided: a surface of triangles has no inside.

import { Convex } from './convex.ts';
import { gjk, GjkResult } from './gjk.ts';
import type { HeightfieldData } from './heightfield.ts';
import { heightfieldTriangle } from './heightfield.ts';
import type { MeshData } from './mesh.ts';
import { SHAPE_MESH, type Shape } from './shapes.ts';
import type { World } from './world.ts';

const tri = new Float64Array(9);
const triW = new Float64Array(9);
const proxy = new Convex();
const gr = new GjkResult();
const seed = new Float64Array(3);
/** The sweep in the collider's frame: box centre, direction, grown half extents, and the slab test's entry time. */
const L = new Float64Array(10);
/** Best hit so far: t, normal, point, starts inside (1), triangle (−1: none), normal · direction. */
const R = new Float64Array(10);
const nodes = new Int32Array(128);
const enters = new Float64Array(128);
/** Closest-point state: local query point, best squared distance, best local point, triangle, scratch point. */
const Q = new Float64Array(12);

/** Loads triangle t of shape s into tri (shape frame). */
function loadLocal(s: Shape, t: number): void {
  if (s.type === SHAPE_MESH) {
    const m = s.mesh!, V = m.vertices, I = m.indices;
    for (let k = 0; k < 3; k++) { const v = 3 * I[3 * t + k]; tri[3 * k] = V[v]; tri[3 * k + 1] = V[v + 1]; tri[3 * k + 2] = V[v + 2]; }
  } else heightfieldTriangle(s.heightfield!, t, tri, 0);
}

/** tri to world space for collider c, into triW. */
function toWorld(w: World, c: number): void {
  const C = w.colliders, P = C.worldPos, po = 3 * c, M = C.worldMat, mo = 9 * c;
  for (let k = 0; k < 3; k++) {
    const x = tri[3 * k], y = tri[3 * k + 1], z = tri[3 * k + 2];
    triW[3 * k] = M[mo] * x + M[mo + 1] * y + M[mo + 2] * z + P[po];
    triW[3 * k + 1] = M[mo + 3] * x + M[mo + 4] * y + M[mo + 5] * z + P[po + 1];
    triW[3 * k + 2] = M[mo + 6] * x + M[mo + 7] * y + M[mo + 8] * z + P[po + 2];
  }
}

/** True when the point lies on an active edge of triangle t (world corners in triW), by the contacts' rule. */
function onActiveEdge(flags: Uint8Array | null, t: number, p: Float64Array): boolean {
  if (flags === null) return false;
  const f = flags[t];
  if (f === 0) return false;
  const V = triW;
  const e0x = V[3] - V[0], e0y = V[4] - V[1], e0z = V[5] - V[2];
  const e1x = V[6] - V[0], e1y = V[7] - V[1], e1z = V[8] - V[2];
  const qx = p[0] - V[0], qy = p[1] - V[1], qz = p[2] - V[2];
  const d00 = e0x * e0x + e0y * e0y + e0z * e0z, d01 = e0x * e1x + e0y * e1y + e0z * e1z, d11 = e1x * e1x + e1y * e1y + e1z * e1z;
  const d20 = qx * e0x + qy * e0y + qz * e0z, d21 = qx * e1x + qy * e1y + qz * e1z;
  const den = d00 * d11 - d01 * d01;
  if (!(den > 0)) return false;
  const v = (d11 * d20 - d01 * d21) / den, wv = (d00 * d21 - d01 * d20) / den, u = 1 - v - wv;
  const eps = 0.02;
  return (wv < eps && (f & 1) !== 0) || (u < eps && (f & 2) !== 0) || (v < eps && (f & 4) !== 0);
}

/**
 * Sweeps the probe against triangle t of collider c and keeps the hit in R when it is the best so far.
 * A: start xyz, direction xyz, max distance, tolerance.
 */
function sweepTriangle(w: World, c: number, s: Shape, t: number, probe: Convex, A: Float64Array): void {
  loadLocal(s, t);
  toWorld(w, c);
  proxy.setTriangle(triW, 0, 3, 6, 0);
  const tn = proxy.triN, nx0 = tn[0], ny0 = tn[1], nz0 = tn[2];
  // A triangle of zero area has no face, and the contacts never touch it either.
  if (nx0 === 0 && ny0 === 0 && nz0 === 0) return;
  const sx = A[0], sy = A[1], sz = A[2], ux = A[3], uy = A[4], uz = A[5], tol = A[7];
  if ((sx - triW[0]) * nx0 + (sy - triW[1]) * ny0 + (sz - triW[2]) * nz0 < 0) return;
  const limit = R[8] >= 0 ? R[0] + 1e-9 : A[6];
  let time = 0;
  for (let it = 0; it < 64; it++) {
    probe.p[0] = sx + ux * time; probe.p[1] = sy + uy * time; probe.p[2] = sz + uz * time;
    seed[0] = proxy.p[0] - probe.p[0]; seed[1] = proxy.p[1] - probe.p[1]; seed[2] = proxy.p[2] - probe.p[2];
    gjk(probe, proxy, seed, 0, gr);
    const dist = gr.distance - probe.radius;
    if (dist <= tol) {
      const inside = time === 0 && dist < 0;
      const faceDotU = nx0 * ux + ny0 * uy + nz0 * uz;
      let nx = nx0, ny = ny0, nz = nz0;
      if (gr.distance > 0) {
        // gr.n points from the probe to the triangle.
        nx = -gr.n[0]; ny = -gr.n[1]; nz = -gr.n[2];
        const dn = nx * nx0 + ny * ny0 + nz * nz0;
        if (dn <= 1e-6) return;
        if (dn < 0.99999 && (inside || faceDotU < 0) && !onActiveEdge(s.type === SHAPE_MESH ? s.mesh!.edgeFlags : null, t, gr.pb)) {
          nx = nx0; ny = ny0; nz = nz0;
        }
      }
      const nu = nx * ux + ny * uy + nz * uz;
      if (time > A[6]) return;
      if (R[8] >= 0 && !(time < R[0] - 1e-9 || nu < R[9])) return;
      R[0] = time; R[1] = nx; R[2] = ny; R[3] = nz;
      R[4] = gr.pb[0]; R[5] = gr.pb[1]; R[6] = gr.pb[2];
      R[7] = inside ? 1 : 0; R[8] = t; R[9] = nu;
      return;
    }
    const closing = gr.n[0] * ux + gr.n[1] * uy + gr.n[2] * uz;
    if (closing <= 1e-9) return;
    time += dist / closing;
    if (time > limit) return;
  }
}

/** Entry time of the local sweep (L) into node box o of B grown by the probe's extents, up to `limit`; into L[9]. */
function enter(B: Float64Array, o: number, limit: number): void {
  let t0 = 0, t1 = limit;
  for (let k = 0; k < 3; k++) {
    const org = L[k], d = L[3 + k], e = L[6 + k];
    const lo = B[o + k] - e, hi = B[o + 3 + k] + e;
    if (d === 0) {
      if (org < lo || org > hi) { L[9] = Infinity; return; }
      continue;
    }
    let a = (lo - org) / d, b = (hi - org) / d;
    if (a > b) { const x = a; a = b; b = x; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
  }
  L[9] = t0 <= t1 ? t0 : Infinity;
}

/** The current cut: the best hit's time, or the sweep's length. */
function cut(A: Float64Array): number {
  return (R[8] >= 0 ? R[0] : A[6]) + A[7];
}

function sweepMesh(w: World, c: number, s: Shape, m: MeshData, probe: Convex, A: Float64Array): void {
  const B = m.nodeBox;
  enter(B, 0, cut(A));
  if (L[9] === Infinity) return;
  let sp = 0;
  nodes[0] = 0; enters[0] = L[9]; sp = 1;
  while (sp > 0) {
    sp--;
    const node = nodes[sp];
    if (enters[sp] > cut(A)) continue;
    const na = m.nodeA[node];
    if (na < 0) {
      const first = -1 - na, count = m.nodeB[node];
      for (let i = 0; i < count; i++) sweepTriangle(w, c, s, m.triOrder[first + i], probe, A);
      continue;
    }
    const nb = m.nodeB[node], limit = cut(A);
    enter(B, 6 * na, limit);
    const ta = L[9];
    enter(B, 6 * nb, limit);
    const tb = L[9];
    // The nearer child goes on top. The depth of a median-split tree stays far below the stack's size.
    if (ta <= tb) {
      if (tb !== Infinity) { nodes[sp] = nb; enters[sp] = tb; sp++; }
      if (ta !== Infinity) { nodes[sp] = na; enters[sp] = ta; sp++; }
    } else {
      if (ta !== Infinity) { nodes[sp] = na; enters[sp] = ta; sp++; }
      nodes[sp] = nb; enters[sp] = tb; sp++;
    }
  }
}

function sweepHeightfield(w: World, c: number, s: Shape, h: HeightfieldData, probe: Convex, A: Float64Array): void {
  const cw = h.cols - 1, rw = h.rows - 1, cx = h.cellX, cz = h.cellZ, H = h.heights, cols = h.cols;
  const ox = L[0], oy = L[1], oz = L[2], dx = L[3], dy = L[4], dz = L[5], ex = L[6], ey = L[7], ez = L[8];
  // Clip the sweep to the field's box grown by the probe.
  let t0 = 0, t1 = cut(A);
  for (let k = 0; k < 3; k++) {
    const org = L[k], d = L[3 + k], e = L[6 + k];
    const lo = (k === 0 ? 0 : k === 1 ? h.minHeight : 0) - e, hi = (k === 0 ? cw * cx : k === 1 ? h.maxHeight : rw * cz) + e;
    if (d === 0) { if (org < lo || org > hi) return; continue; }
    let a = (lo - org) / d, b = (hi - org) / d;
    if (a > b) { const x = a; a = b; b = x; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
  }
  if (t0 > t1) return;
  // Slices about as long as the probe is wide: each one tests the cells under the probe's box over its stretch,
  // skipping those the previous slice tested.
  const step = Math.max(cx < cz ? cx : cz, ex > ez ? ex : ez);
  let pi0 = 1, pi1 = 0, pk0 = 1, pk1 = 0, py0 = 0, py1 = 0;
  for (let ta = t0; ta <= t1 && ta <= cut(A); ta += step) {
    const tb = ta + step;
    const ax = ox + dx * ta, bx = ox + dx * tb, ay = oy + dy * ta, by = oy + dy * tb, az = oz + dz * ta, bz = oz + dz * tb;
    const x0 = (ax < bx ? ax : bx) - ex, x1 = (ax < bx ? bx : ax) + ex;
    const y0 = (ay < by ? ay : by) - ey, y1 = (ay < by ? by : ay) + ey;
    const z0 = (az < bz ? az : bz) - ez, z1 = (az < bz ? bz : az) + ez;
    let i0 = Math.floor(x0 / cx), i1 = Math.floor(x1 / cx), k0 = Math.floor(z0 / cz), k1 = Math.floor(z1 / cz);
    if (i0 < 0) i0 = 0; if (k0 < 0) k0 = 0; if (i1 > cw - 1) i1 = cw - 1; if (k1 > rw - 1) k1 = rw - 1;
    for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) {
      const a = H[k * cols + i], b = H[k * cols + i + 1], d = H[(k + 1) * cols + i], e = H[(k + 1) * cols + i + 1];
      const lo = Math.min(a, b, d, e), hi = Math.max(a, b, d, e);
      if (lo > y1 || hi < y0) continue;
      if (k >= pk0 && k <= pk1 && i >= pi0 && i <= pi1 && !(lo > py1 || hi < py0)) continue;
      const cell = k * cw + i;
      sweepTriangle(w, c, s, 2 * cell, probe, A);
      sweepTriangle(w, c, s, 2 * cell + 1, probe, A);
    }
    pi0 = i0; pi1 = i1; pk0 = k0; pk1 = k1; py0 = y0; py1 = y1;
    if (R[8] >= 0 && R[0] <= tb) return;
  }
}

/**
 * Sweeps the convex probe (loaded at its start pose) against the triangles of collider c. A: start xyz, unit direction
 * xyz, max distance, tolerance, then the probe's world box at the start (6). On a hit writes to out the distance, the
 * normal (towards the probe), the point, 1 when it starts inside (else 0), and the triangle; returns true.
 */
export function sweepTriangles(w: World, c: number, s: Shape, probe: Convex, A: Float64Array, out: Float64Array): boolean {
  const C = w.colliders, P = C.worldPos, po = 3 * c, M = C.worldMat, mo = 9 * c;
  // The sweep of the probe's box centre in the collider's frame, and the box's half extents along that frame's axes.
  const bx = (A[8] + A[11]) * 0.5 - P[po], by = (A[9] + A[12]) * 0.5 - P[po + 1], bz = (A[10] + A[13]) * 0.5 - P[po + 2];
  const hx = (A[11] - A[8]) * 0.5, hy = (A[12] - A[9]) * 0.5, hz = (A[13] - A[10]) * 0.5;
  const ux = A[3], uy = A[4], uz = A[5], grow = A[7] + 1e-9 * (1 + hx + hy + hz);
  for (let r = 0; r < 3; r++) {
    const m0 = M[mo + r], m1 = M[mo + 3 + r], m2 = M[mo + 6 + r];
    L[r] = m0 * bx + m1 * by + m2 * bz;
    L[3 + r] = m0 * ux + m1 * uy + m2 * uz;
    L[6 + r] = Math.abs(m0) * hx + Math.abs(m1) * hy + Math.abs(m2) * hz + grow;
  }
  R[8] = -1;
  if (s.type === SHAPE_MESH) sweepMesh(w, c, s, s.mesh!, probe, A);
  else sweepHeightfield(w, c, s, s.heightfield!, probe, A);
  probe.p[0] = A[0]; probe.p[1] = A[1]; probe.p[2] = A[2];
  if (R[8] < 0) return false;
  for (let i = 0; i < 9; i++) out[i] = R[i];
  return true;
}

// ---- closest points ---------------------------------------------------------------

/** Squared distance from Q's point to segment (a, b) of tri (vertex offsets); keeps the nearer point in Q[8..11). */
function nearSegment(a: number, b: number): void {
  const px = Q[0], py = Q[1], pz = Q[2];
  const ax = tri[a], ay = tri[a + 1], az = tri[a + 2];
  const ex = tri[b] - ax, ey = tri[b + 1] - ay, ez = tri[b + 2] - az;
  const ee = ex * ex + ey * ey + ez * ez;
  let s = ee > 0 ? ((px - ax) * ex + (py - ay) * ey + (pz - az) * ez) / ee : 0;
  if (s < 0) s = 0; else if (s > 1) s = 1;
  const x = ax + ex * s, y = ay + ey * s, z = az + ez * s;
  const d2 = (px - x) * (px - x) + (py - y) * (py - y) + (pz - z) * (pz - z);
  if (d2 < Q[11]) { Q[11] = d2; Q[8] = x; Q[9] = y; Q[10] = z; }
}

/** Closest point of tri (local) to Q's point into Q[8..11), its squared distance into Q[11] (Ericson §5.1.5). */
function nearTriangle(): void {
  const px = Q[0], py = Q[1], pz = Q[2];
  const ax = tri[0], ay = tri[1], az = tri[2];
  const abx = tri[3] - ax, aby = tri[4] - ay, abz = tri[5] - az;
  const acx = tri[6] - ax, acy = tri[7] - ay, acz = tri[8] - az;
  const cx = aby * acz - abz * acy, cy = abz * acx - abx * acz, cz = abx * acy - aby * acx;
  const area2 = cx * cx + cy * cy + cz * cz;
  const scale = (abx * abx + aby * aby + abz * abz) * (acx * acx + acy * acy + acz * acz);
  if (!(area2 > 1e-24 * scale)) {
    // No face to speak of: the nearest of its three edges.
    Q[11] = Infinity;
    nearSegment(0, 3); nearSegment(3, 6); nearSegment(6, 0);
    return;
  }
  let x = ax, y = ay, z = az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  const bpx = px - tri[3], bpy = py - tri[4], bpz = pz - tri[5];
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  const cpx = px - tri[6], cpy = py - tri[7], cpz = pz - tri[8];
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
  if (d1 <= 0 && d2 <= 0) { /* vertex a */ }
  else if (d3 >= 0 && d4 <= d3) { x = tri[3]; y = tri[4]; z = tri[5]; }
  else if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); x = ax + abx * v; y = ay + aby * v; z = az + abz * v; }
  else if (d6 >= 0 && d5 <= d6) { x = tri[6]; y = tri[7]; z = tri[8]; }
  else if (vb <= 0 && d2 >= 0 && d6 <= 0) { const v = d2 / (d2 - d6); x = ax + acx * v; y = ay + acy * v; z = az + acz * v; }
  else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const v = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    x = tri[3] + (tri[6] - tri[3]) * v; y = tri[4] + (tri[7] - tri[4]) * v; z = tri[5] + (tri[8] - tri[5]) * v;
  } else {
    const den = 1 / (va + vb + vc), v = vb * den, wv = vc * den;
    x = ax + abx * v + acx * wv; y = ay + aby * v + acy * wv; z = az + abz * v + acz * wv;
  }
  Q[8] = x; Q[9] = y; Q[10] = z;
  Q[11] = (px - x) * (px - x) + (py - y) * (py - y) + (pz - z) * (pz - z);
}

/** Tests triangle t of s against the best closest point in Q. */
function nearest(s: Shape, t: number): void {
  loadLocal(s, t);
  nearTriangle();
  if (Q[11] <= Q[3]) { Q[3] = Q[11]; Q[4] = Q[8]; Q[5] = Q[9]; Q[6] = Q[10]; Q[7] = t; }
}

/** Squared distance from Q's point to a box (min xyz at B[o..], max xyz at B[o+3..]). */
function boxDistance2(B: Float64Array, o: number): number {
  let d2 = 0;
  for (let k = 0; k < 3; k++) {
    const v = Q[k], lo = B[o + k], hi = B[o + 3 + k];
    if (v < lo) d2 += (lo - v) * (lo - v); else if (v > hi) d2 += (v - hi) * (v - hi);
  }
  return d2;
}

function nearestMesh(s: Shape, m: MeshData): void {
  const B = m.nodeBox;
  let sp = 0;
  nodes[sp] = 0; enters[sp] = boxDistance2(B, 0); sp++;
  while (sp > 0) {
    sp--;
    const node = nodes[sp];
    if (enters[sp] > Q[3]) continue;
    const na = m.nodeA[node];
    if (na < 0) {
      const first = -1 - na, count = m.nodeB[node];
      for (let i = 0; i < count; i++) nearest(s, m.triOrder[first + i]);
      continue;
    }
    const nb = m.nodeB[node], da = boxDistance2(B, 6 * na), db = boxDistance2(B, 6 * nb);
    if (da <= db) {
      if (db <= Q[3]) { nodes[sp] = nb; enters[sp] = db; sp++; }
      if (da <= Q[3]) { nodes[sp] = na; enters[sp] = da; sp++; }
    } else {
      if (da <= Q[3]) { nodes[sp] = na; enters[sp] = da; sp++; }
      if (db <= Q[3]) { nodes[sp] = nb; enters[sp] = db; sp++; }
    }
  }
}

/** Tests the two triangles of cell (i, k) unless its box is further than the best so far. */
function nearestCell(s: Shape, h: HeightfieldData, i: number, k: number): void {
  const H = h.heights, cols = h.cols;
  const a = H[k * cols + i], b = H[k * cols + i + 1], d = H[(k + 1) * cols + i], e = H[(k + 1) * cols + i + 1];
  const x = Q[0], y = Q[1], z = Q[2], x0 = i * h.cellX, z0 = k * h.cellZ, lo = Math.min(a, b, d, e), hi = Math.max(a, b, d, e);
  const gx = x < x0 ? x0 - x : x > x0 + h.cellX ? x - x0 - h.cellX : 0;
  const gy = y < lo ? lo - y : y > hi ? y - hi : 0;
  const gz = z < z0 ? z0 - z : z > z0 + h.cellZ ? z - z0 - h.cellZ : 0;
  if (gx * gx + gy * gy + gz * gz > Q[3]) return;
  const cell = k * (cols - 1) + i;
  nearest(s, 2 * cell);
  nearest(s, 2 * cell + 1);
}

/** Rings of cells outward from the one under the point, until a ring lies further than the best so far. */
function nearestHeightfield(s: Shape, h: HeightfieldData): void {
  const cw = h.cols - 1, rw = h.rows - 1, cell = h.cellX < h.cellZ ? h.cellX : h.cellZ;
  let ci = Math.floor(Q[0] / h.cellX), ck = Math.floor(Q[2] / h.cellZ);
  if (ci < 0) ci = 0; else if (ci > cw - 1) ci = cw - 1;
  if (ck < 0) ck = 0; else if (ck > rw - 1) ck = rw - 1;
  const rings = cw > rw ? cw : rw;
  for (let r = 0; r <= rings; r++) {
    const gap = (r - 1) * cell;
    if (gap > 0 && gap * gap > Q[3]) return;
    for (let k = ck - r; k <= ck + r; k++) {
      if (k < 0 || k > rw - 1) continue;
      if (k === ck - r || k === ck + r) {
        for (let i = ci - r; i <= ci + r; i++) if (i >= 0 && i <= cw - 1) nearestCell(s, h, i, k);
      } else {
        if (ci - r >= 0) nearestCell(s, h, ci - r, k);
        if (r > 0 && ci + r <= cw - 1) nearestCell(s, h, ci + r, k);
      }
    }
  }
}

/**
 * Nearest point of the triangles of collider c to A's point (world xyz) within A[3]. On a find writes to out the
 * distance, the point, the direction from it to the query point (the face normal when the point lies on the
 * surface), and the triangle; returns true.
 */
export function closestOnTriangles(w: World, c: number, s: Shape, A: Float64Array, out: Float64Array): boolean {
  const C = w.colliders, P = C.worldPos, po = 3 * c, M = C.worldMat, mo = 9 * c;
  const rx = A[0] - P[po], ry = A[1] - P[po + 1], rz = A[2] - P[po + 2];
  for (let r = 0; r < 3; r++) Q[r] = M[mo + r] * rx + M[mo + 3 + r] * ry + M[mo + 6 + r] * rz;
  Q[3] = A[3] * A[3]; Q[7] = -1;
  if (s.type === SHAPE_MESH) nearestMesh(s, s.mesh!);
  else nearestHeightfield(s, s.heightfield!);
  if (Q[7] < 0) return false;
  const lx = Q[4], ly = Q[5], lz = Q[6];
  const px = M[mo] * lx + M[mo + 1] * ly + M[mo + 2] * lz + P[po];
  const py = M[mo + 3] * lx + M[mo + 4] * ly + M[mo + 5] * lz + P[po + 1];
  const pz = M[mo + 6] * lx + M[mo + 7] * ly + M[mo + 8] * lz + P[po + 2];
  const dx = A[0] - px, dy = A[1] - py, dz = A[2] - pz, d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  out[0] = d; out[1] = px; out[2] = py; out[3] = pz; out[7] = Q[7];
  if (d > 0) { out[4] = dx / d; out[5] = dy / d; out[6] = dz / d; return true; }
  loadLocal(s, Q[7]);
  toWorld(w, c);
  proxy.setTriangle(triW, 0, 3, 6, 0);
  out[4] = proxy.triN[0]; out[5] = proxy.triN[1]; out[6] = proxy.triN[2];
  return true;
}
