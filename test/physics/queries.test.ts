// Queries against a brute-force reference: sphere tracing with signed
// distance functions written independently here, applied to every collider
// without the broad phase.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { World, S, rng, axisAngle } from './helpers.ts';
import { PointHit, QueryFilter, RayHit, ShapeHit, rayCastCollider } from '../../src/physics/queries.ts';
import type { Shape } from '../../src/physics/shapes.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { runProbe } from '../support/probe-process.ts';

test('a rounded shape cast reports a point on the half-space surface', () => {
  const w = new World();
  w._createBody({ type: 'static', shape: S.halfSpace(0.6, 0.8, 0, 0.4) });
  for (const shape of [S.sphereShape(0.5), S.capsuleShape(0.3, 1)]) {
    const from = [0, 3, 0], to = [0, -3, 0];
    const hit = w.shapeCast({ shape, from, to });
    assert.ok(hit && !hit.startsOverlapping, 'sweep strikes the face from outside');
    const onPlane = (p: Float64Array): boolean => Math.abs(0.6 * p[0] + 0.8 * p[1] - 0.4) < 1e-12;
    assert.ok(onPlane(hit.point), `point ${hit.point} lies on the face`);
    const inside = w.shapeCast({ shape, from: [0, 0, 0], to });
    assert.ok(inside?.startsOverlapping);
    assert.ok(onPlane(inside.point));
  }
});

test('shallow rays reach the flat surfaces of rounded convex shapes', () => {
  const vertices: number[] = [];
  for (const x of [-0.5, 0.5]) for (const y of [-0.5, 0.5]) for (const z of [-0.5, 0.5]) vertices.push(x, y, z);
  for (const [shape, top] of [[S.boxShape(1, 1, 1, 0.05), 0.5], [S.cylinderShape(0.5, 1, 0.05), 0.5],
    [S.convexHull(vertices, 0.05), 0.55]] as const) {
    const w = new World();
    w._createBody({ type: 'static', shape });
    for (const angle of [1, 5, 15]) {
      const dx = Math.cos(angle * Math.PI / 180), dy = -Math.sin(angle * Math.PI / 180);
      const hit = w.rayCast({ from: [-20 * dx, top - 20 * dy, 0], to: [dx, top + dy, 0] });
      assert.ok(hit, `${shape.kind}, ${angle}°`);
      assert.ok(Math.abs(hit.distance - 20) < 1e-5, `${shape.kind}, ${angle}°: ${hit.distance}`);
      assert.ok(hit.normal[1] > 0.99999);
      assert.equal(w.rayCast({ from: [-20 * dx, top - 20 * dy, 0], to: [-0.01 * dx, top - 0.01 * dy, 0] }), null);
    }
    assert.equal(w.rayCast({ from: [-2, top + 0.001, 0], to: [2, top + 0.001, 0] }), null);
    assert.equal(w.rayCast({ from: [0, 0, 0], to: [2, 0, 0] })?.distance, 0);
  }
});

test('named queries use world-space endpoints and owned or reusable results', () => {
  const w = new World();
  const body = w.createBody({ type: 'static', shape: S.sphereShape(1), position: [0, 3, 0] });
  const from = [0, 0, 0], to = [0, 10, 0], ball = S.sphereShape(0.5);
  const ray = w.rayCast({ from, to });
  assert.ok(ray?.body === body);
  assert.equal(ray?.distance, 2);
  assert.equal(w.rayCast({ from, to, filter: { excludeBody: body } }), null);
  const reusable = new RayHit();
  assert.equal(w.rayCast({ from, to, out: reusable }), reusable);
  assert.equal(w.rayCast({ from, to: [0, 1, 0], out: reusable }), null);
  assert.equal(reusable.hit, false);
  assert.equal(w.rayCast({ from, to: from }), null);
  assert.equal(ray?.hit, true, 'a previous result belongs to the caller');
  const swept = w.shapeCast({ shape: ball, from, to });
  assert.ok(swept?.body === body);
  assert.ok(Math.abs(swept!.distance - 1.5) < 1e-4);
  const closest = w.closestPoint({ point: from, maxDistance: 3 });
  assert.equal(closest?.distance, 2);
  assert.equal(w.closestPoint({ point: from, maxDistance: 1 }), null);
  const hits = w.overlapShape({ shape: ball, position: [0, 3, 0] });
  assert.ok(hits.length === 1 && hits[0] === body, 'the object form gives bodies');
  assert.ok(w.overlapAabb({ min: [4, 4, 4], max: [5, 5, 5], out: hits }) === hits);
  assert.equal(hits.length, 0);
});

