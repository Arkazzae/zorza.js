// Convex shapes against static triangle meshes and heightfields, plus ray
// casts and overlap tests against their triangles.
//
// Triangles under the convex shape's box are collided one by one as
// one-sided convex polygons (contacts from behind a triangle are ignored).
// A contact whose closest feature is the triangle's interior or an inactive
// (flat or concave) edge is rebuilt with the face normal, so bodies slide
// over seams without catching. Contacts are grouped by normal into at most
// four manifolds per pair.

import { Convex } from './convex.ts';
import { gjk, GjkResult } from './gjk.ts';
import { heightfieldQuery, heightfieldTriangle } from './heightfield.ts';
import { BF, BF_PX, BF_PY, BF_PZ, BF_SEP, BF_WSEP, buildFromFeatures, ManifoldBuilder, MAX_RAW_POINTS, NP, NP_ID_BASE, reduceManifold, SEP, separationAlong } from './manifold.ts';
import { closestOnTriangles, sweepTriangles } from './mesh-sweep.ts';
import { meshQuery } from './mesh.ts';
import { collideConvexPair } from './narrowphase.ts';
import { SHAPE_MESH, type Shape, type TriangleCollision } from './shapes.ts';
import type { World } from './world.ts';

export interface TriangleBuffer { triangles: Int32Array }

export interface MeshCollideContext extends TriangleBuffer {
  proxy: Convex;
  builders: ManifoldBuilder[];
  count: number;
}

const MAX_GROUPS = 4;
const stack = new Int32Array(128);
const tri = new Float64Array(9);
const triW = new Float64Array(9);
const cache = new Float64Array(4);
const one = new ManifoldBuilder();
const nTri = new Float64Array(3);
const box = new Float64Array(6);

/** Local box of the world box `a` (6 numbers) for a frame (position p, row-major rotation m). */
function toLocalBox(a: Float64Array, ao: number, p: Float64Array, po: number, m: Float64Array, mo: number, grow: 0 | number): void {
  const cx = (a[ao] + a[ao + 3]) * 0.5 - p[po], cy = (a[ao + 1] + a[ao + 4]) * 0.5 - p[po + 1], cz = (a[ao + 2] + a[ao + 5]) * 0.5 - p[po + 2];
  const ex = (a[ao + 3] - a[ao]) * 0.5 + grow, ey = (a[ao + 4] - a[ao + 1]) * 0.5 + grow, ez = (a[ao + 5] - a[ao + 2]) * 0.5 + grow;
  for (let r = 0; r < 3; r++) {
    // Rows of Rᵀ are the columns of m.
    const m0 = m[mo + r], m1 = m[mo + 3 + r], m2 = m[mo + 6 + r];
    const c = m0 * cx + m1 * cy + m2 * cz;
    const e = Math.abs(m0) * ex + Math.abs(m1) * ey + Math.abs(m2) * ez;
    box[r] = c - e; box[3 + r] = c + e;
  }
}

/** Loads triangle t of shape s into tri (local) and triW (world) for collider c. */
function loadTriangle(w: World, c: number, s: Shape, t: number): void {
  if (s.type === SHAPE_MESH) {
    const m = s.mesh!, V = m.vertices, I = m.indices;
    for (let k = 0; k < 3; k++) { const v = 3 * I[3 * t + k]; tri[3 * k] = V[v]; tri[3 * k + 1] = V[v + 1]; tri[3 * k + 2] = V[v + 2]; }
  } else heightfieldTriangle(s.heightfield!, t, tri, 0);
  const C = w.colliders, P = C.worldPos, po = 3 * c, M = C.worldMat, mo = 9 * c;
  for (let k = 0; k < 3; k++) {
    const x = tri[3 * k], y = tri[3 * k + 1], z = tri[3 * k + 2];
    triW[3 * k] = M[mo] * x + M[mo + 1] * y + M[mo + 2] * z + P[po];
    triW[3 * k + 1] = M[mo + 3] * x + M[mo + 4] * y + M[mo + 5] * z + P[po + 1];
    triW[3 * k + 2] = M[mo + 6] * x + M[mo + 7] * y + M[mo + 8] * z + P[po + 2];
  }
}

