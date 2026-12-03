// The primitive generators (src/asset/primitives.ts) and curves (src/asset/curves.ts): three.js r187's arrays
// (fingerprints in three-primitives.json, written by bench/geometry/three-primitives.ts: counts, groups and indices
// exactly, the float arrays within a tolerance; with bench/.vendor present also compared live, bit for bit), vertex
// and index counts, unit normals that agree with the counter-clockwise winding, closed solids of positive volume, UV
// ranges and the v flip, the validation errors, and the curves.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import {
  box, capsule, circle, cone, cylinder, dodecahedron, icosahedron, lathe, octahedron, plane, polyhedron, ring, sphere, tetrahedron, torus,
  torusKnot, tube, type Geometry,
} from '../../src/asset/primitives.ts';
import { catmullRomCurve, cubicBezierCurve, quadraticBezierCurve } from '../../src/asset/curves.ts';
import {
  CASES, compare, digestsOf, FIXTURE, fingerprintOf, loadThree, passes, referenceArrays, SUM_TOLERANCE, weightedSums, zorzaArrays,
  type Case, type Fingerprint,
} from '../../bench/geometry/three-primitives.ts';

type FixtureCase = Case & Fingerprint;
const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { three: string; cases: FixtureCase[] };
const three = await loadThree();

test('every case has three.js r187\'s layout (fingerprints of its arrays, v flipped)', () => {
  assert.equal(fixture.three, '187');
  assert.deepEqual(fixture.cases.map(c => JSON.stringify([c.fn, c.args])), CASES.map(c => JSON.stringify([c.fn, c.args])), 'the JSON lists the cases of the bench script');
  for (const c of fixture.cases) {
    const ours = fingerprintOf(zorzaArrays(c), false);
    const what = `${c.fn}(${JSON.stringify(c.args)})`;
    assert.equal(ours.vertices, c.vertices, `${what}: vertices`);
    assert.equal(ours.indices, c.indices, `${what}: indices`);
    assert.equal(ours.indexDigest, c.indexDigest, `${what}: triangles`);
    assert.deepEqual(ours.groups, c.groups, `${what}: groups`);
    // On a mismatch, `node bench/geometry/three-primitives.ts` with the vendored three shows where the arrays differ.
    for (const attribute of ['positions', 'normals', 'uvs'] as const) {
      ours.sums[attribute].forEach((s, k) => {
        assert.ok(Math.abs(s - c.sums[attribute][k]) <= SUM_TOLERANCE, `${what}: ${attribute} sum ${k}: ${s} against three's ${c.sums[attribute][k]}`);
      });
    }
  }
});

test('named primitive options generate the same complete mesh as positional dimensions', () => {
  assert.deepEqual(box({ width: 2, depthSegments: 4 }), box(2, 1, 1, 1, 1, 4));
  assert.deepEqual(plane({ heightSegments: 4 }), plane(1, 1, 1, 4));
  assert.deepEqual(circle({ thetaLength: 2 }), circle(1, 32, 0, 2));
  assert.deepEqual(ring({ outerRadius: 2, phiSegments: 3 }), ring(0.5, 2, 32, 3));
  assert.deepEqual(sphere({ thetaLength: 1 }), sphere(1, 32, 16, 0, Math.PI * 2, 0, 1));
  assert.deepEqual(cylinder({ radius: 2, radiusTop: 1, height: 4, openEnded: true }), cylinder(1, 2, 4, 32, 1, true));
  assert.deepEqual(cone({ height: 4, openEnded: true }), cone(1, 4, 32, 1, true));
  assert.deepEqual(capsule({ capSegments: 8 }), capsule(1, 1, 8));
  assert.deepEqual(torus({ arc: 2 }), torus(1, 0.4, 12, 48, 2));
  assert.deepEqual(torusKnot({ q: 5 }), torusKnot(1, 0.4, 64, 8, 2, 5));
  const profile = [[0, 0], [1, 1]];
  assert.deepEqual(lathe(profile, { phiLength: 1 }), lathe(profile, 12, 0, 1));
  const curve = quadraticBezierCurve([0, 0, 0], [1, 1, 0], [2, 0, 1]);
  assert.deepEqual(tube(curve, { radius: 0.25 }), tube(curve, 64, 0.25));
  const verts = [1, 0, 0, 0, 1, 0, 0, 0, 1], faces = [0, 1, 2];
  assert.deepEqual(polyhedron(verts, faces, { detail: 1 }), polyhedron(verts, faces, 1, 1));
  for (const solid of [tetrahedron, octahedron, icosahedron, dodecahedron]) {
    assert.deepEqual(solid({ detail: 1 }), solid(1, 1));
  }
  assert.throws(() => cylinder({ height: 0 }), /height/);
});

