// Shape casts and closest points against triangle meshes and heightfields, compared with slow references written here:
// exact distances (spheres, capsules) or separating-axis overlap (boxes, hulls) over every triangle, no hierarchy,
// stepped densely along the sweep and refined by bisection. Triangles are one-sided as the contacts are: a probe whose
// centre starts behind a triangle, or that first touches it from the side, passes through it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S, rng, axisAngle } from './helpers.ts';
import { PointHit, ShapeHit } from '../../src/physics/queries.ts';
import { heightfield, triangleMesh } from '../../src/physics/mesh-builder.ts';
import { heightfieldTriangle } from '../../src/physics/heightfield.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import type { Shape } from '../../src/physics/shapes.ts';

type V = [number, number, number];
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V, k: number): V => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: V, b: V): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V): number => Math.sqrt(dot(a, a));
const unit = (a: V): V => mul(a, 1 / len(a));

function rotate(q: number[], v: V): V {
  const [x, y, z, w] = q;
  const t = mul(cross([x, y, z], v), 2);
  return add(add(v, mul(t, w)), cross([x, y, z], t));
}

function randomQuat(r: () => number): number[] {
  const a = unit([r() - 0.5, r() - 0.5, r() - 0.5 + 1e-3]);
  return axisAngle(a[0], a[1], a[2], r() * 2 * Math.PI);
}

/** Closest point on triangle abc to p (Ericson §5.1.5, written out for the reference). */
function closestOnTriangle(p: V, a: V, b: V, c: V): V {
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;
  const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return add(a, mul(ab, d1 / (d1 - d3)));
  const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return add(a, mul(ac, d2 / (d2 - d6)));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return add(b, mul(sub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6))));
  const den = 1 / (va + vb + vc);
  return add(a, add(mul(ab, vb * den), mul(ac, vc * den)));
}

/** Closest points of segments p1q1 and p2q2. */
function closestSegments(p1: V, q1: V, p2: V, q2: V): [V, V] {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  let s = 0, t = 0;
  if (a <= 1e-30 && e <= 1e-30) return [p1, p2];
  if (a <= 1e-30) t = Math.min(1, Math.max(0, f / e));
  else {
    const c = dot(d1, r);
    if (e <= 1e-30) s = Math.min(1, Math.max(0, -c / a));
    else {
      const b = dot(d1, d2), den = a * e - b * b;
      s = den > 0 ? Math.min(1, Math.max(0, (b * f - c * e) / den)) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = Math.min(1, Math.max(0, -c / a)); } else if (t > 1) { t = 1; s = Math.min(1, Math.max(0, (b - c) / a)); }
    }
  }
  return [add(p1, mul(d1, s)), add(p2, mul(d2, t))];
}

/** Closest points of segment pq and triangle abc: [on the segment, on the triangle]. */
function closestSegmentTriangle(p: V, q: V, a: V, b: V, c: V): [V, V] {
  const n = cross(sub(b, a), sub(c, a));
  const dp = dot(sub(p, a), n), dq = dot(sub(q, a), n);
  if ((dp <= 0 && dq >= 0) || (dp >= 0 && dq <= 0)) {
    const s = dp === dq ? 0 : dp / (dp - dq), x = add(p, mul(sub(q, p), s));
    if (len(sub(closestOnTriangle(x, a, b, c), x)) < 1e-12) return [x, x];
  }
  let best: [V, V] = [p, closestOnTriangle(p, a, b, c)];
  const consider = (pair: [V, V]): void => { if (len(sub(pair[0], pair[1])) < len(sub(best[0], best[1]))) best = pair; };
  consider([q, closestOnTriangle(q, a, b, c)]);
  for (const [e0, e1] of [[a, b], [b, c], [c, a]] as const) consider(closestSegments(p, q, e0, e1));
  return best;
}

