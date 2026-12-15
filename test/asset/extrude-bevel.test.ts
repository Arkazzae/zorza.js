// extrude's steps, bevel and path (src/asset/outline.ts) against closed forms: a closed surface wound one way, the
// vertex and triangle counts, the volume and the area of a bevelled box and of a bevelled ring, a circle swept along
// a line and along a quarter circle (Pappus), the bevel's profile (a quarter ellipse, three.js's), its normals
// (smooth inside the bevel, hard at its seams and at the outline's corners), uvs, groups, the frames the tube uses,
// and the errors.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { curveFrames, type Curve } from '../../src/asset/curves.ts';
import { extrude } from '../../src/asset/outline.ts';
import { tube, type Geometry } from '../../src/asset/primitives.ts';
import { area, bounds, normalProblems, openEdges, volume, vtx, type V3 } from '../../bench/geometry/solid-checks.ts';

type P2 = [number, number];

const rect = (w: number, h: number): P2[] => [[0, 0], [w, 0], [w, h], [0, h]];
/** A regular polygon of `m` corners on a circle of radius r round (cx, cy), counter-clockwise from +x. */
const polygon = (m: number, r: number, cx = 0, cy = 0): P2[] =>
  Array.from({ length: m }, (_, i) => [cx + r * Math.cos((i / m) * 2 * Math.PI), cy + r * Math.sin((i / m) * 2 * Math.PI)] as P2);

/** The bevel's rows from the cap's rim (k = 0) to the walls (k = segments): how far out and how far past the end. */
function profile(thickness: number, size: number, offset: number, segments: number): { d: number[]; z: number[] } {
  const d: number[] = [], z: number[] = [];
  for (let k = 0; k <= segments; k++) {
    const a = (k / segments) * Math.PI / 2;
    d.push(size * Math.sin(a) + offset);
    z.push(thickness * Math.cos(a));
  }
  return { d, z };
}

const near = (got: number, want: number, rel: number, what: string): void =>
  assert.ok(Math.abs(got - want) <= rel * Math.abs(want), `${what}: ${got} against ${want}`);

function closed(what: string, g: Geometry): void {
  assert.deepEqual(openEdges(g), [], `${what}: a closed surface`);
  assert.deepEqual(normalProblems(g), [], `${what}: normals`);
  assert.ok(volume(g) > 0, `${what}: faces out`);
}

/** Vertices and triangles for n points, h holes, `steps` and `segments` bevel segments (0 without a bevel). */
function counts(n: number, h: number, steps: number, segments: number): { vertices: number; triangles: number } {
  const rows = steps + 1 + (segments > 0 ? 2 * (segments + 1) : 0);
  return { vertices: 2 * n + 2 * n * rows, triangles: 2 * (n + 2 * h - 2) + 2 * n * (steps + 2 * segments) };
}

test('steps: the walls cut into equal bands, the solid unchanged', () => {
  for (const steps of [1, 2, 5]) {
    const g = extrude(rect(2, 1), { depth: 3, steps });
    const c = counts(4, 0, steps, 0);
    assert.equal(g.positions.length / 3, c.vertices);
    assert.equal(g.indices.length / 3, c.triangles);
    closed(`steps ${steps}`, g);
    near(volume(g), 6, 1e-9, `steps ${steps}: volume`);
    near(area(g), 2 * 2 + 6 * 3, 1e-9, `steps ${steps}: area`);
    const zs = new Set<number>();
    for (let i = 8; i < g.positions.length / 3; i++) zs.add(g.positions[i * 3 + 2]);
    assert.deepEqual([...zs].sort((a, b) => a - b), Array.from({ length: steps + 1 }, (_, s) => Math.fround(3 * (s / steps))));
  }
});