test('a fingerprint notices one value moved by 1e-3 and two values swapped', () => {
  const g = box(1, 2, 3, 2, 1, 1);
  const base = weightedSums(g.positions);
  const moved = Float32Array.from(g.positions);
  const swapped = Float32Array.from(g.positions);
  for (let i = 0; i < g.positions.length; i++) {
    moved[i] += 1e-3;
    assert.ok(weightedSums(moved).some((s, k) => Math.abs(s - base[k]) > SUM_TOLERANCE), `value ${i}`);
    moved[i] = g.positions[i];
    const j = (i + 7) % g.positions.length;
    if (g.positions[i] === g.positions[j]) continue;
    swapped[i] = g.positions[j]; swapped[j] = g.positions[i];
    assert.ok(weightedSums(swapped).some((s, k) => Math.abs(s - base[k]) > SUM_TOLERANCE), `values ${i} and ${j}`);
    swapped[i] = g.positions[i]; swapped[j] = g.positions[j];
  }
});

test('every case against the vendored three.js, live', { skip: three === null ? 'bench/.vendor is absent (sh bench/fetch-vendors.sh)' : false }, () => {
  for (const c of CASES) {
    const ref = referenceArrays(three!, c);
    const d = compare(zorzaArrays(c), ref);
    assert.ok(passes(d), `${c.fn}(${JSON.stringify(c.args)}): ${JSON.stringify(d)}`);
    assert.deepEqual(digestsOf(zorzaArrays(c), false).digests, digestsOf(ref, true).digests, `${c.fn}: bit for bit`);
  }
});

// ---------------------------------------------------------------------------
// Properties of the arrays

type V3 = [number, number, number];
const vtx = (a: ArrayLike<number>, i: number): V3 => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);

/** Lengths, unit normals, indices in range, and every triangle of non-zero area facing the side its normals face. */
function checkShape(what: string, g: Geometry): void {
  const n = g.positions.length / 3;
  assert.equal(g.normals.length, n * 3, `${what}: normals`);
  assert.equal(g.uvs.length, n * 2, `${what}: uvs`);
  assert.equal(g.indices.length % 3, 0, `${what}: whole triangles`);
  for (const v of g.positions) assert.ok(Number.isFinite(v), `${what}: finite positions`);
  for (const v of g.uvs) assert.ok(Number.isFinite(v), `${what}: finite uvs`);
  for (let i = 0; i < n; i++) assert.ok(Math.abs(len(vtx(g.normals, i)) - 1) < 1e-6, `${what}: normal ${i} has length ${len(vtx(g.normals, i))}`);
  for (const i of g.indices) assert.ok(i < n, `${what}: index ${i} out of range`);
  let faces = 0;
  for (let t = 0; t < g.indices.length; t += 3) {
    const [a, b, c] = [g.indices[t], g.indices[t + 1], g.indices[t + 2]];
    const fn = cross(sub(vtx(g.positions, b), vtx(g.positions, a)), sub(vtx(g.positions, c), vtx(g.positions, a)));
    if (len(fn) < 1e-9) continue;
    faces++;
    const mean: V3 = [0, 0, 0];
    for (const k of [a, b, c]) { const m = vtx(g.normals, k); mean[0] += m[0]; mean[1] += m[1]; mean[2] += m[2]; }
    assert.ok(dot(fn, mean) > 0, `${what}: triangle ${t / 3} is clockwise seen from the side its normals face`);
  }
  assert.ok(faces > 0, `${what}: no triangle of non-zero area`);
  for (const gr of g.groups) assert.ok(gr.start % 3 === 0 && gr.count % 3 === 0 && gr.start + gr.count <= g.indices.length, `${what}: group`);
}