// A full result may have more leaves or cells. Repeat with twice the space, keeping the
// larger buffer for later steps. Even capacities keep both triangles of a cell together.
function localCandidates(s: Shape, scratch: TriangleBuffer): number {
  for (;;) {
    const out = scratch.triangles;
    const n = s.type === SHAPE_MESH
      ? meshQuery(s.mesh!, box[0], box[1], box[2], box[3], box[4], box[5], out, stack)
      : heightfieldQuery(s.heightfield!, box, out);
    if (n < out.length) return n;
    scratch.triangles = new Int32Array(2 * out.length);
  }
}

/**
 * Convex collider ca (loaded in w.proxyA) against mesh or heightfield
 * collider cb. NP holds the speculative distance and face tolerance.
 * Fills ctx.builders[0..ctx.count).
 */
export function collideMeshPair(w: World, ctx: MeshCollideContext, ca: number, cb: number, s: Shape): void {
  ctx.count = 0;
  const A = w.proxyA, T = ctx.proxy;
  const spec = NP[0];
  const C = w.colliders;
  toLocalBox(C.aabb, 6 * ca, C.worldPos, 3 * cb, C.worldMat, 9 * cb, spec);
  const n = localCandidates(s, ctx);
  const flagsOf = s.type === SHAPE_MESH ? s.mesh!.edgeFlags : null;
  for (let i = 0; i < n; i++) {
    const t = ctx.triangles[i];
    loadTriangle(w, cb, s, t);
    T.setTriangle(triW, 0, 3, 6, 0);
    const tn = T.triN;
    // One-sided: ignore triangles the shape's centre is behind.
    const behind = (A.p[0] - triW[0]) * tn[0] + (A.p[1] - triW[1]) * tn[1] + (A.p[2] - triW[2]) * tn[2];
    if (behind < 0) continue;
    one.reset();
    cache[0] = 0; cache[1] = 0; cache[2] = 0; cache[3] = 0;
    NP[NP_ID_BASE] = (t + 1) * 1e10;
    collideConvexPair(A, T, cache, 0, one);
    if (one.count === 0) continue;
    // Normal must point into the triangle's front (from A towards the solid).
    const dn = one.n[0] * tn[0] + one.n[1] * tn[1] + one.n[2] * tn[2];
    if (dn > -1e-6) continue;
    if (dn > -0.99999 && !activeFeature(flagsOf, t, one, T)) {
      // Interior or inactive-edge contact: rebuild with the face normal.
      nTri[0] = -tn[0]; nTri[1] = -tn[1]; nTri[2] = -tn[2];
      separationAlong(A, T, nTri, 0);
      const sep = SEP[0];
      if (sep > spec) continue;
      one.reset();
      BF[BF_SEP] = sep; BF[BF_PX] = A.p[0]; BF[BF_PY] = A.p[1]; BF[BF_PZ] = A.p[2]; BF[BF_WSEP] = sep;
      buildFromFeatures(A, T, nTri, 2, one, false);
      reduceManifold(one);
      if (one.count === 0) continue;
    }
    addToGroups(ctx, one);
  }
  for (let g = 0; g < ctx.count; g++) reduceManifold(ctx.builders[g]);
}

