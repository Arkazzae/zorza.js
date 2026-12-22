// The NURBS tessellator and Marching Cubes of examples/nurbs-marching-cubes-experiment. Expected values are worked
// out from analytic surfaces, finite differences, Euler's formula and the face rule, not from the code under test.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CASES, EDGES, FACES, marchingCubes, sampleField } from '../../examples/nurbs-marching-cubes-experiment/marching-cubes.ts';
import {
  createNurbsSurface, evaluateNurbs, nurbsNormal, nurbsSphere, nurbsTorus, revolveNurbs, tessellateNurbs,
  type NurbsSurface, type NurbsSurfaceInput,
} from '../../examples/nurbs-marching-cubes-experiment/nurbs.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { Geometry } from '../../src/asset/primitives.ts';

/** A fixed sequence of numbers in [0, 1). */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = Math.imul(state, 1664525) + 1013904223 >>> 0;
    return state / 2 ** 32;
  };
}

const vertex = (g: Geometry, i: number): number[] => [g.positions[i * 3], g.positions[i * 3 + 1], g.positions[i * 3 + 2]];
const key = (g: Geometry, i: number): string => Array.from(new Uint32Array(g.positions.buffer, g.positions.byteOffset + i * 12, 3)).join();

/**
 * Every directed edge occurs once and its reverse once. `id` names a vertex: its index, or its position bits to
 * weld the vertices NURBS patches keep apart. Returns the Euler characteristic V - E + F.
 */
function closedManifold(g: Geometry, id: (i: number) => string | number = (i) => i): number {
  const edges = new Set<string>(), used = new Set<string | number>();
  for (let i = 0; i < g.indices.length; i += 3) {
    const t = [id(g.indices[i]), id(g.indices[i + 1]), id(g.indices[i + 2])];
    assert.equal(new Set(t).size, 3, 'a triangle repeats a vertex');
    for (let k = 0; k < 3; k++) {
      const edge = `${t[k]}>${t[(k + 1) % 3]}`;
      assert.ok(!edges.has(edge), `edge ${edge} used twice in one direction`);
      edges.add(edge);
      used.add(t[k]);
    }
  }
  for (const edge of edges) assert.ok(edges.has(edge.split('>').reverse().join('>')), `edge ${edge} has no neighbour`);
  return used.size - edges.size / 2 + g.indices.length / 3;
}

