// Convex hull builder for point clouds (setup time only).
//
// Incremental hull: start from an extreme tetrahedron, add points in input
// order, replace the faces each point sees with a fan to the horizon. Points
// within a scale-relative tolerance of the hull are dropped, so near-duplicate
// and near-coplanar input does not create slivers. Coplanar triangles are then
// merged into convex polygons: box-like input gives 6 quads rather than 12
// triangles, which is what face clipping in the narrow phase needs for good
// manifolds. Output is plain typed arrays the step reads without allocation.

import { fail } from '../core/assert.ts';

export interface HullData {
  vertexCount: number;
  /** x, y, z per vertex. */
  vertices: Float64Array;
  faceCount: number;
  /** nx, ny, nz, d per face; outward unit normal, n·x = d on the face. */
  planes: Float64Array;
  /** Face f uses faceVerts[faceStart[f] .. faceStart[f+1]), counter-clockwise seen from outside. */
  faceStart: Int32Array;
  faceVerts: Int32Array;
  edgeCount: number;
  /** Two vertex indices per unique edge. */
  edgeVerts: Int32Array;
  /** The two faces sharing each edge. */
  edgeFaces: Int32Array;
  /** Faces around vertex v: vertexFaces[vertexFaceStart[v] .. vertexFaceStart[v+1]). */
  vertexFaceStart: Int32Array;
  vertexFaces: Int32Array;
  /** Vertex adjacency for hill-climbing support queries on large hulls. */
  neighborStart: Int32Array;
  neighbors: Int32Array;
}

interface Tri { a: number; b: number; c: number; nx: number; ny: number; nz: number; d: number; alive: boolean }