/** True when the deepest point of m lies on an active edge or vertex of triangle t. */
function activeFeature(flags: Uint8Array | null, t: number, m: ManifoldBuilder, T: Convex): boolean {
  if (flags === null) return false;
  const f = flags[t];
  if (f === 0) return false;
  let k = 0;
  for (let i = 1; i < m.count; i++) if (m.sep[i] < m.sep[k]) k = i;
  // Barycentric coordinates of the point projected on the triangle plane.
  const V = T.tri;
  const px = m.pts[3 * k], py = m.pts[3 * k + 1], pz = m.pts[3 * k + 2];
  const e0x = V[3] - V[0], e0y = V[4] - V[1], e0z = V[5] - V[2];
  const e1x = V[6] - V[0], e1y = V[7] - V[1], e1z = V[8] - V[2];
  const qx = px - V[0], qy = py - V[1], qz = pz - V[2];
  const d00 = e0x * e0x + e0y * e0y + e0z * e0z, d01 = e0x * e1x + e0y * e1y + e0z * e1z, d11 = e1x * e1x + e1y * e1y + e1z * e1z;
  const d20 = qx * e0x + qy * e0y + qz * e0z, d21 = qx * e1x + qy * e1y + qz * e1z;
  const den = d00 * d11 - d01 * d01;
  if (!(den > 0)) return false;
  const v = (d11 * d20 - d01 * d21) / den, wv = (d00 * d21 - d01 * d20) / den, u = 1 - v - wv;
  const eps = 0.02;
  // Edge k runs from vertex k to k+1: edge 0 (u, v), edge 1 (v, w), edge 2 (w, u).
  const onE0 = wv < eps, onE1 = u < eps, onE2 = v < eps;
  return (onE0 && (f & 1) !== 0) || (onE1 && (f & 2) !== 0) || (onE2 && (f & 4) !== 0);
}

function addToGroups(ctx: MeshCollideContext, m: ManifoldBuilder): void {
  let g = -1, bestDot = -2;
  for (let i = 0; i < ctx.count; i++) {
    const b = ctx.builders[i];
    const d = b.n[0] * m.n[0] + b.n[1] * m.n[1] + b.n[2] * m.n[2];
    if (d > bestDot) { bestDot = d; g = i; }
  }
  if (bestDot < 0.999 && ctx.count < MAX_GROUPS) {
    g = ctx.count++;
    const b = ctx.builders[g];
    b.reset();
    b.n[0] = m.n[0]; b.n[1] = m.n[1]; b.n[2] = m.n[2];
  }
  const b = ctx.builders[g];
  // Carry a spanning manifold into the next batch so later triangles can
  // extend the support patch even after the raw buffer fills.
  if (b.count + m.count > MAX_RAW_POINTS) reduceManifold(b);
  for (let i = 0; i < m.count; i++) {
    const k = b.next();
    b.pts[3 * k] = m.pts[3 * i]; b.pts[3 * k + 1] = m.pts[3 * i + 1]; b.pts[3 * k + 2] = m.pts[3 * i + 2];
    // Separation along the group normal from the point's own normal: equal when grouped; conservative otherwise.
    b.sep[k] = m.sep[i];
    b.ids[k] = m.ids[i];
  }
}

// ---- rays ---------------------------------------------------------------------

/** The last hit rayTriangle found: t, then the normal. (Returned, t would be boxed.) */
const triHit = new Float64Array(4);

// Permutation, shear and inverse depth direction for the current local ray.
const rayProjection = new Float64Array(6);

function projectRay(T: Float64Array): void {
  let z = 0;
  if (Math.abs(T[4]) > Math.abs(T[3 + z])) z = 1;
  if (Math.abs(T[5]) > Math.abs(T[3 + z])) z = 2;
  const x = (z + 1) % 3, y = (z + 2) % 3, inv = 1 / T[3 + z];
  rayProjection[0] = x; rayProjection[1] = y; rayProjection[2] = z;
  rayProjection[3] = T[3 + x] * inv; rayProjection[4] = T[3 + y] * inv; rayProjection[5] = inv;
}

/** Shear along the ray onto a coordinate plane so neighbouring triangles test identical shared edges. */
function rayTriangle(T: Float64Array): boolean {
  const P = rayProjection, x = P[0], y = P[1], z = P[2];
  const az = tri[z] - T[z], bz = tri[3 + z] - T[z], cz = tri[6 + z] - T[z];
  const ax = tri[x] - T[x] - P[3] * az, ay = tri[y] - T[y] - P[4] * az;
  const bx = tri[3 + x] - T[x] - P[3] * bz, by = tri[3 + y] - T[y] - P[4] * bz;
  const cx = tri[6 + x] - T[x] - P[3] * cz, cy = tri[6 + y] - T[y] - P[4] * cz;
  const a = bx * cy - by * cx, b = cx * ay - cy * ax, c = ax * by - ay * bx;
  if ((a < 0 || b < 0 || c < 0) && (a > 0 || b > 0 || c > 0)) return false;
  const det = a + b + c;
  if (det === 0) return false;
  const t = (a * az + b * bz + c * cz) * P[5] / det;
  if (t < 0) return false;
  const dx = T[3], dy = T[4], dz = T[5];
  const e1x = tri[3] - tri[0], e1y = tri[4] - tri[1], e1z = tri[5] - tri[2];
  const e2x = tri[6] - tri[0], e2y = tri[7] - tri[1], e2z = tri[8] - tri[2];
  let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  // Face the ray.
  if (nx * dx + ny * dy + nz * dz > 0) { nx = -nx; ny = -ny; nz = -nz; }
  const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  triHit[0] = t; triHit[1] = nx / l; triHit[2] = ny / l; triHit[3] = nz / l;
  return true;
}

