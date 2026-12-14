// Residual interpenetration, measured the same way for every engine from the
// final poses alone (no engine's contact query is involved).
//
// For two convex solids A and B the penetration depth is the shortest
// translation that separates them: the distance from the origin to the
// boundary of the Minkowski difference D = A − B, which is
//
//   depth = min over unit n of  h_A(n) + h_B(−n)        (h = support function)
//
// positive when they overlap; when they do not, the same minimum is minus
// their distance. Support functions are exact here: box  n·c + Σ e_i |n·a_i|,
// cylinder  n·c + hh |n·a| + r |n − (n·a) a|,  sphere  n·c + r.
//
//   - box against box: the minimum is attained at one of the 15 separating-axis
//     candidates (the faces of D), so it is computed exactly from those;
//   - any pair with a cylinder or sphere: D has curved faces, so the minimum
//     is found numerically: 642 seed directions spread over the sphere plus the
//     solids' own axes and the line between their centres, then the best seeds
//     refined by Nelder–Mead on the sphere with restarts. Every evaluated
//     direction gives an upper bound of the true depth (a minimum over
//     directions can only be overestimated), so the refinement can only err by
//     reporting a slightly deeper overlap; test/bench/overlap.test.ts checks it
//     against hand-built overlaps of known depth and against the exact box
//     result on random box pairs.
//
// Shapes are the scene's nominal shapes: an engine that rounds its collision
// shapes or builds them from facets is measured against what the scene asked
// for (and the flat-contact columns, where rounding plays no part, separate
// that from what its solver leaves behind).

import type { PShape } from './scenes.ts';

export interface Solid {
  kind: 'box' | 'cylinder' | 'sphere' | 'capsule' | 'hull' | 'compound';
  /** Centre. */
  c: Float64Array;
  /** Local x, y, z axes in world space (rows of the rotation's transpose): ax, ay, az at 0, 3, 6. */
  axes: Float64Array;
  /** box: half extents; cylinder and capsule: radius, half height (axis = local y); sphere: radius. */
  e: Float64Array;
  /** Bounding-sphere radius. */
  bound: number;
  /** Hull: its points in world space. */
  pts?: Float64Array;
  /** Compound: its children in world space (the depth of a pair is the deepest pair of children). */
  parts?: Solid[];
}

export function solidOf(shape: PShape, pose: ArrayLike<number>): Solid {
  const [px, py, pz, x, y, z, w] = [pose[0], pose[1], pose[2], pose[3], pose[4], pose[5], pose[6]];
  const l = Math.hypot(x, y, z, w) || 1;
  const qx = x / l, qy = y / l, qz = z / l, qw = w / l;
  // Columns of the rotation matrix: images of the local x, y and z axes.
  const axes = new Float64Array([
    1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qw * qz), 2 * (qx * qz - qw * qy),
    2 * (qx * qy - qw * qz), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qw * qx),
    2 * (qx * qz + qw * qy), 2 * (qy * qz - qw * qx), 1 - 2 * (qx * qx + qy * qy),
  ]);
  const c = new Float64Array([px, py, pz]);
  if (shape.kind === 'box') return { kind: 'box', c, axes, e: new Float64Array([shape.hx, shape.hy, shape.hz]), bound: Math.hypot(shape.hx, shape.hy, shape.hz) };
  if (shape.kind === 'cylinder') return { kind: 'cylinder', c, axes, e: new Float64Array([shape.r, shape.hh]), bound: Math.hypot(shape.r, shape.hh) };
  if (shape.kind === 'sphere') return { kind: 'sphere', c, axes, e: new Float64Array([shape.r]), bound: shape.r };
  if (shape.kind === 'capsule') return { kind: 'capsule', c, axes, e: new Float64Array([shape.r, shape.hh]), bound: shape.r + shape.hh };
  if (shape.kind === 'hull') {
    const n = shape.points.length / 3, pts = new Float64Array(3 * n);
    let bound = 0;
    for (let i = 0; i < n; i++) {
      const x0 = shape.points[3 * i], y0 = shape.points[3 * i + 1], z0 = shape.points[3 * i + 2];
      bound = Math.max(bound, Math.hypot(x0, y0, z0));
      for (let k = 0; k < 3; k++) pts[3 * i + k] = c[k] + axes[k] * x0 + axes[3 + k] * y0 + axes[6 + k] * z0;
    }
    return { kind: 'hull', c, axes, e: new Float64Array(0), bound, pts };
  }
  if (shape.kind === 'compound') {
    const parts = shape.children.map(ch => {
      const p = [0, 1, 2].map(k => c[k] + axes[k] * ch.p[0] + axes[3 + k] * ch.p[1] + axes[6 + k] * ch.p[2]);
      return solidOf(ch.shape, [...p, ...mulQuat([qx, qy, qz, qw], ch.q)]);
    });
    const bound = Math.max(...parts.map(s => Math.hypot(s.c[0] - c[0], s.c[1] - c[1], s.c[2] - c[2]) + s.bound));
    return { kind: 'compound', c, axes, e: new Float64Array(0), bound, parts };
  }
  throw new Error(`overlap: a ${shape.kind} is a static surface, not a convex solid`);
}