test('a bevelled box: counts, a closed surface, and the volume and area of its quarter-ellipse profile', () => {
  const w = 2, h = 1;
  for (const [depth, steps, thickness, size, offset, segments] of [
    [1, 1, 0.2, 0.1, 0, 1], [1, 1, 0.2, 0.1, 0, 3], [1.5, 4, 0.3, 0.2, 0.05, 5], [1, 2, 0.2, 0.1, -0.05, 2], [0.5, 1, 0.1, -0.05, 0.1, 3],
  ]) {
    const what = `depth ${depth}, steps ${steps}, bevel ${thickness}/${size}/${offset}/${segments}`;
    const g = extrude(rect(w, h), { depth, steps, bevelEnabled: true, bevelThickness: thickness, bevelSize: size, bevelOffset: offset, bevelSegments: segments });
    const c = counts(4, 0, steps, segments);
    assert.equal(g.positions.length / 3, c.vertices, `${what}: vertices`);
    assert.equal(g.indices.length / 3, c.triangles, `${what}: triangles`);
    closed(what, g);
    // A right-angled corner moves out along its diagonal by √2 · d, so the section at offset d is (w + 2d) × (h + 2d).
    const A = (d: number): number => (w + 2 * d) * (h + 2 * d);
    const P = (d: number): number => 2 * (w + h + 4 * d);
    const p = profile(thickness, size, offset, segments);
    let v = A(size + offset) * depth, s = P(size + offset) * depth + 2 * A(offset);
    for (let k = 0; k < segments; k++) {
      const d1 = p.d[k], d2 = p.d[k + 1], dz = p.z[k] - p.z[k + 1];
      // The section's area is quadratic in d, and d is linear in z within a segment.
      v += 2 * dz * (w * h + (w + h) * (d1 + d2) + 4 * (d1 * d1 + d1 * d2 + d2 * d2) / 3);
      s += 2 * (P(d1) + P(d2)) / 2 * Math.hypot(d2 - d1, dz);
    }
    near(volume(g), v, 1e-6, `${what}: volume`);
    near(area(g), s, 1e-6, `${what}: area`);
    const b = bounds(g), out = Math.max(offset, size + offset);
    for (const [k, want] of [[0, -out], [1, -out], [2, -thickness]] as const) near(b.min[k], want, 1e-6, `${what}: bounds min ${k}`);
    for (const [k, want] of [[0, w + out], [1, h + out], [2, depth + thickness]] as const) near(b.max[k], want, 1e-6, `${what}: bounds max ${k}`);
  }
});

test('three.js\'s bevel defaults when only bevelEnabled is set: thickness 0.2, size 0.1, offset 0, 3 segments', () => {
  const g = extrude(rect(2, 1), { bevelEnabled: true });
  const want = extrude(rect(2, 1), { depth: 1, steps: 1, bevelEnabled: true, bevelThickness: 0.2, bevelSize: 0.1, bevelOffset: 0, bevelSegments: 3 });
  assert.deepEqual(g, want);
  // bevelSize follows bevelThickness as three's does: bevelThickness − 0.1.
  const thick = extrude(rect(2, 1), { bevelEnabled: true, bevelThickness: 0.5 });
  near(bounds(thick).max[0], 2.4, 1e-6, 'bevelSize 0.4');
});

test('a bevelled ring (a polygon with a polygon hole): the section\'s area is linear in the offset', () => {
  const m = 24, R = 2, r = 1, depth = 0.8, thickness = 0.15, size = 0.1, segments = 4;
  const g = extrude(polygon(m, R), { holes: [polygon(m, r)], depth, bevelEnabled: true, bevelThickness: thickness, bevelSize: size, bevelSegments: segments });
  const c = counts(2 * m, 1, 1, segments);
  assert.equal(g.positions.length / 3, c.vertices);
  assert.equal(g.indices.length / 3, c.triangles);
  closed('ring', g);
  // Offset by d, the outer polygon's apothem grows by d and the hole's shrinks by d.
  const t = Math.tan(Math.PI / m), a = R * Math.cos(Math.PI / m), ah = r * Math.cos(Math.PI / m);
  const A = (d: number): number => m * t * ((a + d) ** 2 - (ah - d) ** 2);
  const p = profile(thickness, size, 0, segments);
  let v = A(size) * depth;
  for (let k = 0; k < segments; k++) v += 2 * (p.z[k] - p.z[k + 1]) * A((p.d[k] + p.d[k + 1]) / 2);
  near(volume(g), v, 1e-6, 'ring volume');
});

