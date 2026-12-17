// Narrow phase against a brute-force reference. For two convex shapes the
// signed distance (separated) or minus the penetration depth (overlapping) is
// max over unit directions u of  −h_B(−u) − h_A(u)  (h = support function).
// The reference maximises that over a dense direction set plus local
// refinement, using support functions written independently here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S, rng } from './helpers.ts';
import { Convex } from '../../src/physics/convex.ts';
import { ManifoldBuilder, NP, NP_FACE_TOL, NP_ID_BASE, NP_SPEC } from '../../src/physics/manifold.ts';
import { collideConvexPair } from '../../src/physics/narrowphase.ts';
import { quatToMat3 } from '../../src/physics/math.ts';
import type { Shape } from '../../src/physics/shapes.ts';

/** The least separation of a builder's points (Infinity without points). */
function minSeparation(m: { count: number; sep: Float64Array }): number {
  let s = Infinity;
  for (let i = 0; i < m.count; i++) if (m.sep[i] < s) s = m.sep[i];
  return s;
}

interface Pose { p: number[]; m: Float64Array; q: number[] }

function randomPose(r: () => number, spread: number): Pose {
  let q = [r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5];
  const l = Math.hypot(...q); q = q.map(x => x / l);
  const m = new Float64Array(9);
  quatToMat3(q, 0, m, 0);
  return { p: [(r() - 0.5) * spread, (r() - 0.5) * spread, (r() - 0.5) * spread], m, q };
}

/** Independent support value h(u) = max over the rounded shape of u·x. */
function h(s: Shape, pose: Pose, ux: number, uy: number, uz: number): number {
  const m = pose.m;
  // Local direction: Rᵀu.
  const lx = m[0] * ux + m[3] * uy + m[6] * uz, ly = m[1] * ux + m[4] * uy + m[7] * uz, lz = m[2] * ux + m[5] * uy + m[8] * uz;
  const c = pose.p[0] * ux + pose.p[1] * uy + pose.p[2] * uz;
  switch (s.kind) {
    case 'sphere': return c + s.radius;
    case 'capsule': return c + s.hy * Math.abs(ly) + s.radius;
    case 'box': return c + s.hx * Math.abs(lx) + s.hy * Math.abs(ly) + s.hz * Math.abs(lz) + s.radius;
    case 'cylinder': return c + s.hy * Math.abs(ly) + s.hx * Math.hypot(lx, lz) + s.radius;
    case 'hull': {
      const v = s.hull!.vertices;
      let best = -Infinity;
      for (let i = 0; i < s.hull!.vertexCount; i++) best = Math.max(best, v[3 * i] * lx + v[3 * i + 1] * ly + v[3 * i + 2] * lz);
      return c + best + s.radius;
    }
    default: throw new Error(s.kind);
  }
}

const dirs: number[][] = [];
{
  const n = 3000, g = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * i + 1) / n, r = Math.sqrt(1 - y * y), t = g * i;
    dirs.push([Math.cos(t) * r, y, Math.sin(t) * r]);
  }
}

function reference(A: Shape, pa: Pose, B: Shape, pb: Pose, seed?: ArrayLike<number>): { sep: number; n: number[] } {
  const sep = (u: number[]): number => -h(B, pb, -u[0], -u[1], -u[2]) - h(A, pa, u[0], u[1], u[2]);
  let best = dirs[0], bs = sep(best);
  for (const d of dirs) { const s = sep(d); if (s > bs) { bs = s; best = d; } }
  // Pattern search in the tangent plane of the best direction, from several
  // of the best samples (the separation over directions has local maxima).
  const ranked: (readonly [number, number[]])[] = dirs.map(d => [sep(d), d] as const).sort((a, b) => b[0] - a[0]).slice(0, 6);
  if (seed) ranked.push([sep(Array.from(seed)), Array.from(seed)]);
  for (const [, start] of ranked) {
    let u = start, su = sep(u);
    for (let step = 0.1, guard = 0; step > 1e-10 && guard < 400; guard++) {
      // Tangent basis at u.
      const t1 = Math.abs(u[0]) < 0.9 ? [0, -u[2], u[1]] : [-u[2], 0, u[0]];
      const l1 = Math.hypot(...t1); for (let k = 0; k < 3; k++) t1[k] /= l1;
      const t2 = [u[1] * t1[2] - u[2] * t1[1], u[2] * t1[0] - u[0] * t1[2], u[0] * t1[1] - u[1] * t1[0]];
      let improved = false;
      for (let a = 0; a < 8; a++) {
        const ca = Math.cos(a * Math.PI / 4) * step, sa = Math.sin(a * Math.PI / 4) * step;
        const c = [u[0] + t1[0] * ca + t2[0] * sa, u[1] + t1[1] * ca + t2[1] * sa, u[2] + t1[2] * ca + t2[2] * sa];
        const l = Math.hypot(...c);
        const v = c.map(x => x / l);
        const sv = sep(v);
        if (sv > su) { su = sv; u = v; improved = true; }
      }
      if (!improved) step *= 0.5;
    }
    if (su > bs) { bs = su; best = u; }
  }
  return { sep: bs, n: best };
}