/** Six times the signed volume enclosed: positive when every face is counter-clockwise from outside. */
function volume6(g: Geometry): number {
  let v = 0;
  for (let t = 0; t < g.indices.length; t += 3) {
    v += dot(vtx(g.positions, g.indices[t]), cross(vtx(g.positions, g.indices[t + 1]), vtx(g.positions, g.indices[t + 2])));
  }
  return v;
}

function uvRange(g: Geometry): { u: [number, number]; v: [number, number] } {
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (let i = 0; i < g.uvs.length; i += 2) {
    u0 = Math.min(u0, g.uvs[i]); u1 = Math.max(u1, g.uvs[i]);
    v0 = Math.min(v0, g.uvs[i + 1]); v1 = Math.max(v1, g.uvs[i + 1]);
  }
  return { u: [u0, u1], v: [v0, v1] };
}

const inUnit = (what: string, g: Geometry): void => {
  const r = uvRange(g);
  assert.ok(r.u[0] >= 0 && r.u[1] <= 1 && r.v[0] >= 0 && r.v[1] <= 1, `${what}: uv range ${JSON.stringify(r)}`);
};

test('vertex and index counts', () => {
  const counts = (g: Geometry): [number, number] => [g.positions.length / 3, g.indices.length];
  // Box: a grid per face.
  assert.deepEqual(counts(box(1, 1, 1, 3, 2, 4)), [2 * (5 * 3 + 4 * 5 + 4 * 3), 12 * (4 * 2 + 3 * 4 + 3 * 2)]);
  assert.deepEqual(counts(plane(2, 1, 5, 3)), [6 * 4, 6 * 15]);
  assert.deepEqual(counts(circle(1, 12)), [14, 36]);
  assert.deepEqual(counts(ring(0.5, 1, 10, 3)), [11 * 4, 6 * 30]);
  // A full sphere leaves out the degenerate triangle of each quad at the poles.
  assert.deepEqual(counts(sphere(1, 12, 7)), [13 * 8, 6 * 12 * 6]);
  assert.deepEqual(counts(sphere(1, 12, 7, 0, Math.PI, 0.3, 1)), [13 * 8, 6 * 12 * 7]);
  assert.deepEqual(counts(cylinder(1, 1, 2, 10, 3)), [11 * 4 + 2 * (10 + 11), 6 * 30 + 2 * 30]);
  assert.deepEqual(counts(cylinder(1, 1, 2, 10, 3, true)), [11 * 4, 6 * 30]);
  // A cone has no top cap and no triangles of zero area at its tip.
  assert.deepEqual(counts(cone(1, 2, 10, 3)), [11 * 4 + 21, 6 * 30 - 30 + 30]);
  assert.deepEqual(counts(capsule(1, 2, 3, 10, 2)), [11 * (2 * 3 + 2 + 1), 6 * 10 * 8]);
  assert.deepEqual(counts(torus(1, 0.3, 6, 20)), [7 * 21, 6 * 120]);
  assert.deepEqual(counts(torusKnot(1, 0.3, 30, 6)), [31 * 7, 6 * 180]);
  assert.deepEqual(counts(lathe([[0, 0], [1, 0.5], [0.5, 1], [0, 1.5]], 8)), [9 * 4, 6 * 8 * 3]);
  assert.deepEqual(counts(tube(catmullRomCurve([[0, 0, 0], [1, 1, 0], [2, 0, 0]]), 20, 0.2, 6)), [21 * 7, 6 * 120]);
  // Polyhedra: (detail + 1)² triangles per face, three vertices of their own each.
  for (const [g, faces] of [[tetrahedron, 4], [octahedron, 8], [icosahedron, 20], [dodecahedron, 36]] as const) {
    for (const detail of [0, 1, 3]) {
      const t = faces * (detail + 1) ** 2;
      assert.deepEqual(counts(g(1, detail)), [3 * t, 3 * t], `${g.name} detail ${detail}`);
    }
  }
  // Defaults are three's.
  assert.deepEqual(counts(box()), [24, 36]);
  assert.deepEqual(counts(sphere()), [33 * 17, 6 * 32 * 15]);
  assert.deepEqual(counts(cylinder()), [33 * 2 + 2 * 65, 6 * 32 + 2 * 96]);
  assert.deepEqual(counts(torus()), [13 * 49, 6 * 12 * 48]);
  assert.deepEqual(counts(tube()), [65 * 9, 6 * 64 * 8]);
});