function signedVolume(g: Geometry): number {
  let six = 0;
  for (let i = 0; i < g.indices.length; i += 3) {
    const [a, b, c] = [vertex(g, g.indices[i]), vertex(g, g.indices[i + 1]), vertex(g, g.indices[i + 2])];
    six += a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  return six / 6;
}

const sphereDistance = (p: number[], r: number): number => Math.abs(Math.hypot(...p) - r);
const torusDistance = (p: number[], R: number, r: number): number => Math.abs(Math.hypot(Math.hypot(p[0], p[2]) - R, p[1]) - r);

const cylinder = (): NurbsSurface => revolveNurbs({ name: 'cylinder', degree: 1, knots: [0, 0, 1, 1], points: [[2, -1], [2, 1]] });

test('rational quadratics give the exact sphere, torus and cylinder, with analytic normals', () => {
  for (let i = 0; i <= 40; i++) for (let j = 0; j <= 40; j++) {
    const u = i / 40, v = j / 40;
    const s = evaluateNurbs(nurbsSphere(3), u, v).point;
    assert.ok(sphereDistance(s, 3) < 1e-12);
    const t = evaluateNurbs(nurbsTorus(2, 0.5), u, v).point;
    assert.ok(torusDistance(t, 2, 0.5) < 1e-12);
    const c = evaluateNurbs(cylinder(), u, v).point;
    assert.ok(Math.abs(Math.hypot(c[0], c[2]) - 2) < 1e-12 && Math.abs(c[1] - (2 * v - 1)) < 1e-12);
    // Poles included: the sphere's normal is the position over the radius, outwards.
    nurbsNormal(nurbsSphere(3), u, v).forEach((n, k) => assert.ok(Math.abs(n - s[k] / 3) < 1e-5, `sphere normal at ${u}, ${v}`));
    const ring = Math.hypot(t[0], t[2]);
    const out = [t[0] - 2 * t[0] / ring, t[1], t[2] - 2 * t[2] / ring];
    nurbsNormal(nurbsTorus(2, 0.5), u, v).forEach((n, k) => assert.ok(Math.abs(n - out[k] / 0.5) < 1e-9, `torus normal at ${u}, ${v}`));
  }
  // A patch that is one line has no normal anywhere.
  const line = createNurbsSurface({ name: 'line', degreeU: 1, degreeV: 1, knotsU: [0, 0, 1, 1], knotsV: [0, 0, 1, 1], points: [0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0] });
  assert.throws(() => nurbsNormal(line, 0.5, 0.5), /nurbs "line": no normal/);
});

/** A degree 3 by 2 patch with uneven knots and weights over [0, 3] x [0, 2]. */
function wavy(seed: number): NurbsSurface {
  const next = random(seed);
  const points: number[] = [], weights: number[] = [];
  for (let i = 0; i < 6; i++) for (let j = 0; j < 4; j++) {
    points.push(i * 0.6, j * 0.66, next() - 0.5);
    weights.push(0.3 + 2 * next());
  }
  return createNurbsSurface({ name: 'wavy', degreeU: 3, degreeV: 2, knotsU: [2, 2, 2, 2, 3, 5, 8, 8, 8, 8], knotsV: [0, 0, 0, 0.3, 1, 1, 1], points, weights });
}

test('partial derivatives agree with finite differences', () => {
  const next = random(5), h = 1e-6;
  // Knots lie at 1/6, 1/2 and 0.3: a central difference across one would mix two polynomials.
  for (const surface of [wavy(1), wavy(2), nurbsSphere(1)]) for (let n = 0; n < 200; n++) {
    const u = 0.001 + 0.998 * next(), v = 0.001 + 0.998 * next();
    const { du, dv } = evaluateNurbs(surface, u, v);
    for (const [d, plus, minus] of [[du, [u + h, v], [u - h, v]], [dv, [u, v + h], [u, v - h]]] as const) {
      const a = evaluateNurbs(surface, plus[0], plus[1]).point, b = evaluateNurbs(surface, minus[0], minus[1]).point;
      d.forEach((value, k) => assert.ok(Math.abs(value - (a[k] - b[k]) / (2 * h)) < 1e-4, `derivative at ${u}, ${v}`));
    }
  }
});

test('a plain Bezier patch evaluates to the Bernstein sum at degree 7', () => {
  const knots = [...Array(8).fill(0), ...Array(8).fill(1)];
  const points = Array.from({ length: 64 }, (_, i) => [i >> 3, i % 8, ((i >> 3) ** 2) % 5]).flat();
  const surface = createNurbsSurface({ name: 'bezier', degreeU: 7, degreeV: 7, knotsU: knots, knotsV: knots, points });
  const binomial = [1, 7, 21, 35, 35, 21, 7, 1];
  const bernstein = (i: number, t: number): number => binomial[i] * t ** i * (1 - t) ** (7 - i);
  const expected = [0, 0, 0];
  for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) for (let k = 0; k < 3; k++) expected[k] += bernstein(i, 0.3) * bernstein(j, 0.8) * points[(i * 8 + j) * 3 + k];
  evaluateNurbs(surface, 0.3, 0.8).point.forEach((value, k) => assert.ok(Math.abs(value - expected[k]) < 1e-12));
});

/**
 * Two patches over x in [-1, 0] and [0, 1] that share a rational cubic edge at x = 0 with uneven knots. `turned`
 * stores the second patch rotated by half a turn in (u, v): the edge runs the other way and the patch still faces +z.
 */