/** A probe of the test: an engine shape and its reference description at a pose. */
interface Probe {
  shape: Shape;
  q: number[];
  /** Corners of the core (boxes and hulls), local; empty for spheres and capsules. */
  points: V[];
  /** Local face normals and edge directions of a polytope core: the separating axes. */
  faces: V[];
  edges: V[];
  /** Capsule half segment, 0 for a sphere. */
  half: number;
  radius: number;
  /** Largest distance from the centre to the surface. */
  reach: number;
}

/** Face normals of the hull of points, by brute force over all triples. */
function hullFaces(points: V[]): V[] {
  const out: V[] = [];
  for (let i = 0; i < points.length; i++) for (let j = i + 1; j < points.length; j++) for (let k = j + 1; k < points.length; k++) {
    const n0 = cross(sub(points[j], points[i]), sub(points[k], points[i]));
    if (len(n0) < 1e-9) continue;
    const n = unit(n0), d = points.map(p => dot(sub(p, points[i]), n));
    if (d.every(x => x <= 1e-9)) out.push(n); else if (d.every(x => x >= -1e-9)) out.push(mul(n, -1));
  }
  return out;
}

function probes(r: () => number): Probe[] {
  const hull: V[] = [[0.4, 0, 0], [-0.3, 0.1, 0.05], [0, 0.45, -0.1], [0.05, -0.35, 0.1], [0.1, 0.05, 0.4], [-0.1, -0.05, -0.38]];
  const pairs: V[] = [];
  for (let i = 0; i < hull.length; i++) for (let j = i + 1; j < hull.length; j++) pairs.push(sub(hull[j], hull[i]));
  const corners: V[] = [];
  for (const x of [-0.35, 0.35]) for (const y of [-0.2, 0.2]) for (const z of [-0.25, 0.25]) corners.push([x, y, z]);
  const axes: V[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  return [
    { shape: S.sphereShape(0.3), q: [0, 0, 0, 1], points: [], faces: [], edges: [], half: 0, radius: 0.3, reach: 0.3 },
    { shape: S.capsuleShape(0.25, 0.6), q: randomQuat(r), points: [], faces: [], edges: [], half: 0.3, radius: 0.25, reach: 0.55 },
    { shape: S.boxShape(0.7, 0.4, 0.5), q: randomQuat(r), points: corners, faces: axes, edges: axes, half: 0, radius: 0, reach: 0.5 },
    { shape: S.convexHull(hull.flat()), q: randomQuat(r), points: hull, faces: hullFaces(hull), edges: pairs, half: 0, radius: 0, reach: 0.46 },
  ];
}

/** Separation of probe and triangle at centre c: a distance for round probes, a separating-axis gap for polytopes. */
function gap(p: Probe, c: V, tri: V[]): { sep: number; n: V } {
  if (p.points.length === 0) {
    const axis = rotate(p.q, [0, p.half, 0]);
    const [s, t] = closestSegmentTriangle(sub(c, axis), add(c, axis), tri[0], tri[1], tri[2]);
    const d = sub(s, t), l = len(d);
    return { sep: l - p.radius, n: l > 0 ? mul(d, 1 / l) : unit(cross(sub(tri[1], tri[0]), sub(tri[2], tri[0]))) };
  }
  const pts = p.points.map(v => add(c, rotate(p.q, v)));
  const axes: V[] = [cross(sub(tri[1], tri[0]), sub(tri[2], tri[0])), ...p.faces.map(f => rotate(p.q, f))];
  for (const e of p.edges) for (let k = 0; k < 3; k++) axes.push(cross(rotate(p.q, e), sub(tri[(k + 1) % 3], tri[k])));
  let sep = -Infinity, n: V = [0, 1, 0];
  for (const a0 of axes) {
    const l = len(a0);
    if (l < 1e-9) continue;
    const a = mul(a0, 1 / l);
    let p0 = Infinity, p1 = -Infinity, t0 = Infinity, t1 = -Infinity;
    for (const v of pts) { const d = dot(v, a); p0 = Math.min(p0, d); p1 = Math.max(p1, d); }
    for (const v of tri) { const d = dot(v, a); t0 = Math.min(t0, d); t1 = Math.max(t1, d); }
    if (p0 - t1 > sep) { sep = p0 - t1; n = a; }
    if (t0 - p1 > sep) { sep = t0 - p1; n = mul(a, -1); }
  }
  return { sep, n };
}

/**
 * The reference sweep against one triangle: the first time the probe touches it, or Infinity; Infinity also when the
 * probe's centre starts behind it or the first touch comes from its side or back.
 */
function referenceSweep(p: Probe, from: V, u: V, maxDistance: number, tri: V[]): { t: number; n: V } {
  const tn = unit(cross(sub(tri[1], tri[0]), sub(tri[2], tri[0])));
  if (dot(sub(from, tri[0]), tn) < 0) return { t: Infinity, n: tn };
  const at = (t: number): { sep: number; n: V } => gap(p, add(from, mul(u, t)), tri);
  if (at(0).sep <= 0) return { t: Infinity, n: tn };
  // Both separations are lower bounds on the distance (exact for round probes), so a step of their size cannot pass
  // a contact; a polytope's separating-axis gap can be far below its distance, so it steps at least 0.2 mm.
  const least = p.points.length === 0 ? 1e-9 : 2e-4;
  let a = 0, b = -1;
  for (let t = 0, steps = 0; t <= maxDistance && steps < 200_000; steps++) {
    const s = at(t).sep;
    if (s <= 1e-10) { b = t; break; }
    a = t;
    if (t === maxDistance) break;
    t = Math.min(maxDistance, t + Math.max(s, least));
  }
  if (b < 0) return { t: Infinity, n: tn };
  for (let i = 0; i < 60; i++) { const m = 0.5 * (a + b); if (at(m).sep > 0) a = m; else b = m; }
  const n = at(a).n;
  if (dot(n, tn) <= 1e-6) return { t: Infinity, n };
  return { t: b, n };
}

function worldTriangles(w: World, shape: Shape, position: V, q: number[]): V[][] {
  const out: V[][] = [];
  const tri = new Float64Array(9);
  const count = shape.mesh ? shape.mesh.triangleCount : 2 * (shape.heightfield!.cols - 1) * (shape.heightfield!.rows - 1);
  for (let t = 0; t < count; t++) {
    if (shape.mesh) {
      const m = shape.mesh;
      for (let k = 0; k < 9; k++) tri[k] = m.vertices[3 * m.indices[3 * t + Math.floor(k / 3)] + k % 3];
    } else heightfieldTriangle(shape.heightfield!, t, tri, 0);
    out.push([0, 3, 6].map(o => add(position, rotate(q, [tri[o], tri[o + 1], tri[o + 2]]))));
  }
  void w;
  return out;
}

function compareSweeps(label: string, w: World, triangles: V[][], cases: number, seed: number, aim: () => { from: V; to: V }): number {
  const r = rng(seed);
  const hit = new ShapeHit();
  let compared = 0, hits = 0;
  for (const p of probes(r)) {
    for (let k = 0; k < cases; k++) {
      const { from, to } = aim();
      const d = sub(to, from), maxDistance = len(d), u = mul(d, 1 / maxDistance);
      // Starting overlaps are tested on their own.
      if (triangles.some(t => gap(p, from, t).sep <= 1e-3)) continue;
      let best = Infinity, bestN: V = [0, 0, 0];
      const lo = from.map((x, i) => Math.min(x, to[i]) - p.reach), hi = from.map((x, i) => Math.max(x, to[i]) + p.reach);
      for (const t of triangles) {
        if ([0, 1, 2].some(i => Math.max(t[0][i], t[1][i], t[2][i]) < lo[i] || Math.min(t[0][i], t[1][i], t[2][i]) > hi[i])) continue;
        const ref = referenceSweep(p, from, u, maxDistance, t);
        if (ref.t < best) { best = ref.t; bestN = ref.n; }
      }
      const got = w.shapeCast(p.shape, from, p.q, u[0], u[1], u[2], maxDistance, hit, null);
      const where = `${label}, ${p.shape.kind} case ${k}`;
      compared++;
      if (best === Infinity) {
        // The engine stops within its tolerance of a contact, so a touch at the very end may count.
        if (got) assert.ok(hit.distance > maxDistance - 1e-3, `${where}: hit at ${hit.distance}, the reference misses`);
        continue;
      }
      hits++;
      assert.ok(got, `${where}: missed a hit at ${best}`);
      assert.ok(hit.distance <= best + 1e-6, `${where}: hit at ${hit.distance}, after the contact at ${best}`);
      assert.ok(best - hit.distance <= 1e-3, `${where}: hit at ${hit.distance}, well before the contact at ${best}`);
      assert.ok(!hit.startsOverlapping, `${where}: starts overlapping`);
      assert.ok(Math.abs(Math.hypot(hit.normal[0], hit.normal[1], hit.normal[2]) - 1) < 1e-9, `${where}: normal not unit`);
      const n: V = [hit.normal[0], hit.normal[1], hit.normal[2]];
      assert.ok(dot(n, u) < 1e-6, `${where}: normal ${n} does not face the probe's motion`);
      // The point lies on a triangle of the mesh.
      const pt: V = [hit.point[0], hit.point[1], hit.point[2]];
      const onSurface = Math.min(...triangles.map(t => len(sub(closestOnTriangle(pt, t[0], t[1], t[2]), pt))));
      assert.ok(onSurface < 1e-6, `${where}: point ${pt} is ${onSurface} off the surface`);
      // A round probe's normal is the reference's, or the face normal of a triangle at the point where an edge counts
      // as inactive (every edge of a heightfield, as for the contacts).
      const face = (t: V[]): V => unit(cross(sub(t[1], t[0]), sub(t[2], t[0])));
      const faceNormal = triangles.some(t => len(sub(closestOnTriangle(pt, t[0], t[1], t[2]), pt)) < 1e-6 && dot(n, face(t)) > 0.99999);
      if (p.points.length === 0) assert.ok(dot(n, bestN) > 0.99 || faceNormal, `${where}: normal ${n}, reference ${bestN}`);
    }
  }
  return hits;
}

test('shape casts against one-triangle meshes on turned and offset bodies match the reference', () => {
  const r = rng(11);
  let hits = 0;
  for (let m = 0; m < 6; m++) {
    const v: V[] = [0, 1, 2].map(() => [(r() - 0.5) * 3, (r() - 0.5) * 3, (r() - 0.5) * 3]);
    const position: V = [(r() - 0.5) * 4, (r() - 0.5) * 4, (r() - 0.5) * 4], q = randomQuat(r);
    const shape = triangleMesh(v.flat(), [0, 1, 2]);
    const w = new World();
    w._createBody({ type: m % 2 ? 'kinematic' : 'static', shape, position, quaternion: q });
    const tris = worldTriangles(w, shape, position, q), t = tris[0];
    const tn = unit(cross(sub(t[1], t[0]), sub(t[2], t[0])));
    const centre = mul(add(add(t[0], t[1]), t[2]), 1 / 3);
    hits += compareSweeps(`mesh ${m}`, w, tris, 8, 100 + m, () => {
      const from = add(add(centre, mul(tn, 0.6 + 2 * r())), [(r() - 0.5) * 3, (r() - 0.5) * 3, (r() - 0.5) * 3]);
      const target = add(add(t[0], mul(sub(t[1], t[0]), r())), mul(sub(t[2], t[0]), r() * 0.8));
      return { from, to: add(from, mul(sub(target, from), 0.6 + r())) };
    });
  }
  assert.ok(hits >= 80, `only ${hits} hits compared`);
});

test('shape casts against a bumpy heightfield match the reference over all its triangles', () => {
  const r = rng(12);
  const cols = 6, rows = 5, heights: number[] = [];
  for (let i = 0; i < cols * rows; i++) heights.push((r() - 0.5) * 1.2);
  const shape = heightfield(cols, rows, heights, 0.7, 0.8);
  const position: V = [-1.5, 0.2, -1.4], q = axisAngle(0, 0, 1, 0.3);
  const w = new World();
  w._createBody({ type: 'static', shape, position, quaternion: q });
  const tris = worldTriangles(w, shape, position, q);
  const hits = compareSweeps('heightfield', w, tris, 32, 200, () => {
    const from: V = [(r() - 0.5) * 4, 2.2 + r() * 1.5, (r() - 0.5) * 4];
    const to: V = [from[0] + (r() - 0.5) * 6, from[1] - 1 - 4 * r(), from[2] + (r() - 0.5) * 6];
    return { from, to };
  });
  assert.ok(hits >= 50, `only ${hits} hits compared`);
});

/** A flat grid of n × n cells of size `cell` at y = 0, centred on x and z = 0, with the given heights per vertex. */
function grid(n: number, cell: number, height: (i: number, k: number) => number = () => 0): Shape {
  const v: number[] = [], idx: number[] = [];
  for (let k = 0; k <= n; k++) for (let i = 0; i <= n; i++) v.push((i - n / 2) * cell, height(i, k), (k - n / 2) * cell);
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) { const a = k * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1; idx.push(a, c, d, a, d, b); }
  return triangleMesh(v, idx);
}

