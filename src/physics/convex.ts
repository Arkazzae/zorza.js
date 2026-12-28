// World-space view of one convex shape for the narrow phase and queries:
// support points of the core (the shape without its rounding radius),
// supporting faces for manifold clipping, and face normals for axis snapping.
// Triangles from meshes and heightfields use the same proxy with type
// SHAPE_TRIANGLE and world-space vertices.

import { SHAPE_BOX, SHAPE_CAPSULE, SHAPE_CYLINDER, SHAPE_HULL, SHAPE_SPHERE, SHAPE_TRIANGLE, type Shape } from './shapes.ts';
import type { HullData } from './hull-builder.ts';

const S = 0.7071067811865476;
/** Unit rim directions of a cylinder cap in local XZ, counter-clockwise seen from +Y. */
const RIM_X = new Float64Array([1, S, 0, -S, -1, -S, 0, S]);
const RIM_Z = new Float64Array([0, -S, -1, -S, 0, S, 1, S]);
export const CYLINDER_FACE_VERTS = 8;

/** Largest face polygon this module produces (hull faces are clipped to this). */
export const MAX_FACE = 32;

const ORIGIN = new Float64Array(3);

export class Convex {
  type = SHAPE_SPHERE;
  radius = 0;
  hx = 0;
  hy = 0;
  hz = 0;
  hull: HullData | null = null;
  /** Centre of volume in the shape frame (Shape.com), for centreOfVolume(). */
  com: Float64Array = ORIGIN;
  /** World position of the shape frame. */
  readonly p = new Float64Array(3);
  /** World rotation, row-major. */
  readonly m = new Float64Array(9);
  /** Triangle vertices in world space (type SHAPE_TRIANGLE). */
  readonly tri = new Float64Array(9);
  /** Unit triangle normal. */
  readonly triN = new Float64Array(3);
  /** Feature id base, e.g. the triangle index, for manifold point ids. */
  featureBase = 0;

  setShape(s: Shape): void {
    this.type = s.type;
    this.radius = s.radius;
    this.hx = s.hx; this.hy = s.hy; this.hz = s.hz;
    this.hull = s.hull;
    this.com = s.com;
  }

  setTransform(p: ArrayLike<number>, po: number, m: ArrayLike<number>, mo: number): void {
    const P = this.p, M = this.m;
    P[0] = p[po]; P[1] = p[po + 1]; P[2] = p[po + 2];
    for (let i = 0; i < 9; i++) M[i] = m[mo + i];
  }