function pair(turned: boolean): NurbsSurface[] {
  const edgeZ = [0, 0.45, -0.3, 0.35, 0.1], edgeW = [1, 0.4, 2.3, 0.7, 1.3], edgeY = [-1, -0.6, 0.1, 0.4, 1];
  const knots = [0, 0, 0, 0, 0.1, 1, 1, 1, 1];
  const patch = (name: string, side: -1 | 1): NurbsSurface => {
    // u runs along x, v along the edge.
    let columns = [-1, -0.5, 0].map((s, i) => ({
      x: side < 0 ? s : 1 + s, z: edgeY.map((_, j) => (side < 0 ? i : 2 - i) === 2 ? edgeZ[j] : (side < 0 ? 0.25 : 0.9) * ((i + j) % 2)),
      w: edgeW.map((w, j) => (side < 0 ? i : 2 - i) === 2 ? w : 1 + 0.1 * j),
    }));
    let y = edgeY, v = knots;
    if (side > 0 && turned) {
      columns = columns.slice().reverse().map((c) => ({ x: c.x, z: c.z.slice().reverse(), w: c.w.slice().reverse() }));
      y = edgeY.slice().reverse();
      v = knots.map((k) => 1 - k).reverse();
    }
    const input: NurbsSurfaceInput = {
      name, degreeU: 2, degreeV: 3, knotsU: [0, 0, 0, 1, 1, 1], knotsV: v,
      points: columns.flatMap((c) => y.flatMap((py, j) => [c.x, py, c.z[j]])), weights: columns.flatMap((c) => c.w),
    };
    return createNurbsSurface(input);
  };
  return [patch('left', -1), patch('right', 1)];
}

const onSeam = (g: Geometry): string[] => [...new Set(Array.from({ length: g.positions.length / 3 }, (_, i) => i)
  .filter((i) => g.positions[i * 3] === 0).map((i) => key(g, i)))].sort();

test('patches that share an edge give bit-identical positions along it at any pair of densities', () => {
  for (const turned of [false, true]) {
    const [left, right] = pair(turned);
    for (const [a, b] of [[2, 2], [3, 17], [32, 5], [7, 64]]) for (const edge of [1, 9, 40]) {
      const one = tessellateNurbs(left, { segments: { u: a, v: b, edges: { uMax: edge } }, maxTriangles: 1e5 });
      // Turned, the second patch is stored rotated half a turn, so the shared side is its uMax.
      const two = tessellateNurbs(right, { segments: { u: b, v: a, edges: turned ? { uMax: edge } : { uMin: edge } }, maxTriangles: 1e5 });
      assert.equal(onSeam(one).length, edge + 1);
      assert.deepEqual(onSeam(two), onSeam(one), `turned ${turned}, ${a} and ${b}, ${edge} on the edge`);
    }
    // Merged, the shared side takes the larger count: a's v = 4, b's v = 11.
    const both = tessellateNurbs([left, right], { segments: [{ u: 3, v: 4 }, { u: 8, v: 11 }], maxTriangles: 1e5 });
    assert.equal(onSeam(both).length, 12);
    // Across the seam each edge is used twice: the only unmatched edges are the outline of the 2 x 2 square.
    const directed = new Set<string>();
    for (let i = 0; i < both.indices.length; i += 3) for (let k = 0; k < 3; k++) {
      directed.add(`${key(both, both.indices[i + k])}>${key(both, both.indices[i + (k + 1) % 3])}`);
    }
    for (const edge of directed) {
      if (directed.has(edge.split('>').reverse().join('>'))) continue;
      const x = edge.split('>').map((v) => new Float32Array(Uint32Array.from(v.split(','), Number).buffer)[0]);
      assert.ok(x[0] !== 0 || x[1] !== 0, 'a seam edge has no neighbour');
    }
  }
});