test('a long sweep over a dense mesh finds the one bump at its far end', () => {
  // 160 × 160 cells of 5 cm: the box sweeps over more than 10,000 triangles before the bump.
  const n = 160, cell = 0.05;
  const w = new World();
  w._createBody({ type: 'static', shape: grid(n, cell, (i, k) => (i === n - 10 && k === n - 10 ? 0.3 : 0)) });
  const box = S.boxShape(1.2, 0.2, 1.2), hit = new ShapeHit();
  const from: V = [-3, 0.105, -3], u = unit([1, 0, 1]);
  assert.ok(w.shapeCast(box, from, [0, 0, 0, 1], u[0], u[1], u[2], 12, hit, null), 'the box meets the bump');
  // The bump's slopes rise 0.3 m over one cell; the box's front corner meets them a little before the peak.
  const peak = (n / 2 - 10) * cell;
  const along = (peak - 0.6 - from[0]) * Math.SQRT2;
  assert.ok(hit.distance > along - 0.1 && hit.distance < along + 0.05, `hit at ${hit.distance}, the bump at about ${along}`);
  assert.ok(!hit.startsOverlapping);
  // A wide box dropped onto it lands on the floor or the bump, whatever many triangles lie under it.
  assert.ok(w.shapeCast(S.boxShape(7, 0.2, 7), [0, 2, 0], [0, 0, 0, 1], 0, -1, 0, 5, hit, null));
  assert.ok(Math.abs(hit.distance - (2 - 0.1 - 0.3)) < 1e-4, `wide box lands at ${hit.distance}`);
});