test('the bevel\'s normals: smooth between its segments, hard at the cap, at the walls and at the corners', () => {
  const thickness = 0.2, size = 0.1, segments = 3, depth = 1;
  const g = extrude(rect(2, 1), { depth, bevelEnabled: true, bevelThickness: thickness, bevelSize: size, bevelSegments: segments });
  const p = profile(thickness, size, 0, segments);
  // Front facets in (outward, z), from the rim down to the walls: perpendicular to each chord, facing out and up.
  const facets = Array.from({ length: segments }, (_, k) => {
    const nb = p.z[k] - p.z[k + 1], nz = p.d[k + 1] - p.d[k], l = Math.hypot(nb, nz);
    return [nb / l, nz / l];
  });
  const row = (k: number): number[] => {
    if (k === 0) return facets[0];
    if (k === segments) return facets[segments - 1];
    const s = [facets[k - 1][0] + facets[k][0], facets[k - 1][1] + facets[k][1]], l = Math.hypot(s[0], s[1]);
    return [s[0] / l, s[1] / l];
  };
  // The strip of the bottom edge (y = 0, outward −y): every vertex there with its normal.
  const strip: { p: V3; n: V3 }[] = [];
  for (let i = 8; i < g.positions.length / 3; i++) {
    const n = vtx(g.normals, i);
    if (Math.abs(n[0]) < 1e-9 && n[1] < 0) strip.push({ p: vtx(g.positions, i), n });
  }
  for (const { p: q, n } of strip) {
    if (q[2] > depth + 1e-6 || q[2] < -1e-6) {
      const front = q[2] > depth, k = p.z.findIndex(z => Math.abs((front ? depth + z : -z) - q[2]) < 1e-6);
      assert.ok(k >= 0, `a bevel row at z ${q[2]}`);
      const [nb, nz] = row(k);
      assert.ok(Math.abs(n[1] + nb) < 1e-6 && Math.abs(n[2] - (front ? nz : -nz)) < 1e-6, `row ${k} (${front ? 'front' : 'back'}): ${n} against ${[0, -nb, front ? nz : -nz]}`);
    }
  }
  // Each seam row is there twice: as the bevel's (its last facet's normal) and as the wall's (level).
  const seam = strip.filter(s => Math.abs(s.p[2] - depth) < 1e-9);
  assert.equal(seam.length, 4, 'two corners of the front seam, once for the bevel and once for the wall');
  assert.ok(seam.some(s => s.n[2] === 0 && s.n[1] === -1) && seam.some(s => s.n[2] > 0.05), 'hard at the seam');
  // The cap keeps its own vertices and +z; the corners between edges keep a vertex per edge (sharp).
  for (let i = 0; i < 4; i++) assert.deepEqual(vtx(g.normals, i), [0, 0, 1]);
  const corner: V3 = [Math.fround(2.1), Math.fround(-0.1), Math.fround(depth)];
  const at = [];
  for (let i = 0; i < g.positions.length / 3; i++) if (vtx(g.positions, i).every((c, k) => c === corner[k])) at.push(vtx(g.normals, i));
  assert.ok(at.some(n => n[0] === 1 && n[2] === 0) && at.some(n => n[1] === -1 && n[2] === 0), 'each wall at the corner keeps its own level normal');
  // One segment is a flat chamfer: both rows take the facet's normal.
  const chamfer = extrude(rect(2, 1), { bevelEnabled: true, bevelSegments: 1 });
  const tilted = new Set<string>();
  for (let i = 8; i < chamfer.positions.length / 3; i++) {
    const n = vtx(chamfer.normals, i);
    if (n[2] > 1e-9 && n[2] < 1 - 1e-9) tilted.add(n.join(','));
  }
  assert.equal(tilted.size, 4, 'one tilted normal per edge of the front chamfer');
});

test('uv: walls run u along the ring at the walls\' offset and v along the profile; caps as outline', () => {
  const thickness = 0.2, size = 0.1, segments = 2, depth = 1;
  const g = extrude(rect(2, 1), { depth, bevelEnabled: true, bevelThickness: thickness, bevelSize: size, bevelSegments: segments });
  // Caps: the cap ring's point (x, 1 − y).
  for (let i = 0; i < 8; i++) {
    assert.equal(g.uvs[i * 2], g.positions[i * 3]);
    assert.equal(g.uvs[i * 2 + 1], Math.fround(1 - g.positions[i * 3 + 1]));
  }
  const p = profile(thickness, size, 0, segments);
  let arc = 0;
  const along = [0];
  for (let k = segments - 1; k >= 0; k--) { arc += Math.hypot(p.d[k + 1] - p.d[k], p.z[k] - p.z[k + 1]); along.unshift(arc); }
  const us = new Set<number>(), vs = new Set<number>();
  for (let i = 8; i < g.positions.length / 3; i++) { us.add(g.uvs[i * 2]); vs.add(g.uvs[i * 2 + 1]); }
  // The walls' ring is 2.2 × 1.2: u at its corners.
  assert.deepEqual([...us].sort((a, b) => a - b), [0, 2.2, 3.4, 5.6, 6.8].map(Math.fround));
  const wantV = [...along.map(a => -a), 0, depth, ...along.map(a => depth + a)].map(v => Math.fround(1 - Math.fround(v)));
  assert.deepEqual([...vs].sort((a, b) => a - b), [...new Set(wantV)].sort((a, b) => a - b));
});