test('separate meshes keep the seam only with shared quantisation ranges', () => {
  const parts = pair(true).map((s, i) => tessellateNurbs(s, { segments: { u: 4 + i, v: 9, edges: { uMin: 12, uMax: 12 } }, maxTriangles: 1e4 }));
  // Stored positions of the seam vertices as the GPU reads them.
  const seam = (g: Geometry, ranges?: { aabbMin: number[]; aabbMax: number[] }): string[] => {
    const mesh = buildMesh({ name: 'part', ...g, ranges });
    // The static layout, 24 bytes a vertex; vertices tangent generation adds come after the input's.
    const stride = 24;
    return [...new Set(Array.from({ length: g.positions.length / 3 }, (_, i) => i).filter((i) => g.positions[i * 3] === 0).map((i) =>
      [0, 1, 2].map((k) => {
        const q = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset).getUint16(i * stride + k * 2, true);
        return mesh.aabbMin[k] + q / 65535 * (mesh.aabbMax[k] - mesh.aabbMin[k]);
      }).join()))].sort();
  };
  const ranges = { aabbMin: [-1, -1, -1], aabbMax: [1.3, 1, 1] };
  assert.equal(seam(parts[0], ranges).length, 13);
  assert.deepEqual(seam(parts[0], ranges), seam(parts[1], ranges));
  assert.notDeepEqual(seam(parts[0]), seam(parts[1]), 'each mesh quantises over its own box');
});

test('tessellated sphere, torus and cylinder lie on the surface, closed and outward', () => {
  for (const [u, v] of [[4, 2], [7, 5], [48, 24]]) {
    const sphere = tessellateNurbs(nurbsSphere(2), { segments: { u, v }, maxTriangles: 1e5 });
    for (let i = 0; i < sphere.positions.length / 3; i++) assert.ok(sphereDistance(vertex(sphere, i), 2) < 1e-6);
    assert.equal(closedManifold(sphere, (i) => key(sphere, i)), 2);
    assert.ok(signedVolume(sphere) > 0 && signedVolume(sphere) < 4 / 3 * Math.PI * 8);
    // A grid of u x v quads has 2uv triangles, less one triangle per quad on each pole.
    assert.equal(sphere.indices.length / 3, 2 * u * v - 2 * u);
  }
  const torus = tessellateNurbs(nurbsTorus(2, 0.5), { segments: { u: 40, v: 20 }, maxTriangles: 1600 });
  assert.equal(torus.indices.length / 3, 1600);
  assert.equal(closedManifold(torus, (i) => key(torus, i)), 0);
  // Pappus: 2 pi^2 R r^2.
  assert.ok(Math.abs(signedVolume(torus) - Math.PI ** 2) < 0.3);
  const tube = tessellateNurbs(cylinder(), { segments: { u: 32, v: 3 }, maxTriangles: 1e4 });
  for (let i = 0; i < tube.indices.length; i += 3) {
    const c = [0, 1, 2].map((k) => (vertex(tube, tube.indices[i])[k] + vertex(tube, tube.indices[i + 1])[k] + vertex(tube, tube.indices[i + 2])[k]) / 3);
    const [a, b, d] = [0, 1, 2].map((n) => vertex(tube, tube.indices[i + n]));
    const e = b.map((x, k) => x - a[k]), f = d.map((x, k) => x - a[k]);
    assert.ok((e[1] * f[2] - e[2] * f[1]) * c[0] + (e[0] * f[1] - e[1] * f[0]) * c[2] > 0, 'a triangle faces inwards');
  }
  assert.equal(buildMesh({ name: 'sphere', ...tessellateNurbs(nurbsSphere(1), { segments: { u: 8, v: 4 }, maxTriangles: 100 }) }).indices.byteLength, 48 * 3 * 2);
});