test('normals are unit length and every triangle is counter-clockwise from the side they face', () => {
  const shapes: [string, Geometry][] = [
    ['box', box(1.5, 2, 0.75, 3, 2, 1)], ['plane', plane(2, 1, 3, 2)],
    ['circle', circle(1.5, 7, 0.3, 4)], ['ring', ring(0.4, 1.2, 9, 2)], ['sphere', sphere(1.5, 10, 6)],
    ['sphere cut', sphere(1, 8, 5, 0.4, 4, 0.3, 2)], ['cylinder', cylinder(0.5, 1, 2, 7, 3)], ['cylinder open', cylinder(1, 0.5, 1.5, 6, 1, true, 0.5, 4)],
    ['cone', cone(1, 2, 9, 2)], ['capsule', capsule(0.5, 1.2, 3, 7, 2)], ['torus', torus(1, 0.3, 5, 9)], ['torus cut', torus(1.2, 0.4, 4, 7, 4, 0.5, 3)],
    ['torusKnot', torusKnot()], ['lathe', lathe([[0.2, -1], [0.6, -0.6], [0.5, 0], [0.8, 0.7], [0, 1]], 7)], ['lathe default', lathe()],
    ['tube', tube(catmullRomCurve([[0, 0, 0], [1, 1, 0], [2, 0, 1], [3, 1, 2]]), 30, 0.2, 8)],
    ['tube closed', tube(catmullRomCurve([[0, 0, 0], [2, 0, 0], [2, 0, 2], [0, 1, 2]], true), 40, 0.3, 8, true)],
    ['tetrahedron', tetrahedron()], ['octahedron', octahedron(1, 2)], ['icosahedron', icosahedron(1, 1)], ['dodecahedron', dodecahedron()],
  ];
  for (const [what, g] of shapes) checkShape(what, g);
});

test('closed solids enclose a positive volume (outward faces)', () => {
  const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol * Math.abs(b);
  // Six times the volume against the exact solid, loosely for the tessellated round ones.
  assert.ok(near(volume6(box(1.5, 2, 0.75, 3, 2, 1)) / 6, 1.5 * 2 * 0.75, 1e-6));
  // A negative size turns three's box inside out, normals and winding disagreeing, here as there; mirror a part
  // with a negative scale in a model instead (test/asset/model.test.ts).
  assert.ok(volume6(box(-1, 1, 2)) < 0);
  assert.ok(near(volume6(sphere(1, 64, 32)) / 6, (4 / 3) * Math.PI, 0.01));
  assert.ok(near(volume6(cylinder(0.5, 1, 2, 64)) / 6, (Math.PI * 2 / 3) * (0.25 + 0.5 + 1), 0.01));
  assert.ok(near(volume6(cone(1, 2, 64)) / 6, (Math.PI * 2) / 3, 0.01));
  assert.ok(near(volume6(capsule(0.5, 1, 16, 64)) / 6, Math.PI * 0.25 * 1 + (4 / 3) * Math.PI * 0.125, 0.01));
  assert.ok(near(volume6(torus(1, 0.3, 32, 64)) / 6, 2 * Math.PI ** 2 * 1 * 0.09, 0.01));
  for (const g of [tetrahedron(), octahedron(), icosahedron(1, 2), dodecahedron(), torusKnot()]) assert.ok(volume6(g) > 0);
});