test('overlap results cover the configured world capacity', () => {
  const count = 4100;
  const w = new World({ maxBodies: count, maxColliders: count });
  const shape = S.sphereShape(0.25);
  for (let i = 0; i < count; i++) w._createBody({ type: 'static', shape, position: [i, 0, 0] });
  const hits = w.overlapAabb({ min: [-1, -1, -1], max: [count, 1, 1] });
  assert.equal(new Set(hits).size, count);
  assert.equal(hits.length, count);
});

/** Signed distance from world point p to collider c (hulls: max-of-planes lower bound outside). */
function sdf(w: World, c: number, p: ArrayLike<number>): number {
  const C = w.colliders, s: Shape = w.shapes[C.shape[c]];
  const m = C.worldMat, mo = 9 * c, P = C.worldPos, po = 3 * c;
  const rx = p[0] - P[po], ry = p[1] - P[po + 1], rz = p[2] - P[po + 2];
  const x = m[mo] * rx + m[mo + 3] * ry + m[mo + 6] * rz, y = m[mo + 1] * rx + m[mo + 4] * ry + m[mo + 7] * rz, z = m[mo + 2] * rx + m[mo + 5] * ry + m[mo + 8] * rz;
  switch (s.kind) {
    case 'sphere': return Math.hypot(x, y, z) - s.radius;
    case 'capsule': { const cy = Math.max(-s.hy, Math.min(s.hy, y)); return Math.hypot(x, y - cy, z) - s.radius; }
    case 'box': {
      const qx = Math.abs(x) - s.hx, qy = Math.abs(y) - s.hy, qz = Math.abs(z) - s.hz;
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0) - s.radius;
    }
    case 'cylinder': {
      const dx = Math.hypot(x, z) - s.hx, dy = Math.abs(y) - s.hy;
      return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - s.radius;
    }
    case 'hull': {
      const h = s.hull!; let d = -Infinity;
      for (let f = 0; f < h.faceCount; f++) d = Math.max(d, h.planes[4 * f] * x + h.planes[4 * f + 1] * y + h.planes[4 * f + 2] * z - h.planes[4 * f + 3]);
      return d - s.radius;
    }
    case 'plane': return s.plane[0] * x + s.plane[1] * y + s.plane[2] * z - s.plane[3];
    default: throw new Error(s.kind);
  }
}

function trace(w: World, c: number, o: number[], d: number[], max: number, inflate = 0): number {
  let t = 0;
  const p = [0, 0, 0];
  if (sdf(w, c, o) - inflate <= 0) return 0;
  for (let i = 0; i < 20000; i++) {
    p[0] = o[0] + d[0] * t; p[1] = o[1] + d[1] * t; p[2] = o[2] + d[2] * t;
    const s = sdf(w, c, p) - inflate;
    if (s < 1e-9) return t;
    t += Math.max(s, 2e-6);
    if (t > max) return Infinity;
  }
  return Infinity;
}

function scene(seed: number): World {
  const w = new World({ gravity: [0, 0, 0] });
  const r = rng(seed);
  const hull = S.convexHull([0.3, 0, 0, -0.2, 0, 0, 0, 0.25, 0, 0, -0.3, 0, 0, 0, 0.2, 0.1, 0.1, -0.25, 0.2, 0.2, 0.1]);
  const shapes = [S.sphereShape(0.2), S.boxShape(0.6, 0.4, 0.3), S.boxShape(0.6, 0.4, 0.5, 0.05), S.capsuleShape(0.12, 0.6), S.cylinderShape(0.25, 0.4), S.cylinderShape(0.3, 0.3, 0.04), hull];
  for (let i = 0; i < 40; i++) {
    w._createBody({ type: i % 3 === 0 ? 'static' : 'dynamic', shape: shapes[i % shapes.length], position: [(r() - 0.5) * 6, (r() - 0.5) * 6, (r() - 0.5) * 6], quaternion: axisAngle(0.36, 0.48, 0.8, r() * 6) });
  }
  w._createBody({ type: 'static', shape: S.halfSpace(0, 1, 0, -4) });
  return w;
}