/** Smallest half dimension of a shape (thickness that an overlap is compared with). */
function minExtent(s: Shape): number {
  const b = s.localAabb;
  return Math.min(b[3] - b[0], b[4] - b[1], b[5] - b[2]) / 2;
}

const proxyA = new Convex(), proxyB = new Convex();
const mb = new ManifoldBuilder();
const cache = new Float64Array(4);

function collide(A: Shape, pa: Pose, B: Shape, pb: Pose, spec: number): ManifoldBuilder {
  proxyA.setShape(A); proxyA.setTransform(pa.p, 0, pa.m, 0);
  proxyB.setShape(B); proxyB.setTransform(pb.p, 0, pb.m, 0);
  mb.reset();
  cache.fill(0);
  NP[NP_SPEC] = spec; NP[NP_FACE_TOL] = 0.0002; NP[NP_ID_BASE] = 0;
  collideConvexPair(proxyA, proxyB, cache, 0, mb);
  return mb;
}

const hullPts: number[] = [];
{
  const r = rng(5);
  for (let i = 0; i < 24; i++) { const u = [r() - 0.5, r() - 0.5, r() - 0.5]; const l = Math.hypot(...u); hullPts.push(0.06 * u[0] / l * (0.7 + 0.3 * r()), 0.04 * u[1] / l, 0.05 * u[2] / l); }
}

const SHAPES: [string, Shape][] = [
  ['sphere', S.sphereShape(0.04)],
  ['capsule', S.capsuleShape(0.025, 0.1)],
  ['box', S.boxShape(0.1, 0.06, 0.08)],
  ['roundbox', S.boxShape(0.1, 0.08, 0.06, 0.008)],
  ['cylinder', S.cylinderShape(0.05, 0.04)],
  ['disc', S.cylinderShape(0.0195, 0.0033)],
  ['hull', S.convexHull(hullPts)],
];

for (let i = 0; i < SHAPES.length; i++) {
  for (let j = i; j < SHAPES.length; j++) {
    const [na, A] = SHAPES[i], [nb, B] = SHAPES[j];
    test(`narrow phase ${na}–${nb} matches the brute-force separation`, () => {
      const r = rng(1000 + 31 * i + j);
      let checked = 0, overlapping = 0;
      const scale = Math.max(A.boundingRadius, B.boundingRadius);
      for (let trial = 0; trial < 60; trial++) {
        const pa = randomPose(r, 0);
        const pb = randomPose(r, 0);
        // Place B at a random distance along a random direction.
        const d = dirs[Math.floor(r() * dirs.length)];
        const dist = (A.boundingRadius + B.boundingRadius) * (0.3 + 0.9 * r());
        pb.p = [d[0] * dist, d[1] * dist, d[2] * dist];
        const coarse = reference(A, pa, B, pb);
        if (coarse.sep > 0.5 * scale) continue;
        const m = collide(A, pa, B, pb, scale);
        assert.ok(m.count > 0, `trial ${trial}: no contact, reference separation ${coarse.sep}`);
        const n = m.n;
        assert.ok(Math.abs(Math.hypot(n[0], n[1], n[2]) - 1) < 1e-9);
        // Best separation over all directions, searched from samples and from the manifold normal.
        const ref = reference(A, pa, B, pb, n);
        const minSep = minSeparation(m);
        const tol = 1e-6 * scale + 1e-9;
        const sn = -h(B, pb, -n[0], -n[1], -n[2]) - h(A, pa, n[0], n[1], n[2]);
        const depth = ref.sep < 0 ? -ref.sep : 0;
        // (a) No fake depth: no point is deeper than the separation along the normal.
        assert.ok(minSep >= sn - tol, `trial ${trial}: point at ${minSep}, deeper than the separation ${sn} along the normal`);
        // (b) The normal is near the best axis, up to the face preference
        //     (5 % + faceTol, or a face within ~11° with up to 50 % more depth).
        assert.ok(sn >= ref.sep - 0.55 * depth - 0.0003 - tol, `trial ${trial}: normal separation ${sn}, best direction ${ref.sep}`);
        // (c) The manifold is not shallower than the true separation: the
        //     deepest (or closest) region is represented, up to the face-snap
        //     tolerance and the 1 % witness tolerance.
        assert.ok(minSep <= ref.sep + 0.0002 + 0.01 * Math.abs(ref.sep) + tol + (A.kind === 'cylinder' || B.kind === 'cylinder' ? 0.002 * scale : 0),
          `trial ${trial}: closest point ${minSep}, true separation ≥ ${ref.sep}`);
        // Normal points from A to B.
        assert.ok(n[0] * ref.n[0] + n[1] * ref.n[1] + n[2] * ref.n[2] > 0.5, `trial ${trial}: normal points the wrong way`);
        // Every point lies on (or between) the surfaces: within |sep| of both.
        for (let k = 0; k < m.count; k++) {
          const px = m.pts[3 * k], py = m.pts[3 * k + 1], pz = m.pts[3 * k + 2];
          const s = m.sep[k];
          // The point is no farther outside A along n than half its separation.
          const outA = (px * n[0] + py * n[1] + pz * n[2]) - h(A, pa, n[0], n[1], n[2]);
          assert.ok(outA <= Math.abs(s) * 0.5 + 0.02 * scale + 1e-6, `trial ${trial}: point ${k} far outside A (${outA})`);
        }
        assert.ok(m.count <= 4);
        checked++;
        if (ref.sep < 0) overlapping++;
        void minExtent;
      }
      assert.ok(checked >= 20, `only ${checked} configurations checked`);
      assert.ok(overlapping >= 5, `only ${overlapping} overlapping configurations`);
    });
  }
}