test('groups: the caps in 0, the walls and the bevel in 1 (three.js\'s side group), so [caps, sides] materials carry over', () => {
  const g = extrude(rect(2, 1), { bevelEnabled: true, steps: 2 });
  const caps = 2 * 3 * 2;
  assert.deepEqual(g.groups, [{ start: 0, count: caps, materialIndex: 0 }, { start: caps, count: g.indices.length - caps, materialIndex: 1 }]);
});

/** A straight line from a to b as a curve. */
const line = (a: V3, b: V3): Curve => ({ getPoint: (t: number) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t] });

test('along a path: x along the frames\' normal, y along their binormal, the caps facing along the path', () => {
  const m = 16, r = 0.5, L = 3;
  const circle = polygon(m, r), A = (m / 2) * r * r * Math.sin(2 * Math.PI / m);
  const straight = extrude(circle, { extrudePath: line([1, 2, 3], [1, 2, 3 + L]), steps: 3 });
  closed('a straight path', straight);
  near(volume(straight), A * L, 1e-6, 'a straight path: volume (float32 positions)');
  const c = counts(m, 0, 3, 0);
  assert.equal(straight.positions.length / 3, c.vertices);
  assert.equal(straight.indices.length / 3, c.triangles);
  for (let i = 0; i < m; i++) assert.deepEqual(vtx(straight.normals, i), [0, 0, 1], 'the front cap faces along the path');
  for (let i = m; i < 2 * m; i++) assert.deepEqual(vtx(straight.normals, i), [0, 0, -1], 'the back cap faces back');

  // A quarter circle of radius 4 in the xz plane: Pappus, the area times the length its centroid travels.
  const Rp = 4, steps = 64;
  const arc: Curve = { getPoint: (t: number) => [Rp * Math.cos(t * Math.PI / 2), 0, Rp * Math.sin(t * Math.PI / 2)] };
  const swept = extrude(circle, { extrudePath: arc, steps });
  closed('a quarter circle', swept);
  // The side faces span chords. Each straight wedge contributes area times the tangent projection of its chord.
  near(volume(swept), A * Rp * steps * Math.sin(Math.PI / (2 * steps)), 1e-6, 'a quarter circle: volume');
  // The rows sit on the frames the tube computes for the same path.
  const frames = curveFrames(arc, steps, false);
  const first = 2 * m;
  for (const s of [0, 17, steps]) {
    for (let j = 0; j < m; j++) {
      // Edge j's strip holds rows of (a, b): a is point j; row s of the body.
      const i = first + j * 2 * (steps + 1) + 2 * s;
      const [x, y] = circle[j], P = frames.points[s], N = frames.normals[s], B = frames.binormals[s];
      const want = [0, 1, 2].map(k => P[k] + x * N[k] + y * B[k]);
      const got = vtx(swept.positions, i);
      assert.ok(got.every((v, k) => Math.abs(v - want[k]) < 1e-5), `row ${s}, point ${j}: ${got} against ${want}`);
    }
  }
  // So a polygon of the tube's ring is the tube's vertices: (x, y) = r · (−cos a, sin a).
  const ring = Array.from({ length: m }, (_, j) => [-r * Math.cos((j / m) * 2 * Math.PI), r * Math.sin((j / m) * 2 * Math.PI)] as P2);
  const t = tube(arc, steps, r, m);
  const e = extrude(ring, { extrudePath: arc, steps });
  for (let s = 0; s <= steps; s += 8) {
    for (let j = 0; j < m; j++) {
      // The sampled tube ring winds clockwise. The outer wall walks counter-clockwise from point zero.
      const ours = vtx(e.positions, first + ((m - j) % m) * 2 * (steps + 1) + 2 * s), theirs = vtx(t.positions, s * (m + 1) + j);
      assert.ok(ours.every((v, k) => Math.abs(v - theirs[k]) < 1e-5), `tube row ${s}, point ${j}`);
    }
  }
});