test('uv: v is flipped from three\'s, so an image is upright on a face seen from outside', () => {
  for (const [what, g] of [
    ['box', box(1, 2, 3, 2, 3, 4)], ['plane', plane()], ['circle', circle()], ['ring', ring()], ['cylinder', cylinder()], ['cone', cone()],
    ['torus', torus()], ['torusKnot', torusKnot()], ['lathe', lathe()], ['tube', tube()],
  ] as const) inUnit(what, g);
  // The pole rows of a sphere and a capsule are offset by half a segment in u, as three's.
  for (const g of [sphere(1, 8, 4), capsule(1, 1, 2, 8)]) {
    const r = uvRange(g);
    assert.ok(r.u[0] >= -0.5 / 8 && r.u[1] <= 1 + 0.5 / 8 && r.v[0] === 0 && r.v[1] === 1, JSON.stringify(r));
  }
  // Polyhedra: three moves u past 1 on triangles across the seam.
  for (const g of [tetrahedron(1, 1), icosahedron(1, 2), dodecahedron()]) {
    const r = uvRange(g);
    assert.ok(r.u[0] >= 0 && r.u[1] < 2 && r.v[0] >= 0 && r.v[1] <= 1, JSON.stringify(r));
  }
  // Zorza's uv origin is the image's top left (ARCHITECTURE §2): the top-left corner of a plane and of the box's
  // +z face (group 4) seen from +z is uv (0, 0), the bottom-right (1, 1).
  const corner = (g: Geometry, first: number, count: number, sx: number, sy: number): number[] => {
    let best = -1, score = -Infinity;
    for (let t = first; t < first + count; t++) {
      const i = g.indices[t];
      const s = sx * g.positions[i * 3] + sy * g.positions[i * 3 + 1];
      if (s > score) { score = s; best = i; }
    }
    return [g.uvs[best * 2], g.uvs[best * 2 + 1]];
  };
  const p = plane(2, 1, 3, 2);
  assert.deepEqual(corner(p, 0, p.indices.length, -1, 1), [0, 0]);
  assert.deepEqual(corner(p, 0, p.indices.length, 1, -1), [1, 1]);
  const b = box(1, 1, 1, 2, 2, 2);
  const front = b.groups[4];
  assert.deepEqual(corner(b, front.start, front.count, -1, 1), [0, 0]);
  assert.deepEqual(corner(b, front.start, front.count, 1, -1), [1, 1]);
  assert.deepEqual(b.groups.map(gr => gr.materialIndex), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(cylinder().groups.map(gr => gr.materialIndex), [0, 1, 2]);
  assert.deepEqual(cone().groups.map(gr => gr.materialIndex), [0, 2]);
});

test('a geometry spreads into buildMesh', () => {
  const m = buildMesh({ name: 'crate', ...box(1, 2, 3) });
  assert.equal(m.vertexCount, 24);
  assert.deepEqual(Array.from(m.aabbMin), [-0.5, -1, -1.5]);
  assert.deepEqual(Array.from(m.aabbMax), [0.5, 1, 1.5]);
  assert.equal(m.submeshes.length, 1);
  for (const g of [sphere(), cylinder(), cone(), capsule(), torus(), torusKnot(), lathe(), tube(), icosahedron(1, 2), ring(), circle()]) {
    assert.ok(buildMesh({ name: 'shape', ...g }).vertexCount >= g.positions.length / 3);
  }
});

test('invalid parameters fail with an EngineError naming the generator and the parameter', () => {
  const fails = (f: () => unknown, re: RegExp): void => { assert.throws(f, (e: Error) => e.name === 'EngineError' && re.test(e.message), re.source); };
  fails(() => box(1, 1, 1, 0), /^box: widthSegments is 0; it needs at least 1/);
  fails(() => box(NaN), /^box: width is NaN/);
  fails(() => plane(1, 1, 1, 0.5), /^plane: heightSegments is 0.5/);
  fails(() => cylinder(1, 1, 0), /^cylinder: height is 0/);
  fails(() => circle(0), /^circle: radius is 0/);
  fails(() => ring(0.5, 0), /^ring: outerRadius is 0/);
  fails(() => torus(1, 0.4, 0), /^torus: radialSegments is 0/);
  fails(() => torusKnot(1, 0.4, 64, 8, 0), /^torusKnot: p is 0/);
  fails(() => lathe([[0, 0]]), /^lathe: points needs at least 2 points/);
  fails(() => lathe([[0, 0], [1, 1], [1, 1]]), /^lathe: points\[2\] equals points\[1\]/);
  fails(() => lathe([[0, 0], [1, 1], [0, 0]]), /^lathe: the profile turns back on itself at points\[1\]/);
  fails(() => lathe([[0, 0], ['a' as unknown as number, 1]]), /^lathe: points\[1\] is \(a, 1\)/);
  fails(() => tube({} as never), /^tube: path is not a curve/);
  fails(() => tube({ getPoint: () => [NaN, 0, 0] }, 4), /curve.getPoint\(0\) is \(NaN, 0, 0\)/);
  fails(() => polyhedron([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 3]), /^polyhedron: indices\[2\] is 3/);
  fails(() => icosahedron(1, -1), /^polyhedron: detail is -1/);
  fails(() => sphere(1, 1e9), /^sphere: widthSegments is 1000000000, more than/);
  // Where three clamps a count, the same minimum applies.
  assert.equal(sphere(1, 1, 1).positions.length / 3, 4 * 3);
  assert.equal(circle(1, 2).positions.length / 3, 5);
});

test('curves: Catmull-Rom through its points, Bézier from the first to the last, three\'s defaults', () => {
  const pts: [number, number, number][] = [[0, 0, 0], [1, 2, 0], [3, 1, 1], [4, 0, -1]];
  for (const type of ['centripetal', 'chordal', 'catmullrom'] as const) {
    const c = catmullRomCurve(pts, false, type);
    pts.forEach((p, i) => {
      const q = c.getPoint(i / (pts.length - 1));
      assert.ok(Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < 1e-12, `${type}: point ${i}`);
    });
    const closed = catmullRomCurve(pts, true, type);
    pts.forEach((p, i) => {
      const q = closed.getPoint(i / pts.length);
      assert.ok(Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < 1e-12, `${type} closed: point ${i}`);
    });
    assert.deepEqual(closed.getPoint(1), closed.getPoint(0));
  }
  const d = catmullRomCurve([{ x: 1, y: 2, z: 3 }, [4, 5, 6]]);
  assert.deepEqual([d.closed, d.curveType, d.tension, d.arcLengthDivisions], [false, 'centripetal', 0.5, 200]);
  assert.deepEqual(d.points, [[1, 2, 3], [4, 5, 6]]);
  assert.deepEqual(quadraticBezierCurve([0, 0, 0], [1, 1, 0], [2, 0, 0]).getPoint(0.5), [1, 0.5, 0]);
  assert.deepEqual(cubicBezierCurve([0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]).getPoint(1), [1, 0, 0]);
  assert.throws(() => catmullRomCurve([[0, 0, 0]]), /catmullRomCurve: points needs at least 2 points/);
  assert.throws(() => catmullRomCurve([[0, 0, 0], [1, 1, 1]], false, 'linear' as never), /curveType is linear/);
  // A curve of your own: any getPoint, returning [x, y, z] or { x, y, z }.
  const g = tube({ getPoint: t => ({ x: t * 4, y: Math.sin(t * Math.PI), z: 0 }) }, 16, 0.1, 6);
  checkShape('tube along a curve of your own', g);
  // The tube's rings are at equal distances along the curve.
  const ring0 = vtx(g.positions, 0), centres: V3[] = [];
  for (let i = 0; i <= 16; i++) {
    const c: V3 = [0, 0, 0];
    for (let j = 0; j < 6; j++) { const p = vtx(g.positions, i * 7 + j); c[0] += p[0] / 6; c[1] += p[1] / 6; c[2] += p[2] / 6; }
    centres.push(c);
  }
  const steps = centres.slice(1).map((c, i) => len(sub(c, centres[i])));
  assert.ok(Math.max(...steps) / Math.min(...steps) < 1.02, `steps ${steps.map(s => s.toFixed(4)).join(' ')}`);
  void ring0;
});