  setTriangle(v: ArrayLike<number>, o0: number, o1: number, o2: number, radius: number): void {
    this.type = SHAPE_TRIANGLE;
    this.radius = radius;
    this.hull = null;
    const T = this.tri;
    T[0] = v[o0]; T[1] = v[o0 + 1]; T[2] = v[o0 + 2];
    T[3] = v[o1]; T[4] = v[o1 + 1]; T[5] = v[o1 + 2];
    T[6] = v[o2]; T[7] = v[o2 + 1]; T[8] = v[o2 + 2];
    const ax = T[3] - T[0], ay = T[4] - T[1], az = T[5] - T[2];
    const bx = T[6] - T[0], by = T[7] - T[1], bz = T[8] - T[2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (l > 0) { nx /= l; ny /= l; nz /= l; }
    this.triN[0] = nx; this.triN[1] = ny; this.triN[2] = nz;
    const P = this.p, M = this.m;
    P[0] = (T[0] + T[3] + T[6]) / 3; P[1] = (T[1] + T[4] + T[7]) / 3; P[2] = (T[2] + T[5] + T[8]) / 3;
    M[0] = 1; M[1] = 0; M[2] = 0; M[3] = 0; M[4] = 1; M[5] = 0; M[6] = 0; M[7] = 0; M[8] = 1;
  }
}

/**
 * World-space core support point in direction d[od..od+3), written to
 * out[o..o+3). Directions come in an array, not as arguments: doubles passed
 * to a call V8 does not inline are boxed, and this runs inside GJK loops.
 */
export function support(c: Convex, d: Float64Array, od: number, out: Float64Array, o: number): void {
  const dx = d[od], dy = d[od + 1], dz = d[od + 2];
  const t = c.type;
  if (t === SHAPE_TRIANGLE) {
    const T = c.tri;
    const d0 = T[0] * dx + T[1] * dy + T[2] * dz, d1 = T[3] * dx + T[4] * dy + T[5] * dz, d2 = T[6] * dx + T[7] * dy + T[8] * dz;
    const k = d0 >= d1 ? (d0 >= d2 ? 0 : 6) : (d1 >= d2 ? 3 : 6);
    out[o] = T[k]; out[o + 1] = T[k + 1]; out[o + 2] = T[k + 2];
    return;
  }
  const m = c.m;
  const lx = m[0] * dx + m[3] * dy + m[6] * dz;
  const ly = m[1] * dx + m[4] * dy + m[7] * dz;
  const lz = m[2] * dx + m[5] * dy + m[8] * dz;
  let x = 0, y = 0, z = 0;
  if (t === SHAPE_BOX) {
    x = lx >= 0 ? c.hx : -c.hx; y = ly >= 0 ? c.hy : -c.hy; z = lz >= 0 ? c.hz : -c.hz;
  } else if (t === SHAPE_CYLINDER) {
    const s = Math.sqrt(lx * lx + lz * lz);
    if (s > 0) { const k = c.hx / s; x = lx * k; z = lz * k; }
    y = ly >= 0 ? c.hy : -c.hy;
  } else if (t === SHAPE_CAPSULE) {
    y = ly >= 0 ? c.hy : -c.hy;
  } else if (t === SHAPE_HULL) {
    const h = c.hull!, v = h.vertices;
    LD[0] = lx; LD[1] = ly; LD[2] = lz;
    const k = hullSupportIndex(h, LD, 0);
    x = v[3 * k]; y = v[3 * k + 1]; z = v[3 * k + 2];
  }
  const p = c.p;
  out[o] = m[0] * x + m[1] * y + m[2] * z + p[0];
  out[o + 1] = m[3] * x + m[4] * y + m[5] * z + p[1];
  out[o + 2] = m[6] * x + m[7] * y + m[8] * z + p[2];
}

/** Local-frame direction scratch for hullSupportIndex. */
const LD = new Float64Array(3);

/** Index of the hull vertex furthest along local direction d[od..] (brute force below 48 vertices, else hill climbing). */
export function hullSupportIndex(h: HullData, d: Float64Array, od: number): number {
  const dx = d[od], dy = d[od + 1], dz = d[od + 2];
  const v = h.vertices, n = h.vertexCount;
  if (n <= 48) {
    let best = 0, bd = v[0] * dx + v[1] * dy + v[2] * dz;
    for (let i = 1; i < n; i++) {
      const d = v[3 * i] * dx + v[3 * i + 1] * dy + v[3 * i + 2] * dz;
      if (d > bd) { bd = d; best = i; }
    }
    return best;
  }
  // Hill climbing over the vertex graph: exact on a convex hull.
  let cur = 0, cd = v[0] * dx + v[1] * dy + v[2] * dz;
  for (let guard = 0; guard < n; guard++) {
    let moved = false;
    for (let k = h.neighborStart[cur]; k < h.neighborStart[cur + 1]; k++) {
      const j = h.neighbors[k];
      const d = v[3 * j] * dx + v[3 * j + 1] * dy + v[3 * j + 2] * dz;
      if (d > cd) { cd = d; cur = j; moved = true; }
    }
    if (!moved) break;
  }
  return cur;
}

/** max over the rounded shape of d·x for unit d (d at d[od..]). */
export function supportValue(c: Convex, d: Float64Array, od: number, tmp: Float64Array): number {
  support(c, d, od, tmp, 0);
  return tmp[0] * d[od] + tmp[1] * d[od + 1] + tmp[2] * d[od + 2] + c.radius;
}

/** World centre used for fallback directions. */
export function center(c: Convex, out: Float64Array, o: number): void {
  if (c.type === SHAPE_HULL) {
    const h = c.hull!, v = h.vertices, m = c.m, p = c.p;
    // Average of the first face's opposite extremes is enough; use the AABB centre of the vertices.
    let x = 0, y = 0, z = 0;
    const n = h.vertexCount;
    for (let i = 0; i < n; i++) { x += v[3 * i]; y += v[3 * i + 1]; z += v[3 * i + 2]; }
    x /= n; y /= n; z /= n;
    out[o] = m[0] * x + m[1] * y + m[2] * z + p[0];
    out[o + 1] = m[3] * x + m[4] * y + m[5] * z + p[1];
    out[o + 2] = m[6] * x + m[7] * y + m[8] * z + p[2];
    return;
  }
  out[o] = c.p[0]; out[o + 1] = c.p[1]; out[o + 2] = c.p[2];
}

/**
 * World centre of volume, into out[o..o+3): the point of a shape to ask which side of a surface it is on. It lies
 * inside every convex shape; the origin of a hull's frame may lie anywhere (at a model's feet, or far from it), and
 * the body's centre of mass may lie outside one child of a compound.
 */
export function centreOfVolume(c: Convex, out: Float64Array, o: number): void {
  const v = c.com, x = v[0], y = v[1], z = v[2], m = c.m, p = c.p;
  out[o] = m[0] * x + m[1] * y + m[2] * z + p[0];
  out[o + 1] = m[3] * x + m[4] * y + m[5] * z + p[1];
  out[o + 2] = m[6] * x + m[7] * y + m[8] * z + p[2];
}

/** Local point in LP[0..3) to world, written to out[o..]. */
const LP = new Float64Array(3);
function toWorld(c: Convex, out: Float64Array, o: number): void {
  const x = LP[0], y = LP[1], z = LP[2];
  const m = c.m, p = c.p;
  out[o] = m[0] * x + m[1] * y + m[2] * z + p[0];
  out[o + 1] = m[3] * x + m[4] * y + m[5] * z + p[1];
  out[o + 2] = m[6] * x + m[7] * y + m[8] * z + p[2];
}

// Box face tables: for face f = 2·axis + (negative ? 1 : 0), the corner sign
// patterns of its 4 vertices counter-clockwise seen from outside, as corner
// ids (bit 0: +x, bit 1: +y, bit 2: +z).
const BOX_FACE_CORNERS = new Int32Array([
  // +X: u = y, v = z → (+y+z, −y+z, −y−z, +y−z)
  7, 5, 1, 3,
  // −X: u = z, v = y → (+z+y, −z+y, −z−y, +z−y) with x−
  6, 2, 0, 4,
  // +Y: u = z, v = x
  7, 3, 2, 6,
  // −Y: u = x, v = z
  5, 4, 0, 1,
  // +Z: u = x, v = y
  7, 6, 4, 5,
  // −Z: u = y, v = x
  3, 1, 0, 2,
]);

/**
 * Supporting feature in world direction d[od..] (pointing out of this shape):
 * a polygon (≥ 3 points, counter-clockwise around d), a segment (2) or a
 * point (1), as core points without the rounding radius. ids receive stable
 * per-vertex feature numbers. Returns the point count; `faceOut[0]` receives
 * the face id (−1 when the feature is not a face).
 */
export function supportingFace(c: Convex, d: Float64Array, od: number, out: Float64Array, ids: Float64Array, faceOut: Int32Array): number {
  const dx = d[od], dy = d[od + 1], dz = d[od + 2];
  const t = c.type;
  faceOut[0] = -1;
  if (t === SHAPE_TRIANGLE) {
    const T = c.tri, N = c.triN;
    const dn = N[0] * dx + N[1] * dy + N[2] * dz;
    if (dn >= 0) {
      for (let i = 0; i < 9; i++) out[i] = T[i];
      ids[0] = 0; ids[1] = 1; ids[2] = 2;
      faceOut[0] = 0;
    } else {
      out[0] = T[0]; out[1] = T[1]; out[2] = T[2];
      out[3] = T[6]; out[4] = T[7]; out[5] = T[8];
      out[6] = T[3]; out[7] = T[4]; out[8] = T[5];
      ids[0] = 0; ids[1] = 2; ids[2] = 1;
      faceOut[0] = 1;
    }
    return 3;
  }
  const m = c.m;
  const lx = m[0] * dx + m[3] * dy + m[6] * dz;
  const ly = m[1] * dx + m[4] * dy + m[7] * dz;
  const lz = m[2] * dx + m[5] * dy + m[8] * dz;
  if (t === SHAPE_SPHERE) {
    out[0] = c.p[0]; out[1] = c.p[1]; out[2] = c.p[2]; ids[0] = 0;
    return 1;
  }
  if (t === SHAPE_CAPSULE) {
    const l2 = lx * lx + ly * ly + lz * lz;
    if (ly * ly <= 0.49 * l2) {
      (LP[0] = 0, LP[1] = c.hy, LP[2] = 0, toWorld(c, out, 0)); (LP[0] = 0, LP[1] = -c.hy, LP[2] = 0, toWorld(c, out, 3));
      ids[0] = 0; ids[1] = 1;
      return 2;
    }
    (LP[0] = 0, LP[1] = ly >= 0 ? c.hy : -c.hy, LP[2] = 0, toWorld(c, out, 0)); ids[0] = ly >= 0 ? 0 : 1;
    return 1;
  }
  if (t === SHAPE_BOX) {
    const ax = lx < 0 ? -lx : lx, ay = ly < 0 ? -ly : ly, az = lz < 0 ? -lz : lz;
    let f: number;
    if (ax >= ay && ax >= az) f = lx >= 0 ? 0 : 1;
    else if (ay >= az) f = ly >= 0 ? 2 : 3;
    else f = lz >= 0 ? 4 : 5;
    faceOut[0] = f;
    for (let k = 0; k < 4; k++) {
      const corner = BOX_FACE_CORNERS[4 * f + k];
      (LP[0] = corner & 1 ? c.hx : -c.hx, LP[1] = corner & 2 ? c.hy : -c.hy, LP[2] = corner & 4 ? c.hz : -c.hz, toWorld(c, out, 3 * k));
      ids[k] = corner;
    }
    return 4;
  }
  if (t === SHAPE_CYLINDER) {
    const s2 = lx * lx + lz * lz;
    // The side line only when the cap is steeply turned away: up to ~72°
    // from d for thin discs (so a tilted disc that slaps down onto a face
    // brings its whole cap rim into the manifold), 45° for tall cylinders.
    let ratio = c.hy > 0 ? (c.hx * c.hx) / (c.hy * c.hy) : 9.47;
    if (ratio < 1) ratio = 1; else if (ratio > 9.47) ratio = 9.47;
    if (s2 > ratio * ly * ly) {
      // Side: the rim line in the direction of d.
      const k = c.hx / Math.sqrt(s2);
      const x = lx * k, z = lz * k;
      (LP[0] = x, LP[1] = c.hy, LP[2] = z, toWorld(c, out, 0)); (LP[0] = x, LP[1] = -c.hy, LP[2] = z, toWorld(c, out, 3));
      ids[0] = 16; ids[1] = 17;
      return 2;
    }
    const top = ly >= 0;
    const y = top ? c.hy : -c.hy;
    faceOut[0] = top ? 0 : 1;
    // Orient the 8-gon so vertex 0 is the exact deepest rim point when the
    // cap is tilted against d; nearly flat caps keep a fixed orientation so
    // stacked discs keep stable contact points.
    let ux = 1, uz = 0;
    const l2 = s2 + ly * ly;
    if (s2 > 0.0025 * l2) { const inv = 1 / Math.sqrt(s2); ux = lx * inv; uz = lz * inv; }
    for (let k = 0; k < CYLINDER_FACE_VERTS; k++) {
      // Bottom cap reverses the winding so it stays counter-clockwise seen from outside.
      const j = top ? k : (CYLINDER_FACE_VERTS - k) % CYLINDER_FACE_VERTS;
      const cr = RIM_X[j], sr = RIM_Z[j];
      (LP[0] = (ux * cr - uz * sr) * c.hx, LP[1] = y, LP[2] = (ux * sr + uz * cr) * c.hx, toWorld(c, out, 3 * k));
      ids[k] = (top ? 0 : 8) + j;
    }
    return CYLINDER_FACE_VERTS;
  }
  // Hull: of the faces around the support vertex, the one best aligned with d.
  const h = c.hull!;
  LD[0] = lx; LD[1] = ly; LD[2] = lz;
  const vi = hullSupportIndex(h, LD, 0);
  let bf = -1, bd = -Infinity;
  for (let k = h.vertexFaceStart[vi]; k < h.vertexFaceStart[vi + 1]; k++) {
    const f = h.vertexFaces[k];
    const d = h.planes[4 * f] * lx + h.planes[4 * f + 1] * ly + h.planes[4 * f + 2] * lz;
    if (d > bd) { bd = d; bf = f; }
  }
  faceOut[0] = bf;
  const s0 = h.faceStart[bf];
  let count = h.faceStart[bf + 1] - s0;
  if (count > MAX_FACE) count = MAX_FACE;
  const v = h.vertices;
  for (let k = 0; k < count; k++) {
    const i = h.faceVerts[s0 + k];
    (LP[0] = v[3 * i], LP[1] = v[3 * i + 1], LP[2] = v[3 * i + 2], toWorld(c, out, 3 * k));
    ids[k] = i;
  }
  return count;
}

/**
 * Outward unit normal (world) of the face best aligned with direction d, or
 * −1 when the shape has no flat faces (sphere, capsule). Cylinders report
 * their caps. Returns the face id.
 */
export function bestFaceNormal(c: Convex, d: Float64Array, od: number, out: Float64Array, o: number): number {
  const dx = d[od], dy = d[od + 1], dz = d[od + 2];
  const t = c.type;
  if (t === SHAPE_SPHERE || t === SHAPE_CAPSULE) return -1;
  if (t === SHAPE_TRIANGLE) {
    const N = c.triN;
    const dn = N[0] * dx + N[1] * dy + N[2] * dz;
    const s = dn >= 0 ? 1 : -1;
    out[o] = N[0] * s; out[o + 1] = N[1] * s; out[o + 2] = N[2] * s;
    return dn >= 0 ? 0 : 1;
  }
  const m = c.m;
  const lx = m[0] * dx + m[3] * dy + m[6] * dz;
  const ly = m[1] * dx + m[4] * dy + m[7] * dz;
  const lz = m[2] * dx + m[5] * dy + m[8] * dz;
  let nx = 0, ny = 0, nz = 0, f = 0;
  if (t === SHAPE_BOX) {
    const ax = lx < 0 ? -lx : lx, ay = ly < 0 ? -ly : ly, az = lz < 0 ? -lz : lz;
    if (ax >= ay && ax >= az) { nx = lx >= 0 ? 1 : -1; f = lx >= 0 ? 0 : 1; }
    else if (ay >= az) { ny = ly >= 0 ? 1 : -1; f = ly >= 0 ? 2 : 3; }
    else { nz = lz >= 0 ? 1 : -1; f = lz >= 0 ? 4 : 5; }
  } else if (t === SHAPE_CYLINDER) {
    ny = ly >= 0 ? 1 : -1; f = ly >= 0 ? 0 : 1;
  } else {
    const h = c.hull!, P = h.planes;
    let bd = -Infinity;
    for (let i = 0; i < h.faceCount; i++) {
      const d = P[4 * i] * lx + P[4 * i + 1] * ly + P[4 * i + 2] * lz;
      if (d > bd) { bd = d; f = i; }
    }
    nx = P[4 * f]; ny = P[4 * f + 1]; nz = P[4 * f + 2];
  }
  out[o] = m[0] * nx + m[1] * ny + m[2] * nz;
  out[o + 1] = m[3] * nx + m[4] * ny + m[5] * nz;
  out[o + 2] = m[6] * nx + m[7] * ny + m[8] * nz;
  return f;
}