test('a sweep over a fine heightfield finds a bump under a wide probe', () => {
  const cols = 301, rows = 301, cell = 0.02, heights = new Float64Array(cols * rows);
  heights[250 * cols + 260] = 0.25;
  const w = new World();
  w._createBody({ type: 'static', shape: heightfield(cols, rows, heights, cell, cell), position: [-3, 0, -3] });
  const hit = new ShapeHit(), from: V = [-2, 0.11, 1.2];
  assert.ok(w.shapeCast(S.boxShape(1, 0.2, 2.5), from, [0, 0, 0, 1], 1, 0, 0, 8, hit, null), 'the box meets the bump');
  const bumpX = -3 + 260 * cell;
  assert.ok(hit.distance > bumpX - 0.5 - cell - from[0] - 1e-6 && hit.distance < bumpX - 0.5 - from[0], `hit at ${hit.distance}`);
  // The same probe a little higher passes over it.
  assert.equal(w.shapeCast(S.boxShape(1, 0.2, 2.5), [-2, 0.36, 1.2], [0, 0, 0, 1], 1, 0, 0, 8, hit, null), false);
});

test('a probe that starts touching or inside a mesh gets distance 0 and a normal out of the surface', () => {
  for (const shape of [grid(4, 1), heightfield(5, 5, new Float64Array(25), 1, 1)]) {
    const w = new World();
    const at: V = shape.heightfield ? [-2, 0, -2] : [0, 0, 0];
    w._createBody({ type: 'static', shape, position: at });
    const hit = new ShapeHit();
    for (const [y, dir] of [[0.2, [1, 0, 0]], [0.2, [0, -1, 0]], [-0.1, [0.3, 0.5, 0]], [0.29, [0, 0, 1]]] as const) {
      // A capsule centred at height y overlaps the floor below y < 0.6 and starts in front of it above 0.
      const ok = w.shapeCast(S.capsuleShape(0.3, 0.6), [0.37, y + 0.3, 0.21], [0, 0, 0, 1], dir[0], dir[1], dir[2], 1, hit, null);
      assert.ok(ok && hit.startsOverlapping && hit.distance === 0, `${shape.kind}, y ${y}: ${ok} ${hit.startsOverlapping} ${hit.distance}`);
      assert.ok(hit.normal[1] > 0.999, `${shape.kind}, y ${y}: normal ${hit.normal}`);
    }
    // A capsule whose centre is below the floor passes through it, as the contacts let it.
    assert.equal(w.shapeCast(S.capsuleShape(0.3, 0.6), [0.37, -0.9, 0.21], [0, 0, 0, 1], 0, 1, 0, 3, hit, null), false);
    // Resting exactly on the floor: touching counts, with the face normal.
    assert.ok(w.shapeCast(S.sphereShape(0.5), [0.5, 0.5, 0.5], [0, 0, 0, 1], 0.6, -0.8, 0, 1, hit, null));
    assert.ok(hit.distance < 1e-4 && hit.normal[1] > 0.999, `resting sphere: ${hit.distance}, ${hit.normal}`);
  }
});