test('NURBS limits and bad input are refused', () => {
  assert.throws(() => tessellateNurbs(nurbsSphere(1), { segments: { u: 16, v: 8 }, maxTriangles: 223 }), /needs 224 triangles, maxTriangles is 223/);
  assert.equal(tessellateNurbs(nurbsSphere(1), { segments: { u: 16, v: 8 }, maxTriangles: 224 }).indices.length, 224 * 3);
  // The count is computed, not built: 4096 x 4096 would be 33 million triangles.
  assert.throws(() => tessellateNurbs(nurbsTorus(2, 1), { segments: { u: 4096, v: 4096 }, maxTriangles: 1 }), /needs 33554432 triangles/);
  assert.throws(() => tessellateNurbs(nurbsSphere(1), { segments: { u: 1, v: 8 }, maxTriangles: 1e4 }), /segments.u/);
  assert.throws(() => tessellateNurbs(nurbsSphere(1), { segments: { u: 4097, v: 8 }, maxTriangles: 1e4 }), /segments.u/);
  const good: NurbsSurfaceInput = { name: 'flat', degreeU: 1, degreeV: 1, knotsU: [0, 0, 1, 1], knotsV: [0, 0, 1, 1], points: [0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0] };
  const refused = (change: Partial<NurbsSurfaceInput>, message: RegExp): void => { assert.throws(() => createNurbsSurface({ ...good, ...change }), message); };
  refused({ degreeU: 8 }, /nurbs "flat": degreeU must be 1 to 7/);
  refused({ knotsU: [0, 0.5, 1, 1] }, /clamped/);
  refused({ knotsU: [0, 0, 1, 0.5] }, /non-decreasing/);
  refused({ knotsU: [0, 0, 0.5, 0.5, 1, 1], points: Array(24).fill(0) }, /interior knot/);
  refused({ points: [0, 0, 0] }, /points needs 12/);
  refused({ weights: [1, 1, 0, 1] }, /weights\[2\]/);
  refused({ points: [0, 0, 0, 0, 1, 0, 1, 0, 0, NaN, 1, 0] }, /not finite/);
  assert.throws(() => evaluateNurbs(createNurbsSurface(good), 1.1, 0), /must lie in \[0, 1\]/);
});

test('the case table draws on each face exactly the segments of the face rule', () => {
  for (let mask = 0; mask < 256; mask++) {
    const inside = (c: number): boolean => (mask >> c & 1) === 1;
    const directed = new Set<string>();
    for (let i = 0; i < CASES[mask].length; i += 3) for (let k = 0; k < 3; k++) directed.add(`${CASES[mask][i + k]},${CASES[mask][i + (k + 1) % 3]}`);
    for (const face of FACES) {
      const onFace = (e: number): boolean => EDGES[e].every((c) => face.includes(c));
      // The triangle edges in this face that no other triangle of the cell closes.
      const drawn = [...directed].filter((s) => s.split(',').every((e) => onFace(Number(e))));
      // By the rule: each run of inside corners is cut off from the side that enters it to the side that leaves it.
      const expected: string[] = [];
      const side = (k: number): number => EDGES.findIndex((e) => e.includes(face[k % 4]) && e.includes(face[(k + 1) % 4]));
      for (let k = 0; k < 4; k++) {
        if (inside(face[k]) || !inside(face[(k + 1) % 4])) continue;
        let end = k + 1;
        while (inside(face[(end + 1) % 4])) end++;
        expected.push(`${side(k)},${side(end)}`);
      }
      assert.deepEqual(drawn.sort(), expected.sort(), `case ${mask}, face ${face}`);
    }
    // Only edges with one inside end carry vertices, and each of them does.
    const crossed = EDGES.flatMap(([a, b], e) => inside(a) !== inside(b) ? [e] : []);
    assert.deepEqual([...new Set(CASES[mask])].sort((a, b) => a - b), crossed);
  }
});

const CELLS = [24, 24, 24] as const, H = 0.125, ORIGIN = [-1.5, -1.5, -1.5] as const;
const field = (f: (x: number, y: number, z: number) => number) => marchingCubes(sampleField(f, CELLS, H, ORIGIN), { maxTriangles: 1e6 });
const ball = (cx: number, r: number) => (x: number, y: number, z: number): number => r - Math.hypot(x - cx, y, z);