test('ray casts match per-collider brute force and sphere tracing', () => {
  const w = scene(1);
  const r = rng(2);
  const hit = new RayHit(), one = new RayHit();
  let hits = 0;
  for (let k = 0; k < 400; k++) {
    const o = [(r() - 0.5) * 8, (r() - 0.5) * 8, (r() - 0.5) * 8];
    let d = [r() - 0.5, r() - 0.5, r() - 0.5];
    const l = Math.hypot(d[0], d[1], d[2]); d = d.map(x => x / l);
    w.rayCast(o[0], o[1], o[2], d[0], d[1], d[2], 20, hit);
    // Brute force over every collider, two independent ways.
    let bestAnalytic = Infinity, bestTrace = Infinity, traceCollider = -1;
    for (let c = 0; c < w.colliders.high; c++) {
      if (rayCastCollider(w, w.colliders.handle[c], o[0], o[1], o[2], d[0], d[1], d[2], 20, one) && one.distance < bestAnalytic) bestAnalytic = one.distance;
      const t = trace(w, c, o, d, 20);
      if (t < bestTrace) { bestTrace = t; traceCollider = c; }
    }
    assert.equal(hit.hit, bestAnalytic < Infinity, `ray ${k}: tree and brute force disagree`);
    if (hit.hit) assert.ok(Math.abs(hit.distance - bestAnalytic) < 1e-12, `ray ${k}: tree ${hit.distance} vs brute force ${bestAnalytic}`);
    if (bestTrace < Infinity || hit.hit) {
      // Grazing rays can disagree on hit/miss within the tracing tolerance.
      if (hit.hit && bestTrace < Infinity) {
        assert.ok(Math.abs(hit.distance - bestTrace) < 1e-5, `ray ${k}: distance ${hit.distance} vs traced ${bestTrace} (collider ${traceCollider})`);
        // Normal points against the ray and is a unit vector.
        assert.ok(Math.abs(Math.hypot(...hit.normal) - 1) < 1e-9);
        if (hit.distance > 0) assert.ok(hit.normal[0] * d[0] + hit.normal[1] * d[1] + hit.normal[2] * d[2] <= 1e-6);
        hits++;
      } else {
        const t = hit.hit ? hit.distance : bestTrace;
        const p = [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
        // Disagreement allowed only for grazing hits that touch within tolerance.
        let near = Infinity;
        for (let c = 0; c < w.colliders.high; c++) near = Math.min(near, Math.abs(sdf(w, c, p)));
        assert.ok(near < 1e-4, `ray ${k}: hit ${hit.hit} at ${hit.distance}, traced ${bestTrace}`);
      }
    }
  }
  assert.ok(hits > 100, `only ${hits} hits checked`);
});

test('ray filters: mask, excluded body, sensors', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const a = w.createBody({ type: 'static', shape: S.boxShape(1, 1, 1), position: [0, 0, 2], category: 2 });
  const b = w.createBody({ type: 'static', shape: S.boxShape(1, 1, 1), position: [0, 0, 4], category: 4 });
  w._createBody({ type: 'static', shape: S.boxShape(1, 1, 1), position: [0, 0, 1], sensor: true });
  const hit = new RayHit(), f = new QueryFilter();
  w.rayCast(0, 0, 0, 0, 0, 1, 10, hit);
  assert.ok(hit.body === a);
  assert.ok(Math.abs(hit.distance - 1.5) < 1e-12);
  f.mask = 4;
  w.rayCast(0, 0, 0, 0, 0, 1, 10, hit, f);
  assert.ok(hit.body === b);
  f.mask = 0xffffffff; f.excludeBody = a;
  w.rayCast(0, 0, 0, 0, 0, 1, 10, hit, f);
  assert.ok(hit.body === b);
  f.excludeBody = null; f.includeSensors = true;
  w.rayCast(0, 0, 0, 0, 0, 1, 10, hit, f);
  assert.ok(Math.abs(hit.distance - 0.5) < 1e-12);
});

test('sphere casts, overlaps and closest points match brute force', () => {
  const w = scene(3);
  const r = rng(4);
  const R = 0.15, ball = S.sphereShape(R);
  const sh = new ShapeHit(), ph = new PointHit();
  const out = new Int32Array(64);
  let casts = 0;
  for (let k = 0; k < 200; k++) {
    const o = [(r() - 0.5) * 8, (r() - 0.5) * 8, (r() - 0.5) * 8];
    let d = [r() - 0.5, r() - 0.5, r() - 0.5];
    const l = Math.hypot(d[0], d[1], d[2]); d = d.map(x => x / l);
    // Overlap at o: collider SDF ≤ R.
    const n = w.overlapShape(ball, o, [0, 0, 0, 1], out);
    const got = new Set(Array.from(out.subarray(0, n)));
    for (let c = 0; c < w.colliders.high; c++) {
      const s = sdf(w, c, o) - R;
      if (Math.abs(s) < 1e-6) continue;
      // Hull SDF is exact inside only; outside it is a lower bound, so only trust it to say "not overlapping" there via the narrow phase.
      if (w.shapes[w.colliders.shape[c]].kind === 'hull' && s > 0 && s < 0.2) continue;
      const h = w.colliders.handle[c];
      assert.equal(got.has(h), s <= 0, `point ${k}, collider ${c}: overlap ${got.has(h)}, distance ${s}`);
    }
    if (n > 0) continue;
    // Sweep: the ball centre traces the collider inflated by R.
    w.shapeCast(ball, o, [0, 0, 0, 1], d[0], d[1], d[2], 10, sh);
    let best = Infinity;
    for (let c = 0; c < w.colliders.high; c++) best = Math.min(best, trace(w, c, o, d, 10, R));
    if (sh.hit && best < Infinity) {
      // Hull outside SDF is a lower bound, so tracing is exact on hulls too (it only stops at the surface).
      assert.ok(Math.abs(sh.distance - best) < 2e-4, `cast ${k}: ${sh.distance} vs ${best}`);
      casts++;
    } else assert.equal(sh.hit, best < Infinity, `cast ${k}: hit ${sh.hit}, traced ${best}`);
    // Closest point: smallest distance over colliders (hulls excluded from the exact comparison).
    w.closestPoint(o[0], o[1], o[2], 20, ph);
    let near = Infinity;
    for (let c = 0; c < w.colliders.high; c++) if (w.shapes[w.colliders.shape[c]].kind !== 'hull') near = Math.min(near, Math.max(0, sdf(w, c, o)));
    assert.ok(ph.hit);
    assert.ok(ph.distance <= near + 1e-6, `closest ${ph.distance} vs ${near}`);
    assert.ok(Math.abs(sdf(w, w.colliderSlotOf(ph.collider), ph.point)) < 1e-6, 'closest point lies on the surface');
  }
  assert.ok(casts > 40, `only ${casts} casts compared`);
});