test('shape casts reach meshes on kinematic bodies and respect filters', () => {
  const w = new World();
  const lift = w._createBody({ type: 'kinematic', shape: grid(2, 1), position: [0, 1, 0] });
  const hit = new ShapeHit();
  assert.ok(w.shapeCast(S.sphereShape(0.25), [0.1, 3, 0.2], [0, 0, 0, 1], 0, -1, 0, 5, hit, null));
  assert.ok(Math.abs(hit.distance - 1.75) < 1e-4 && hit.body === w.body(lift), `${hit.distance}`);
  assert.equal(w.shapeCast(S.sphereShape(0.25), [0.1, 3, 0.2], [0, 0, 0, 1], 0, -1, 0, 5, hit, { excludeBody: w.body(lift) }), false);
});

test('closest points on meshes and heightfields match brute force, and a surface has no inside', () => {
  const r = rng(13);
  const cols = 7, rows = 6, heights: number[] = [];
  for (let i = 0; i < cols * rows; i++) heights.push((r() - 0.5) * 1.5);
  const v: V[] = [];
  for (let i = 0; i < 30; i++) v.push([(r() - 0.5) * 3, (r() - 0.5) * 3, (r() - 0.5) * 3]);
  const idx: number[] = [];
  for (let i = 0; i < 20; i++) {
    const a = Math.floor(r() * 30), b = (a + 1 + Math.floor(r() * 29)) % 30;
    let c = Math.floor(r() * 30);
    while (c === a || c === b) c = (c + 1) % 30;
    idx.push(a, b, c);
  }
  const cases: { shape: Shape; position: V; q: number[] }[] = [
    { shape: heightfield(cols, rows, heights, 0.6, 0.5), position: [-2, 0.1, -1.4], q: axisAngle(1, 0, 0, 0.2) },
    { shape: triangleMesh(v.flat(), idx), position: [0.5, -0.3, 0.2], q: randomQuat(r) },
  ];
  const hit = new PointHit();
  for (const { shape, position, q } of cases) {
    const w = new World();
    w._createBody({ type: 'static', shape, position, quaternion: q });
    const tris = worldTriangles(w, shape, position, q);
    for (let k = 0; k < 60; k++) {
      const p: V = [(r() - 0.5) * 7, (r() - 0.5) * 7, (r() - 0.5) * 7];
      let best = Infinity;
      for (const t of tris) {
        const c = closestOnTriangle(p, t[0], t[1], t[2]);
        best = Math.min(best, len(sub(c, p)));
      }
      const maxDistance = k % 3 === 0 ? best * 0.9 : 8;
      const got = w.closestPoint(p[0], p[1], p[2], maxDistance, hit, null);
      const where = `${shape.kind} point ${k}`;
      if (best > maxDistance) { assert.equal(got, false, `${where}: found beyond maxDistance`); continue; }
      assert.ok(got, `${where}: missed`);
      assert.ok(Math.abs(hit.distance - best) < 1e-9, `${where}: ${hit.distance} vs ${best}`);
      assert.equal(hit.inside, false);
      const pt: V = [hit.point[0], hit.point[1], hit.point[2]];
      assert.ok(Math.abs(len(sub(p, pt)) - best) < 1e-9, `${where}: point not at the distance`);
      const n: V = [hit.normal[0], hit.normal[1], hit.normal[2]];
      assert.ok(len(sub(add(pt, mul(n, best)), p)) < 1e-9, `${where}: normal does not lead to the query point`);
    }
  }
});