test('narrow phase: convex shapes against a plane', () => {
  const plane = S.halfSpace(0, 1, 0, 0);
  const r = rng(77);
  for (const [name, A] of SHAPES) {
    for (let t = 0; t < 30; t++) {
      const pa = randomPose(r, 0);
      pa.p = [0, (r() - 0.6) * A.boundingRadius * 2, 0];
      proxyA.setShape(A); proxyA.setTransform(pa.p, 0, pa.m, 0);
      proxyB.setShape(plane); proxyB.setTransform([0, 0, 0], 0, new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 0);
      proxyB.triN[0] = 0; proxyB.triN[1] = 1; proxyB.triN[2] = 0; proxyB.hx = 0;
      mb.reset();
      NP[NP_SPEC] = 1; NP[NP_FACE_TOL] = 0.0002; NP[NP_ID_BASE] = 0;
      collideConvexPair(proxyA, proxyB, cache, 0, mb);
      const lowest = -h(A, pa, 0, -1, 0);
      assert.ok(mb.count > 0 && mb.count <= 4, name);
      // Exact for every shape; nearly flat cylinder caps may be off by r·(1−cos 22.5°)·sin(3°).
      const tol = name === 'cylinder' || name === 'disc' ? 0.004 * A.boundingRadius : 1e-12;
      assert.ok(Math.abs(minSeparation(mb) - lowest) <= tol, `${name}: ${minSeparation(mb)} vs ${lowest}`);
      assert.ok(Math.abs(mb.n[1] + 1) < 1e-12, `${name}: normal ${Array.from(mb.n)}`);
    }
  }
});

test('narrow phase: a shallow box–disc contact stays on the near face with a cached axis', () => {
  // Pose and cached axis from the disc pile, seed 1 at step 328. The real
  // overlap is about 49 nm. Rejecting a thin GJK tetrahedron here put the
  // contact on the underside of the box, with a reported depth of 43.3 mm.
  proxyA.setShape(S.boxShape(1, 0.04, 1));
  proxyA.setTransform([0, -0.02, 0], 0, [1, 0, 0, 0, 1, 0, 0, 0, 1], 0);
  proxyB.setShape(S.cylinderShape(0.0195, 0.0033));
  proxyB.setTransform([-0.045569452316752, 0.001650118046572147, -0.06028514745586487], 0, [
    0.4004123762256374, 0.0000034280593710552544, -0.916335052780143,
    0.000008561077236853372, -0.9999999999633551, -1.0704760192030064e-10,
    -0.9163350527465635, -0.000007844772298502257, -0.4004123762403127,
  ], 0);
  mb.reset();
  cache.set([0, 1, 0, 1]);
  NP[NP_SPEC] = 0.00041342076939498453; NP[NP_FACE_TOL] = 0.0002; NP[NP_ID_BASE] = 0;
  collideConvexPair(proxyA, proxyB, cache, 0, mb);
  assert.ok(mb.count > 0);
  assert.ok(mb.n[1] > 0.9999, `normal ${Array.from(mb.n)}`);
  assert.ok(Math.abs(minSeparation(mb)) < 1e-6, `separation ${minSeparation(mb)}`);
});

test('narrow phase: resting face contacts give stable 4-point manifolds', () => {
  // Box on box and disc on disc, slightly penetrating, many small perturbations:
  // always a face normal and four points.
  const r = rng(3);
  for (const [A, B, hA, hB] of [[S.boxShape(1, 1, 1), S.boxShape(1, 1, 1), 0.5, 0.5], [S.cylinderShape(0.0195, 0.0033), S.cylinderShape(0.0195, 0.0033), 0.00165, 0.00165]] as const) {
    for (let t = 0; t < 50; t++) {
      const tilt = 0.003 * (r() - 0.5);
      const pa: Pose = { p: [0, 0, 0], m: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), q: [0, 0, 0, 1] };
      const q = [Math.sin(tilt / 2), Math.sin(r() * 3) * 0.3, 0, 1];
      const l = Math.hypot(...q);
      const pb: Pose = { p: [(r() - 0.5) * 0.1 * hA * 10, hA + hB - 1e-5 * r(), (r() - 0.5) * 0.1 * hA * 10], m: new Float64Array(9), q: q.map(x => x / l) };
      quatToMat3(pb.q, 0, pb.m, 0);
      const m = collide(A, pa, B, pb, 0.01);
      assert.equal(m.count, 4, `trial ${t}: ${m.count} points`);
      assert.ok(Math.abs(m.n[1]) > 0.9999, `trial ${t}: normal ${Array.from(m.n)}`);
    }
  }
});