test('box cast lands flat on a plane and an AABB overlap matches brute force', () => {
  const w = new World({ gravity: [0, 0, 0] });
  w._createBody({ type: 'static', shape: S.halfSpace(0, 1, 0, 0) });
  const box = S.boxShape(1, 0.5, 1);
  const hit = new ShapeHit();
  w.shapeCast(box, [0, 2, 0], [0, 0, 0, 1], 0, -1, 0, 5, hit);
  assert.ok(hit.hit && Math.abs(hit.distance - 1.75) < 1e-9, `box cast ${hit.distance}`);
  assert.ok(Math.abs(hit.normal[1] - 1) < 1e-9);
  const s = scene(9), out = new Int32Array(128);
  const n = s.overlapAabb(-1, -1, -1, 1, 2, 1.5, out);
  const want: number[] = [];
  for (let c = 0; c < s.colliders.high; c++) {
    const a = s.colliders.aabb.subarray(6 * c, 6 * c + 6);
    if (a[0] <= 1 && a[3] >= -1 && a[1] <= 2 && a[4] >= -1 && a[2] <= 1.5 && a[5] >= -1) want.push(s.colliders.handle[c]);
  }
  assert.deepEqual(Array.from(out.subarray(0, n)).sort((x, y) => x - y), want.sort((x, y) => x - y));
});

test('ray casts that hit boxes, rounded and round shapes, triangle meshes and heightfields allocate nothing', async () => {
  // In a process of its own with synchronous V8 tiering, so warmup does not race background compilation.
  const script = fileURLToPath(new URL('./ray-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = await runProbe([...flags, script]);
  assert.equal(run.status, 0, run.stderr || run.signal || 'ray allocation probe failed');
});

test('rays and box overlaps through bodies of every shape, after filters and hits of other shapes, allocate nothing a frame', async () => {
  await checkAllocationProbe(new URL('./queries-alloc-probe.ts', import.meta.url));
});

test('a miss releases the previous body and collider in a reused hit record', () => {
  const w = new World({ maxBodies: 4 });
  const body = w.createBody({ type: 'static', shape: S.sphereShape(1) });
  const ray = new RayHit(), sweep = new ShapeHit(), point = new PointHit();
  const from = [0, 0, 3], to = [0, 0, 0], away = [0, 0, 5];
  function missed(hit: RayHit | ShapeHit | PointHit): void {
    assert.equal(hit.hit, false);
    assert.ok(hit.body === null);
    assert.equal(hit.collider, 0);
  }
  assert.ok(w.rayCast({ from, to, out: ray })?.body === body);
  const id = ray.collider;
  assert.equal(w.rayCast({ from, to: away, out: ray }), null);
  missed(ray);
  assert.ok(rayCastCollider(w, id, 0, 0, 3, 0, 0, -1, 5, ray));
  assert.equal(rayCastCollider(w, 0, 0, 0, 3, 0, 0, -1, 5, ray), false);
  missed(ray);
  const shape = S.sphereShape(0.5);
  assert.ok(w.shapeCast({ shape, from: to, to: from, out: sweep })?.startsOverlapping);
  assert.equal(w.shapeCast({ shape, from, to: from, out: sweep }), null);
  missed(sweep);
  assert.equal(sweep.startsOverlapping, false);
  assert.ok(w.closestPoint({ point: to, maxDistance: 1, out: point })?.inside);
  assert.equal(w.closestPoint({ point: away, maxDistance: 1, out: point }), null);
  missed(point);
  assert.equal(point.inside, false);
});