test('closest points on a mesh of many triangles reach past any fixed candidate count', () => {
  // A 120 × 120 floor of 5 cm cells, 28,800 triangles under a query box of 6 m; the nearest one is a raised vertex.
  const n = 120, cell = 0.05;
  const w = new World();
  w._createBody({ type: 'static', shape: grid(n, cell, (i, k) => (i === 100 && k === 100 ? 0.5 : 0)) });
  const hit = new PointHit();
  const peak: V = [(100 - n / 2) * cell, 0.5, (100 - n / 2) * cell];
  assert.ok(w.closestPoint(peak[0], 2, peak[2], 3, hit, null));
  assert.ok(Math.abs(hit.distance - 1.5) < 1e-9 && Math.abs(hit.point[1] - 0.5) < 1e-9, `${hit.distance} at ${hit.point}`);
});

test('shape casts and closest points against meshes and heightfields allocate nothing', async () => {
  await checkAllocationProbe(new URL('./mesh-sweep-alloc-probe.ts', import.meta.url));
});

test('casts and solver contacts agree on the front and back of tilted triangles', () => {
  const random = rng(527);
  for (let i = 0; i < 16; i++) {
    const slope = random() - 0.5, rise = random() - 0.5;
    const floor = triangleMesh([-3, -3 * (slope + rise), -3, 0, 3 * rise, 3, 3, 3 * (slope - rise), -3], [0, 1, 2]);
    const n = unit([-slope, 1, -rise]), radius = 0.1 + random() * 0.4;
    for (const side of [1, -1]) {
      const w = new World({ gravity: [0, 0, 0], maxBodies: 4 });
      w.createBody({ type: 'static', shape: floor });
      const shape = S.sphereShape(radius);
      const hit = w.shapeCast({ shape, from: mul(n, side), to: mul(n, -side) });
      assert.equal(hit !== null, side === 1);
      const distance = hit?.distance ?? (1 - radius);
      w.createBody({ shape, position: mul(n, side * (1 - distance - 0.001)) });
      w.fixedStep();
      assert.equal(w.stats.manifolds > 0, hit !== null);
    }
  }
});