function mulQuat(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

/** Support function h(n) = max over the solid of n·x, for a unit n. */
export function support(s: Solid, nx: number, ny: number, nz: number): number {
  const a = s.axes, e = s.e;
  const base = nx * s.c[0] + ny * s.c[1] + nz * s.c[2];
  if (s.kind === 'box') {
    return base + e[0] * Math.abs(nx * a[0] + ny * a[1] + nz * a[2]) + e[1] * Math.abs(nx * a[3] + ny * a[4] + nz * a[5]) + e[2] * Math.abs(nx * a[6] + ny * a[7] + nz * a[8]);
  }
  if (s.kind === 'cylinder') {
    const d = nx * a[3] + ny * a[4] + nz * a[5];
    const px = nx - d * a[3], py = ny - d * a[4], pz = nz - d * a[5];
    return base + e[1] * Math.abs(d) + e[0] * Math.sqrt(px * px + py * py + pz * pz);
  }
  if (s.kind === 'capsule') return base + e[1] * Math.abs(nx * a[3] + ny * a[4] + nz * a[5]) + e[0];
  if (s.kind === 'hull') {
    const p = s.pts!;
    let best = -Infinity;
    for (let i = 0; i < p.length; i += 3) best = Math.max(best, nx * p[i] + ny * p[i + 1] + nz * p[i + 2]);
    return best;
  }
  if (s.kind === 'compound') {
    let best = -Infinity;
    for (const part of s.parts!) best = Math.max(best, support(part, nx, ny, nz));
    return best;
  }
  return base + e[0];
}

/** The point of a convex solid (not a compound) furthest along the unit n, into out. */
export function supportPoint(s: Solid, nx: number, ny: number, nz: number, out: number[]): void {
  const a = s.axes, e = s.e;
  out[0] = s.c[0]; out[1] = s.c[1]; out[2] = s.c[2];
  const add = (k: number, f: number): void => { out[0] += a[3 * k] * f; out[1] += a[3 * k + 1] * f; out[2] += a[3 * k + 2] * f; };
  const dot = (k: number): number => nx * a[3 * k] + ny * a[3 * k + 1] + nz * a[3 * k + 2];
  if (s.kind === 'box') { for (let k = 0; k < 3; k++) add(k, e[k] * Math.sign(dot(k))); return; }
  if (s.kind === 'sphere') { out[0] += nx * e[0]; out[1] += ny * e[0]; out[2] += nz * e[0]; return; }
  if (s.kind === 'capsule') { add(1, e[1] * Math.sign(dot(1))); out[0] += nx * e[0]; out[1] += ny * e[0]; out[2] += nz * e[0]; return; }
  if (s.kind === 'cylinder') {
    const d = dot(1);
    add(1, e[1] * Math.sign(d));
    const px = nx - d * a[3], py = ny - d * a[4], pz = nz - d * a[5], l = Math.hypot(px, py, pz);
    if (l > 1e-12) { out[0] += (px / l) * e[0]; out[1] += (py / l) * e[0]; out[2] += (pz / l) * e[0]; }
    return;
  }
  if (s.kind === 'hull') {
    const p = s.pts!;
    let best = -Infinity;
    for (let i = 0; i < p.length; i += 3) {
      const v = nx * p[i] + ny * p[i + 1] + nz * p[i + 2];
      if (v > best) { best = v; out[0] = p[i]; out[1] = p[i + 1]; out[2] = p[i + 2]; }
    }
    return;
  }
  throw new Error('overlap: the support point of a compound is per child');
}

/** h_A(n) + h_B(−n) for a unit n: how far A and B overlap along n (negative: separated along n). */
function along(a: Solid, b: Solid, nx: number, ny: number, nz: number): number {
  return support(a, nx, ny, nz) + support(b, -nx, -ny, -nz);
}

export interface Depth {
  /** Penetration depth in metres (> 0 overlap); ≤ 0 means no overlap (then not a distance in general). */
  depth: number;
  /** Separating direction (unit) for the depth. */
  n: [number, number, number];
  /** Flat contact: the direction is a face normal of one solid (box face or cylinder cap) and parallel to a face of the other. */
  flat: boolean;
}

const FLAT_COS = Math.cos((2 * Math.PI) / 180);

/** Whether direction n is within 2° of a face normal (box face, cylinder cap) of s. */
function isFaceNormal(s: Solid, n: number[]): boolean {
  const a = s.axes;
  if (s.kind === 'box') {
    for (let k = 0; k < 3; k++) if (Math.abs(n[0] * a[3 * k] + n[1] * a[3 * k + 1] + n[2] * a[3 * k + 2]) > FLAT_COS) return true;
    return false;
  }
  if (s.kind === 'cylinder') return Math.abs(n[0] * a[3] + n[1] * a[4] + n[2] * a[5]) > FLAT_COS;
  return false;
}

/** Exact depth of two boxes over the 15 separating-axis candidates. */
function boxBox(a: Solid, b: Solid): Depth {
  let best = Infinity;
  let bn: [number, number, number] = [0, 1, 0];
  const test = (x: number, y: number, z: number): void => {
    const l = Math.hypot(x, y, z);
    if (l < 1e-9) return;
    x /= l; y /= l; z /= l;
    const plus = along(a, b, x, y, z), minus = along(a, b, -x, -y, -z);
    if (plus < best) { best = plus; bn = [x, y, z]; }
    if (minus < best) { best = minus; bn = [-x, -y, -z]; }
  };
  const A = a.axes, B = b.axes;
  for (let i = 0; i < 3; i++) test(A[3 * i], A[3 * i + 1], A[3 * i + 2]);
  for (let i = 0; i < 3; i++) test(B[3 * i], B[3 * i + 1], B[3 * i + 2]);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    const ux = A[3 * i], uy = A[3 * i + 1], uz = A[3 * i + 2], vx = B[3 * j], vy = B[3 * j + 1], vz = B[3 * j + 2];
    test(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  return { depth: best, n: bn, flat: isFaceNormal(a, bn) && isFaceNormal(b, bn) };
}

// 642 well-spread seed directions (Fibonacci sphere).
const SEEDS = (() => {
  const n = 642, out = new Float64Array(n * 3), g = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n, r = Math.sqrt(1 - y * y);
    out[3 * i] = Math.cos(g * i) * r; out[3 * i + 1] = y; out[3 * i + 2] = Math.sin(g * i) * r;
  }
  return out;
})();

/** Nelder–Mead on the sphere around n0 (tangent-plane coordinates), from an initial step `size`. */
function refine(f: (x: number, y: number, z: number) => number, n0: number[], size: number): { v: number; n: number[] } {
  // Tangent basis.
  const [x, y, z] = n0;
  const t1 = Math.abs(x) < 0.9 ? [0, -z, y] : [-y, x, 0];
  const l1 = Math.hypot(t1[0], t1[1], t1[2]);
  t1[0] /= l1; t1[1] /= l1; t1[2] /= l1;
  const t2 = [y * t1[2] - z * t1[1], z * t1[0] - x * t1[2], x * t1[1] - y * t1[0]];
  const dir = (u: number, v: number): number[] => {
    const dx = x + u * t1[0] + v * t2[0], dy = y + u * t1[1] + v * t2[1], dz = z + u * t1[2] + v * t2[2];
    const l = Math.hypot(dx, dy, dz);
    return [dx / l, dy / l, dz / l];
  };
  const g = (p: number[]): number => { const d = dir(p[0], p[1]); return f(d[0], d[1], d[2]); };
  let simplex = [[0, 0], [size, 0], [0, size]];
  let vals = simplex.map(g);
  for (let it = 0; it < 400; it++) {
    const order = [0, 1, 2].sort((i, j) => vals[i] - vals[j]);
    simplex = order.map(i => simplex[i]); vals = order.map(i => vals[i]);
    const diam = Math.max(Math.hypot(simplex[1][0] - simplex[0][0], simplex[1][1] - simplex[0][1]), Math.hypot(simplex[2][0] - simplex[0][0], simplex[2][1] - simplex[0][1]));
    if (diam < 1e-12) break;
    const cx = (simplex[0][0] + simplex[1][0]) / 2, cy = (simplex[0][1] + simplex[1][1]) / 2;
    const xr = [cx + (cx - simplex[2][0]), cy + (cy - simplex[2][1])], fr = g(xr);
    if (fr < vals[0]) {
      const xe = [cx + 2 * (cx - simplex[2][0]), cy + 2 * (cy - simplex[2][1])], fe = g(xe);
      if (fe < fr) { simplex[2] = xe; vals[2] = fe; } else { simplex[2] = xr; vals[2] = fr; }
    } else if (fr < vals[1]) { simplex[2] = xr; vals[2] = fr; }
    else {
      const xc = fr < vals[2] ? [cx + 0.5 * (xr[0] - cx), cy + 0.5 * (xr[1] - cy)] : [cx + 0.5 * (simplex[2][0] - cx), cy + 0.5 * (simplex[2][1] - cy)];
      const fc = g(xc);
      if (fc < Math.min(fr, vals[2])) { simplex[2] = xc; vals[2] = fc; }
      else {
        for (const k of [1, 2]) { simplex[k] = [simplex[0][0] + 0.5 * (simplex[k][0] - simplex[0][0]), simplex[0][1] + 0.5 * (simplex[k][1] - simplex[0][1])]; vals[k] = g(simplex[k]); }
      }
    }
  }
  const k = vals.indexOf(Math.min(...vals));
  return { v: vals[k], n: dir(simplex[k][0], simplex[k][1]) };
}

/** Numerical depth for pairs with curved faces (see the header); exported so tests can hold it against the exact box result. */
export function numericPenetration(a: Solid, b: Solid): Depth {
  const f = (x: number, y: number, z: number): number => along(a, b, x, y, z);
  const cand: { v: number; n: number[] }[] = [];
  const push = (x: number, y: number, z: number): void => {
    const l = Math.hypot(x, y, z);
    if (l < 1e-12) return;
    x /= l; y /= l; z /= l;
    cand.push({ v: f(x, y, z), n: [x, y, z] }, { v: f(-x, -y, -z), n: [-x, -y, -z] });
  };
  for (let i = 0; i < SEEDS.length; i += 3) push(SEEDS[i], SEEDS[i + 1], SEEDS[i + 2]);
  for (const s of [a, b]) for (let k = 0; k < 3; k++) push(s.axes[3 * k], s.axes[3 * k + 1], s.axes[3 * k + 2]);
  push(b.c[0] - a.c[0], b.c[1] - a.c[1], b.c[2] - a.c[2]);
  // Cross products of the axes (edge against edge, rim against rim).
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    const u = a.axes.subarray(3 * i, 3 * i + 3), v = b.axes.subarray(3 * j, 3 * j + 3);
    push(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
  }
  cand.sort((p, q) => p.v - q.v);
  // Clearly separated along some direction: no overlap, no refinement needed.
  if (cand[0].v < -1e-3) return { depth: cand[0].v, n: cand[0].n as [number, number, number], flat: false };
  let best = cand[0];
  // Refine the best few seeds that are at least ~8° apart, each with restarts.
  const picked: number[][] = [];
  for (const c of cand) {
    if (picked.length >= 6) break;
    if (picked.some(p => p[0] * c.n[0] + p[1] * c.n[1] + p[2] * c.n[2] > 0.99)) continue;
    picked.push(c.n);
    let r = refine(f, c.n, 0.05);
    for (const size of [1e-3, 1e-5, 1e-7]) {
      const r2 = refine(f, r.n, size);
      if (r2.v < r.v) r = r2;
    }
    if (r.v < best.v) best = r;
  }
  const n = best.n as [number, number, number];
  return { depth: best.v, n, flat: isFaceNormal(a, n) && isFaceNormal(b, n) };
}

/** Penetration depth of two solids (exact for box pairs, numerical otherwise). */
export function penetration(a: Solid, b: Solid): Depth {
  const dx = b.c[0] - a.c[0], dy = b.c[1] - a.c[1], dz = b.c[2] - a.c[2];
  const gap = Math.hypot(dx, dy, dz) - a.bound - b.bound;
  if (gap > 0) return { depth: -gap, n: [0, 1, 0], flat: false };
  if (a.parts || b.parts) {
    // Compounds: the deepest pair of children.
    let best: Depth | null = null;
    for (const pa of a.parts ?? [a]) for (const pb of b.parts ?? [b]) {
      const d = penetration(pa, pb);
      if (!best || d.depth > best.depth) best = d;
    }
    return best!;
  }
  if (a.kind === 'box' && b.kind === 'box') return boxBox(a, b);
  return numericPenetration(a, b);
}

export interface OverlapSummary {
  /** Pairs whose bounding spheres touch (the candidates examined). */
  pairsExamined: number;
  /** Deepest overlap over all pairs, metres (0 if none). */
  maxDepth: number;
  /** Pairs deeper than 0.1, 0.5 and 1 mm. */
  over: { '0.1mm': number; '0.5mm': number; '1mm': number };
  /** The same over flat contacts only (face on face, cap on cap or cap on face): shape rounding plays no part there. */
  flatMaxDepth: number;
  flatOver: { '0.1mm': number; '0.5mm': number; '1mm': number };
  /** The deepest pair (scene body indices). */
  deepest: { a: number; b: number; depthMm: number; flat: boolean } | null;
}

/**
 * Overlaps among `solids` (scene order). Pairs of two static bodies are skipped, and pairs for which
 * `skip` is true (bodies a joint keeps from colliding). Uniform grid on the bounding spheres, so the
 * cost stays near-linear for piles.
 */
export function measureOverlaps(solids: (Solid | null)[], dynamic: boolean[], skip?: (i: number, j: number) => boolean): OverlapSummary {
  const out: OverlapSummary = { pairsExamined: 0, maxDepth: 0, over: { '0.1mm': 0, '0.5mm': 0, '1mm': 0 }, flatMaxDepth: 0, flatOver: { '0.1mm': 0, '0.5mm': 0, '1mm': 0 }, deepest: null };
  const big: number[] = [], small: number[] = [];
  let cell = 0;
  for (let i = 0; i < solids.length; i++) {
    const s = solids[i];
    if (!s) continue;
    if (!dynamic[i]) big.push(i); else { small.push(i); cell = Math.max(cell, 2 * s.bound); }
  }
  const count = (i: number, j: number): void => {
    if (skip?.(i, j)) return;
    const a = solids[i]!, b = solids[j]!;
    out.pairsExamined++;
    const d = penetration(a, b);
    if (d.depth <= 0) return;
    const bump = (o: OverlapSummary['over']): void => { if (d.depth > 1e-4) o['0.1mm']++; if (d.depth > 5e-4) o['0.5mm']++; if (d.depth > 1e-3) o['1mm']++; };
    bump(out.over);
    if (d.flat) { bump(out.flatOver); out.flatMaxDepth = Math.max(out.flatMaxDepth, d.depth); }
    if (d.depth > out.maxDepth) { out.maxDepth = d.depth; out.deepest = { a: i, b: j, depthMm: +(d.depth * 1000).toFixed(4), flat: d.flat }; }
  };
  // Dynamic against static (few, large statics): every pair whose bounding spheres touch.
  for (const i of small) for (const j of big) {
    const a = solids[i]!, b = solids[j]!;
    if (Math.hypot(a.c[0] - b.c[0], a.c[1] - b.c[1], a.c[2] - b.c[2]) <= a.bound + b.bound) count(i, j);
  }
  // Dynamic against dynamic through a hash grid of cell = largest dynamic diameter.
  const grid = new Map<string, number[]>();
  const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;
  for (const i of small) {
    const c = solids[i]!.c;
    const k = key(Math.floor(c[0] / cell), Math.floor(c[1] / cell), Math.floor(c[2] / cell));
    let l = grid.get(k);
    if (!l) grid.set(k, l = []);
    l.push(i);
  }
  for (const i of small) {
    const a = solids[i]!, gx = Math.floor(a.c[0] / cell), gy = Math.floor(a.c[1] / cell), gz = Math.floor(a.c[2] / cell);
    for (let x = gx - 1; x <= gx + 1; x++) for (let y = gy - 1; y <= gy + 1; y++) for (let z = gz - 1; z <= gz + 1; z++) {
      for (const j of grid.get(key(x, y, z)) ?? []) {
        if (j <= i) continue;
        const b = solids[j]!;
        if (Math.hypot(a.c[0] - b.c[0], a.c[1] - b.c[1], a.c[2] - b.c[2]) <= a.bound + b.bound) count(i, j);
      }
    }
  }
  return out;
}