test('sphere, torus and touching blobs are closed, outward and of the right Euler characteristic', () => {
  const sphere = field(ball(0, 1));
  assert.equal(closedManifold(sphere), 2);
  // Linear interpolation of a distance field is off by at most h^2 / 8r, here 0.002.
  for (let i = 0; i < sphere.positions.length / 3; i++) {
    const p = vertex(sphere, i), r = Math.hypot(...p);
    assert.ok(sphereDistance(p, 1) < 0.003, `${r}`);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(sphere.normals[i * 3 + k] - p[k] / r) < 0.01);
  }
  assert.ok(Math.abs(signedVolume(sphere) / (4 / 3 * Math.PI) - 1) < 0.02);
  const torus = field((x, y, z) => 0.3 - Math.hypot(Math.hypot(x, z) - 0.9, y));
  assert.equal(closedManifold(torus), 0);
  assert.ok(Math.abs(signedVolume(torus) / (2 * Math.PI ** 2 * 0.9 * 0.3 ** 2) - 1) < 0.05);
  const merged = field((x, y, z) => Math.max(ball(-0.55, 0.6)(x, y, z), ball(0.55, 0.6)(x, y, z)));
  assert.equal(closedManifold(merged), 2);
  const apart = field((x, y, z) => Math.max(ball(-0.7, 0.5)(x, y, z), ball(0.7, 0.5)(x, y, z)));
  assert.equal(closedManifold(apart), 4);
  // Two inside samples across a face diagonal: the rule keeps them apart, two octahedra.
  const values = new Float64Array(5 * 5 * 3).fill(-1);
  values[1 + 5 * (1 + 5)] = values[2 + 5 * (2 + 5)] = 1;
  const diagonal = marchingCubes({ values, dims: [5, 5, 3], spacing: 1 }, { maxTriangles: 100 });
  assert.equal(diagonal.indices.length / 3, 16);
  assert.equal(closedManifold(diagonal), 4);
});

test('all 4096 patterns of two neighbouring cells stay closed', () => {
  for (let pattern = 1; pattern < 4096; pattern++) {
    const values = new Float64Array(5 * 4 * 4).fill(-1);
    for (let i = 0; i < 12; i++) if (pattern >> i & 1) values[1 + i % 3 + 5 * (1 + (i / 3 & 1) + 4 * (1 + (i / 6 | 0)))] = 1;
    const g = marchingCubes({ values, dims: [5, 4, 4], spacing: 1 }, { maxTriangles: 1000 });
    closedManifold(g);
    assert.ok(signedVolume(g) > 0, `pattern ${pattern}`);
  }
});

test('random fields with ambiguous faces stay closed', () => {
  let ambiguous = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const next = random(seed), n = 10;
    // Every third seed uses three levels, so that many samples equal the iso value.
    const values = Float64Array.from({ length: n ** 3 }, (_, i) => {
      const onBox = [i % n, (i / n | 0) % n, i / n / n | 0].some((c) => c === 0 || c === n - 1);
      return onBox ? -1 : seed % 3 ? next() * 2 - 1 : Math.floor(next() * 3) - 1;
    });
    const at = (p: number[]): boolean => values[p[0] + n * (p[1] + n * p[2])] > 0;
    for (let axis = 0; axis < 3; axis++) for (let i = 0; i < n ** 3; i++) {
      const p = [i % n, (i / n | 0) % n, i / n / n | 0];
      const b = (axis + 1) % 3, c = (axis + 2) % 3;
      if (p[b] === n - 1 || p[c] === n - 1) continue;
      const q = (db: number, dc: number): boolean => { const r = p.slice(); r[b] += db; r[c] += dc; return at(r); };
      if (q(0, 0) === q(1, 1) && q(1, 0) === q(0, 1) && q(0, 0) !== q(1, 0)) ambiguous++;
    }
    const g = marchingCubes({ values, dims: [n, n, n], spacing: 0.5 }, { maxTriangles: 1e5 });
    closedManifold(g);
    assert.ok(signedVolume(g) > 0, `seed ${seed}`);
    for (let i = 0; i < g.normals.length; i += 3) assert.ok(Math.abs(Math.hypot(g.normals[i], g.normals[i + 1], g.normals[i + 2]) - 1) < 1e-6);
    buildMesh({ name: 'random', ...g });
  }
  assert.ok(ambiguous > 1000, `${ambiguous} ambiguous faces`);
});