test('a bevel along a path: at each end along the path\'s tangent there, the same solid as a straight bevelled extrusion', () => {
  const options = { bevelEnabled: true, bevelThickness: 0.2, bevelSize: 0.1, bevelSegments: 3 } as const;
  const straight = extrude(rect(2, 1), { ...options, depth: 2, steps: 2 });
  const along = extrude(rect(2, 1), { ...options, extrudePath: line([0, 0, 0], [0, 0, 2]), steps: 2 });
  closed('bevel along a path', along);
  near(volume(along), volume(straight), 1e-6, 'volume');
  near(area(along), area(straight), 1e-6, 'area');
  const b = bounds(along);
  near(b.min[2], -0.2, 1e-6, 'starts a thickness before the path');
  near(b.max[2], 2.2, 1e-6, 'ends a thickness after it');
});

test('extrusions that cannot be built fail with an EngineError that says why', () => {
  const fails = (f: () => unknown, re: RegExp): void => { assert.throws(f, (e: Error) => e.name === 'EngineError' && re.test(e.message), re.source); };
  const box = rect(2, 1);
  fails(() => extrude(box, { bevelSize: 0.1 }), /^extrude: bevel options need bevelEnabled: true/);
  fails(() => extrude(box, { bevelSegments: 2 }), /^extrude: bevel options need bevelEnabled: true/);
  fails(() => extrude(box, { bevelEnabled: 1 as never }), /^extrude: bevelEnabled is 1, not true or false$/);
  fails(() => extrude(box, { bevelEnabled: true, bevelThickness: 0 }), /^extrude: bevelThickness is 0; it needs to be positive$/);
  fails(() => extrude(box, { bevelEnabled: true, bevelSize: NaN }), /^extrude: bevelSize is NaN, not a finite number$/);
  fails(() => extrude(box, { bevelEnabled: true, bevelSegments: 0 }), /^extrude: bevelSegments is 0; it needs at least 1$/);
  fails(() => extrude(box, { steps: 0 }), /^extrude: steps is 0; it needs at least 1$/);
  fails(() => extrude(box, { depth: 2, extrudePath: line([0, 0, 0], [0, 0, 1]) }), /^extrude: depth and extrudePath are both given/);
  fails(() => extrude(box, { extrudePath: {} as never }), /^extrude: extrudePath is not a curve/);
  fails(() => extrude(box, { extrudePath: line([1, 1, 1], [1, 1, 1]) }), /^extrude: extrudePath has no length$/);
  // A bevel that turns an edge round: the 1-unit edges shrink by 2 × 0.6.
  fails(() => extrude(box, { bevelEnabled: true, bevelOffset: -0.6 }), /^extrude: offset by -0\.6 for the bevel, the edge from outer\[\d\] to outer\[\d\] turns round/);
  // A bevel that closes a V-shaped notch 0.2 wide at its mouth.
  const notched: P2[] = [[0, 0], [3, 0], [3, 1], [1, 1.1], [3, 1.2], [3, 2.2], [0, 2.2]];
  fails(() => extrude(notched, { bevelEnabled: true, bevelSize: 0.15 }), /^extrude: offset by 0\.15 for the bevel, the edge from outer\[\d\] to outer\[\d\] meets the edge from outer\[\d\] to outer\[\d\]$/);
  // A hole that grows into the outer ring.
  fails(() => extrude(rect(4, 4), { holes: [[[1, 1], [3, 1], [3, 3.5], [1, 3.5]]], bevelEnabled: true, bevelOffset: -0.3 }), /^extrude: offset by -0\.3 for the bevel, the edge from (outer|holes\[0\])\[\d\] to \1\[\d\] meets the edge/);
  // Without the bevel the notch is fine.
  assert.ok(extrude(notched).indices.length > 0);
});

test('a detailed bevelled outline with holes builds at load time', () => {
  const holes = [polygon(24, 1.5, -3, 0), polygon(24, 1.5, 3, 0)];
  const started = performance.now();
  const g = extrude(polygon(1024, 8), { holes, steps: 8, bevelEnabled: true, bevelSegments: 3 });
  const elapsed = performance.now() - started;
  closed('detailed', g);
  assert.ok(elapsed < 3000, `${1072} points took ${elapsed.toFixed(0)} ms`);
});

test('a very acute corner uses a finite clamped bevel mitre', () => {
  const mesh = extrude([[0, 0], [10, 0], [0, 1e-7]], {
    bevelEnabled: true, bevelSize: 0.1, bevelThickness: 0.1, bevelSegments: 1,
  });
  assert.ok(mesh.positions.every(Number.isFinite));
  assert.ok(mesh.normals.every(Number.isFinite));
  assert.deepEqual(openEdges(mesh), []);
  assert.ok(volume(mesh) > 0);
});