export function buildHull(input: ArrayLike<number>): HullData {
  const n = Math.floor(input.length / 3);
  if (n < 4) fail('physics: a convex hull needs at least 4 points');
  const P = new Float64Array(n * 3);
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n * 3; i++) {
    const v = input[i];
    if (!Number.isFinite(v)) fail(`physics: hull point component ${i} is not finite`);
    P[i] = v;
  }
  for (let i = 0; i < n; i++) {
    const x = P[3 * i], y = P[3 * i + 1], z = P[3 * i + 2];
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  const ext = [maxX - minX, maxY - minY, maxZ - minZ];
  const scale = Math.max(ext[0], ext[1], ext[2]);
  if (!(scale > 0)) fail('physics: hull points are all identical');
  const eps = 1e-7 * scale;

  const px = (i: number): number => P[3 * i], py = (i: number): number => P[3 * i + 1], pz = (i: number): number => P[3 * i + 2];

  // Initial tetrahedron: extremes along the widest axis, then farthest from that line, then from that plane.
  const axis = ext[0] >= ext[1] && ext[0] >= ext[2] ? 0 : ext[1] >= ext[2] ? 1 : 2;
  let i0 = 0, i1 = 0;
  for (let i = 1; i < n; i++) {
    if (P[3 * i + axis] < P[3 * i0 + axis]) i0 = i;
    if (P[3 * i + axis] > P[3 * i1 + axis]) i1 = i;
  }
  const lx = px(i1) - px(i0), ly = py(i1) - py(i0), lz = pz(i1) - pz(i0);
  let i2 = -1, best = 0;
  for (let i = 0; i < n; i++) {
    const dx = px(i) - px(i0), dy = py(i) - py(i0), dz = pz(i) - pz(i0);
    const cx = dy * lz - dz * ly, cy = dz * lx - dx * lz, cz = dx * ly - dy * lx;
    const d2 = cx * cx + cy * cy + cz * cz;
    if (d2 > best) { best = d2; i2 = i; }
  }
  if (i2 < 0 || Math.sqrt(best) / Math.sqrt(lx * lx + ly * ly + lz * lz) < eps) fail('physics: hull points are collinear');
  const ux = px(i2) - px(i0), uy = py(i2) - py(i0), uz = pz(i2) - pz(i0);
  let nx = ly * uz - lz * uy, ny = lz * ux - lx * uz, nz = lx * uy - ly * ux;
  const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
  nx /= nl; ny /= nl; nz /= nl;
  let i3 = -1; best = 0;
  for (let i = 0; i < n; i++) {
    const d = Math.abs((px(i) - px(i0)) * nx + (py(i) - py(i0)) * ny + (pz(i) - pz(i0)) * nz);
    if (d > best) { best = d; i3 = i; }
  }
  if (i3 < 0 || best < eps) fail('physics: hull points are coplanar; a hull needs volume');

  // Interior point for orientation checks.
  const ix = (px(i0) + px(i1) + px(i2) + px(i3)) / 4, iy = (py(i0) + py(i1) + py(i2) + py(i3)) / 4, iz = (pz(i0) + pz(i1) + pz(i2) + pz(i3)) / 4;

  const tris: Tri[] = [];
  const makeTri = (a: number, b: number, c: number): Tri => {
    const ax = px(b) - px(a), ay = py(b) - py(a), az = pz(b) - pz(a);
    const bx = px(c) - px(a), by = py(c) - py(a), bz = pz(c) - pz(a);
    let x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx;
    const l = Math.sqrt(x * x + y * y + z * z);
    if (l > 0) { x /= l; y /= l; z /= l; }
    let d = x * px(a) + y * py(a) + z * pz(a);
    // Keep the interior behind every face.
    if (x * ix + y * iy + z * iz > d) {
      return { a, b: c, c: b, nx: -x, ny: -y, nz: -z, d: -d, alive: true };
    }
    return { a, b, c, nx: x, ny: y, nz: z, d, alive: true };
  };
  tris.push(makeTri(i0, i1, i2), makeTri(i0, i1, i3), makeTri(i0, i2, i3), makeTri(i1, i2, i3));

  const key = (a: number, b: number): number => a * n + b;
  const used = new Uint8Array(n);
  used[i0] = used[i1] = used[i2] = used[i3] = 1;
  for (let p = 0; p < n; p++) {
    if (used[p]) continue;
    const x = px(p), y = py(p), z = pz(p);
    const visible: number[] = [];
    for (let t = 0; t < tris.length; t++) {
      const f = tris[t];
      if (f.alive && f.nx * x + f.ny * y + f.nz * z - f.d > eps) visible.push(t);
    }
    if (visible.length === 0) continue;
    used[p] = 1;
    const edges = new Map<number, [number, number]>();
    for (const t of visible) {
      const f = tris[t];
      for (const [u, v] of [[f.a, f.b], [f.b, f.c], [f.c, f.a]]) {
        const rk = key(v, u);
        if (edges.has(rk)) edges.delete(rk);
        else edges.set(key(u, v), [u, v]);
      }
      f.alive = false;
    }
    for (const [u, v] of edges.values()) {
      const t = makeTri(u, v, p);
      // makeTri orients by the interior point; keep the horizon winding when it agrees.
      tris.push(t);
    }
  }

  const alive = tris.filter(t => t.alive);
  // Triangle adjacency through directed edges.
  const edgeOwner = new Map<number, number>();
  alive.forEach((t, i) => { edgeOwner.set(key(t.a, t.b), i); edgeOwner.set(key(t.b, t.c), i); edgeOwner.set(key(t.c, t.a), i); });

  // Merge coplanar neighbours with union-find.
  const parent = alive.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const planeTol = 10 * eps;
  alive.forEach((t, i) => {
    for (const [u, v, w] of [[t.a, t.b, t.c], [t.b, t.c, t.a], [t.c, t.a, t.b]]) {
      const j = edgeOwner.get(key(v, u));
      if (j === undefined || j <= i) continue;
      const s = alive[j];
      const dot = t.nx * s.nx + t.ny * s.ny + t.nz * s.nz;
      // Opposite vertex of s against t's plane, and w against s's plane.
      const o = s.a !== u && s.a !== v ? s.a : s.b !== u && s.b !== v ? s.b : s.c;
      const d1 = Math.abs(t.nx * px(o) + t.ny * py(o) + t.nz * pz(o) - t.d);
      const d2 = Math.abs(s.nx * px(w) + s.ny * py(w) + s.nz * pz(w) - s.d);
      if (dot > 1 - 1e-6 || (dot > 0.999 && d1 < planeTol && d2 < planeTol)) {
        const ri = find(i), rj = find(j);
        if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj);
      }
    }
  });

  // Boundary loop of each group.
  const groups = new Map<number, number[]>();
  alive.forEach((_, i) => { const r = find(i); let g = groups.get(r); if (!g) { g = []; groups.set(r, g); } g.push(i); });
  const polys: number[][] = [];
  for (const members of groups.values()) {
    const root = find(members[0]);
    const next = new Map<number, number>();
    for (const i of members) {
      const t = alive[i];
      for (const [u, v] of [[t.a, t.b], [t.b, t.c], [t.c, t.a]]) {
        const j = edgeOwner.get(key(v, u));
        if (j === undefined || find(j) !== root) next.set(u, v);
      }
    }
    const start = next.keys().next().value as number;
    const loop: number[] = [start];
    let cur = next.get(start)!;
    let guard = 0;
    while (cur !== start && guard++ < 10000) { loop.push(cur); cur = next.get(cur)!; if (cur === undefined) break; }
    // Drop collinear vertices (points on an edge of the merged polygon).
    let changed = true;
    while (changed && loop.length > 3) {
      changed = false;
      for (let k = 0; k < loop.length; k++) {
        const a = loop[(k + loop.length - 1) % loop.length], b = loop[k], c = loop[(k + 1) % loop.length];
        const e1x = px(b) - px(a), e1y = py(b) - py(a), e1z = pz(b) - pz(a);
        const e2x = px(c) - px(b), e2y = py(c) - py(b), e2z = pz(c) - pz(b);
        const cx = e1y * e2z - e1z * e2y, cy = e1z * e2x - e1x * e2z, cz = e1x * e2y - e1y * e2x;
        const l1 = Math.sqrt(e1x * e1x + e1y * e1y + e1z * e1z), l2 = Math.sqrt(e2x * e2x + e2y * e2y + e2z * e2z);
        if (Math.sqrt(cx * cx + cy * cy + cz * cz) <= 1e-9 * l1 * l2 + eps * Math.max(l1, l2) * 1e-3) {
          loop.splice(k, 1); changed = true; break;
        }
      }
    }
    if (loop.length >= 3) polys.push(loop);
  }

  // Re-index the vertices that faces use.
  const remap = new Int32Array(n).fill(-1);
  const verts: number[] = [];
  for (const poly of polys) for (const v of poly) if (remap[v] < 0) { remap[v] = verts.length / 3; verts.push(px(v), py(v), pz(v)); }
  const vertexCount = verts.length / 3;
  const faceCount = polys.length;
  const planes = new Float64Array(faceCount * 4);
  const faceStart = new Int32Array(faceCount + 1);
  const faceVertsList: number[] = [];
  polys.forEach((poly, f) => {
    faceStart[f] = faceVertsList.length;
    // Newell normal of the polygon.
    let fx = 0, fy = 0, fz = 0, cx = 0, cy = 0, cz = 0;
    for (let k = 0; k < poly.length; k++) {
      const a = poly[k], b = poly[(k + 1) % poly.length];
      fx += (py(a) - py(b)) * (pz(a) + pz(b));
      fy += (pz(a) - pz(b)) * (px(a) + px(b));
      fz += (px(a) - px(b)) * (py(a) + py(b));
      cx += px(a); cy += py(a); cz += pz(a);
      faceVertsList.push(remap[a]);
    }
    const l = Math.sqrt(fx * fx + fy * fy + fz * fz);
    fx /= l; fy /= l; fz /= l;
    // Offset at the outermost vertex so the polygon never lies outside its plane.
    let d = -Infinity;
    for (const a of poly) d = Math.max(d, fx * px(a) + fy * py(a) + fz * pz(a));
    planes[4 * f] = fx; planes[4 * f + 1] = fy; planes[4 * f + 2] = fz; planes[4 * f + 3] = d;
  });
  faceStart[faceCount] = faceVertsList.length;
  const faceVerts = Int32Array.from(faceVertsList);

  // Unique edges with their two faces.
  const edgeMap = new Map<number, number>();
  const ev: number[] = [], ef: number[] = [];
  for (let f = 0; f < faceCount; f++) {
    const s0 = faceStart[f], s1 = faceStart[f + 1];
    for (let k = s0; k < s1; k++) {
      const a = faceVerts[k], b = faceVerts[k + 1 < s1 ? k + 1 : s0];
      const lo = Math.min(a, b), hi = Math.max(a, b);
      const ek = lo * vertexCount + hi;
      const e = edgeMap.get(ek);
      if (e === undefined) { edgeMap.set(ek, ev.length / 2); ev.push(lo, hi); ef.push(f, -1); }
      else ef[2 * e + 1] = f;
    }
  }
  const edgeCount = ev.length / 2;

  const vfLists: number[][] = Array.from({ length: vertexCount }, () => []);
  for (let f = 0; f < faceCount; f++) for (let k = faceStart[f]; k < faceStart[f + 1]; k++) vfLists[faceVerts[k]].push(f);
  const nbLists: number[][] = Array.from({ length: vertexCount }, () => []);
  for (let e = 0; e < edgeCount; e++) { nbLists[ev[2 * e]].push(ev[2 * e + 1]); nbLists[ev[2 * e + 1]].push(ev[2 * e]); }
  const flatten = (lists: number[][]): [Int32Array, Int32Array] => {
    const start = new Int32Array(lists.length + 1);
    const out: number[] = [];
    lists.forEach((l, i) => { start[i] = out.length; out.push(...l); });
    start[lists.length] = out.length;
    return [start, Int32Array.from(out)];
  };
  const [vertexFaceStart, vertexFaces] = flatten(vfLists);
  const [neighborStart, neighbors] = flatten(nbLists);

  return {
    vertexCount, vertices: Float64Array.from(verts), faceCount, planes, faceStart, faceVerts,
    edgeCount, edgeVerts: Int32Array.from(ev), edgeFaces: Int32Array.from(ef),
    vertexFaceStart, vertexFaces, neighborStart, neighbors,
  };
}

/** Hull data for a box, used where boxes are treated as general polytopes. */
export function boxHullData(hx: number, hy: number, hz: number): HullData {
  const pts: number[] = [];
  for (const x of [-hx, hx]) for (const y of [-hy, hy]) for (const z of [-hz, hz]) pts.push(x, y, z);
  return buildHull(pts);
}