/** Ray (local: origin T[0..3), unit dir T[3..6), max T[6]) against a mesh: t, normal, triangle into out. */
export function rayMesh(s: Shape, T: Float64Array, out: Float64Array): boolean {
  const m = s.mesh!, B = m.nodeBox;
  projectRay(T);
  const ox = T[0], oy = T[1], oz = T[2], dx = T[3], dy = T[4], dz = T[5];
  // 1 / 0 is ±Infinity, and an axis the ray does not move along takes its own branch below. (A conditional with an
  // Infinity constant here would box each reciprocal.)
  const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
  let best = T[6], found = -1;
  let sp = 0;
  stack[sp++] = 0;
  while (sp > 0) {
    const node = stack[--sp], o = 6 * node;
    let t0 = 0, t1 = best, a: number, b: number;
    if (dx === 0) { if (ox < B[o] || ox > B[o + 3]) continue; } else { a = (B[o] - ox) * ix; b = (B[o + 3] - ox) * ix; if (a > b) { const x = a; a = b; b = x; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
    if (dy === 0) { if (oy < B[o + 1] || oy > B[o + 4]) continue; } else { a = (B[o + 1] - oy) * iy; b = (B[o + 4] - oy) * iy; if (a > b) { const x = a; a = b; b = x; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
    if (dz === 0) { if (oz < B[o + 2] || oz > B[o + 5]) continue; } else { a = (B[o + 2] - oz) * iz; b = (B[o + 5] - oz) * iz; if (a > b) { const x = a; a = b; b = x; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
    // At a shared vertex, rounded slab endpoints can reverse by a few ULPs. Keep that leaf and let the
    // triangle's edge tests decide; this expansion does not change accepted hit distances.
    if (t0 > t1 && t0 - t1 > 8 * Number.EPSILON * Math.max(Math.abs(t0), Math.abs(t1))) continue;
    const na = m.nodeA[node];
    if (na < 0) {
      const first = -1 - na, count = m.nodeB[node];
      for (let i = 0; i < count; i++) {
        const t = m.triOrder[first + i], V = m.vertices, I = m.indices;
        for (let k = 0; k < 3; k++) { const v = 3 * I[3 * t + k]; tri[3 * k] = V[v]; tri[3 * k + 1] = V[v + 1]; tri[3 * k + 2] = V[v + 2]; }
        if (rayTriangle(T) && triHit[0] <= best) { best = triHit[0]; found = t; out[1] = triHit[1]; out[2] = triHit[2]; out[3] = triHit[3]; }
      }
    } else if (sp + 2 <= stack.length) { stack[sp++] = na; stack[sp++] = m.nodeB[node]; }
  }
  if (found < 0) return false;
  out[0] = best; out[4] = found;
  return true;
}

const hits = new Int32Array(4096);
const HB = new Float64Array(6);
const stepBox = new Float64Array(6);

/** Ray against a heightfield, testing the cells under the ray's segment. */
export function rayHeightfield(s: Shape, T: Float64Array, out: Float64Array): boolean {
  const h = s.heightfield!;
  const ox = T[0], oy = T[1], oz = T[2], dx = T[3], dy = T[4], dz = T[5];
  // Clip the segment to the field's box first.
  let t0 = 0, t1 = T[6];
  HB[0] = 0; HB[1] = h.minHeight; HB[2] = 0; HB[3] = (h.cols - 1) * h.cellX; HB[4] = h.maxHeight; HB[5] = (h.rows - 1) * h.cellZ;
  for (let k = 0; k < 3; k++) {
    const o = T[k], d = T[3 + k];
    if (d === 0) { if (o < HB[k] || o > HB[3 + k]) return false; continue; }
    let a = (HB[k] - o) / d, b = (HB[3 + k] - o) / d;
    if (a > b) { const x = a; a = b; b = x; }
    if (a > t0) t0 = a; if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }
  projectRay(T);
  // Walk the segment in steps of one cell, querying the cells it crosses.
  const step = Math.min(h.cellX, h.cellZ);
  let best = T[6], found = -1;
  for (let ta = t0; ta <= t1; ta += step) {
    const tb = Math.min(t1, ta + step);
    const ax = ox + dx * ta, az = oz + dz * ta, bx = ox + dx * tb, bz = oz + dz * tb;
    const ay = oy + dy * ta, by = oy + dy * tb;
    stepBox[0] = Math.min(ax, bx) - 1e-9; stepBox[1] = Math.min(ay, by); stepBox[2] = Math.min(az, bz) - 1e-9;
    stepBox[3] = Math.max(ax, bx) + 1e-9; stepBox[4] = Math.max(ay, by); stepBox[5] = Math.max(az, bz) + 1e-9;
    const n = heightfieldQuery(h, stepBox, hits);
    for (let i = 0; i < n; i++) {
      heightfieldTriangle(h, hits[i], tri, 0);
      if (rayTriangle(T) && triHit[0] <= best) { best = triHit[0]; found = hits[i]; out[1] = triHit[1]; out[2] = triHit[2]; out[3] = triHit[3]; }
    }
    if (found >= 0 && best <= tb) break;
  }
  if (found < 0) return false;
  out[0] = best; out[4] = found;
  return true;
}

// ---- overlap ------------------------------------------------------------------

const gr = new GjkResult();
const seed = new Float64Array(3);
const triProxy = new Convex();
const overlapBuffer: TriangleBuffer = { triangles: new Int32Array(4096) };

/** True when the convex probe (world space, box `aabb`) touches any triangle of collider c. */
export function overlapTriangles(w: World, c: number, s: Shape, probe: Convex, aabb: Float64Array): boolean {
  const n = collectTriangles(w, c, s, aabb, overlapBuffer);
  const tris = overlapBuffer.triangles;
  for (let i = 0; i < n; i++) {
    loadTriangle(w, c, s, tris[i]);
    triProxy.setTriangle(triW, 0, 3, 6, 0);
    seed[0] = triProxy.p[0] - probe.p[0]; seed[1] = triProxy.p[1] - probe.p[1]; seed[2] = triProxy.p[2] - probe.p[2];
    gjk(probe, triProxy, seed, 0, gr);
    if (gr.distance <= probe.radius) return true;
  }
  return false;
}

/** Triangles of a mesh or heightfield collider under a world box (used by debug drawing and CCD). */
export function collectTriangles(w: World, c: number, s: Shape, worldBox: Float64Array, out: TriangleBuffer): number {
  const C = w.colliders;
  toLocalBox(worldBox, 0, C.worldPos, 3 * c, C.worldMat, 9 * c, 0);
  return localCandidates(s, out);
}

/** World vertices of triangle t of collider c into out[0..9). */
export function triangleWorld(w: World, c: number, s: Shape, t: number, out: Float64Array): void {
  loadTriangle(w, c, s, t);
  for (let i = 0; i < 9; i++) out[i] = triW[i];
}

/** The collision of meshes and heightfields, put on their shapes by triangleMesh() and heightfield(). */
export const TRIANGLE_COLLISION: TriangleCollision = {
  collide: collideMeshPair,
  ray: (s, T, out) => s.type === SHAPE_MESH ? rayMesh(s, T, out) : rayHeightfield(s, T, out),
  sweep: sweepTriangles,
  closest: closestOnTriangles,
  overlap: overlapTriangles,
  collect: collectTriangles,
  triangle: triangleWorld,
};