test('a zero gradient takes the normal of the surrounding triangles', () => {
  // Along x the samples alternate, so every central difference is zero: the vertices at x = 1.5 and 2.5, between two
  // interior samples, get no direction from the gradient.
  const row = [-1, 1, -1, 1, -1];
  const values = Float64Array.from({ length: 45 }, (_, i) => row[i % 5]);
  const g = marchingCubes({ values, dims: [5, 3, 3], spacing: 1 }, { maxTriangles: 100 });
  assert.equal(g.indices.length / 3, 32);
  // Each inside layer x = 1 and x = 3 is a slab open at the box, its two faces looking along -x and +x.
  for (let i = 0; i < g.positions.length / 3; i++) {
    const x = g.positions[i * 3], side = Math.floor(x) % 2 ? 1 : -1;
    assert.deepEqual(Array.from(g.normals.subarray(i * 3, i * 3 + 3), (n) => n + 0), [side, 0, 0]);
  }
});

test('chunks that share a sample layer join without a crack', () => {
  // A blobby shape across the seam, with an ambiguous lattice pattern from the ripple.
  const f = (x: number, y: number, z: number): number => 0.9 - Math.hypot(x, y, z) + 0.3 * Math.sin(9 * x) * Math.sin(9 * y) * Math.sin(9 * z);
  const spacing = 3 / 30, origin = [-1.5, -1.5, -1.5] as const;
  const whole = marchingCubes(sampleField(f, [30, 30, 30], spacing, origin), { maxTriangles: 1e6 });
  const chunks = [[0, 13], [13, 17]].map(([from, cells]) =>
    marchingCubes(sampleField(f, [cells, 30, 30], spacing, origin, [from, 0, 0]), { maxTriangles: 1e6 }));
  assert.equal(chunks[0].indices.length + chunks[1].indices.length, whole.indices.length);
  const joined: Geometry = {
    positions: Float32Array.from([...chunks[0].positions, ...chunks[1].positions]),
    normals: whole.normals, uvs: whole.uvs, groups: [],
    indices: Uint32Array.from([...chunks[0].indices, ...[...chunks[1].indices].map((i) => i + chunks[0].positions.length / 3)]),
  };
  closedManifold(joined, (i) => key(joined, i));
  // Each chunk alone is open: the join is what closes it.
  assert.throws(() => closedManifold(chunks[0], (i) => key(chunks[0], i)), /no neighbour/);
  // Positions and normals of the shared layer are the same bytes in both chunks.
  const seamX = Math.fround(origin[0] + 13 * spacing);
  const layer = (g: Geometry): string[] => Array.from({ length: g.positions.length / 3 }, (_, i) => i).filter((i) => g.positions[i * 3] === seamX)
    .map((i) => `${key(g, i)}:${Array.from(g.normals.subarray(i * 3, i * 3 + 3))}`).sort();
  assert.ok(layer(chunks[0]).length > 20);
  assert.deepEqual(layer(chunks[1]), layer(chunks[0]));
});

test('Marching Cubes limits and bad input are refused', () => {
  const sphere = sampleField(ball(0, 1), CELLS, H, ORIGIN);
  const count = marchingCubes(sphere, { maxTriangles: 1e6 }).indices.length / 3;
  assert.throws(() => marchingCubes(sphere, { maxTriangles: count - 1 }), new RegExp(`needs ${count} triangles, maxTriangles is ${count - 1}`));
  assert.equal(marchingCubes(sphere, { maxTriangles: count }).indices.length, count * 3);
  const flat = { values: new Float64Array(8), dims: [2, 2, 2] as const, spacing: 1 };
  assert.equal(marchingCubes(flat, { maxTriangles: 1 }).indices.length, 0);
  assert.throws(() => marchingCubes({ ...flat, values: new Float64Array(7) }, { maxTriangles: 1 }), /values needs 8/);
  assert.throws(() => marchingCubes({ ...flat, spacing: 0 }, { maxTriangles: 1 }), /spacing/);
  assert.throws(() => marchingCubes({ ...flat, margin: 1 }, { maxTriangles: 1 }), /at least 4/);
  assert.throws(() => marchingCubes({ ...flat, values: [0, 0, 0, NaN, 0, 0, 0, 0] }, { maxTriangles: 1 }), /values\[3\] is not finite/);
  assert.throws(() => marchingCubes(flat, { maxTriangles: 0 }), /maxTriangles/);
  assert.throws(() => marchingCubes({ ...flat, dims: [1024, 1024, 128] }, { maxTriangles: 1 }), /exceed/);
});
