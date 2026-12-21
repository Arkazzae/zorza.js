import { test } from 'node:test';
import assert from 'node:assert/strict';
import { box, buildMesh, cylinder, edges, plane, roundedBox, type Geometry } from '../../src/asset/geometry.ts';

const near = (a: number, b: number, eps: number, what: string): void => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} vs ${b}`);
type V = number[];
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V, b: V): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const vertex = (a: ArrayLike<number>, i: number): V => [a[3 * i], a[3 * i + 1], a[3 * i + 2]];
const triangles = (g: Geometry): number[][] => Array.from({ length: g.indices.length / 3 }, (_, t) => [...g.indices.slice(3 * t, 3 * t + 3)]);

/** Each edge, by the positions of its ends, with how often it is walked each way. */
function edgeUses(g: Geometry): Map<string, [number, number]> {
  const key = (i: number): string => vertex(g.positions, i).map(v => (v + 0).toFixed(5).replace('-0.00000', '0.00000')).join();
  const uses = new Map<string, [number, number]>();
  for (const [a, b, c] of triangles(g)) {
    for (const [i, j] of [[a, b], [b, c], [c, a]]) {
      const p = key(i), q = key(j), forward = p < q, id = forward ? `${p}|${q}` : `${q}|${p}`;
      const u = uses.get(id) ?? [0, 0];
      u[forward ? 0 : 1]++;
      uses.set(id, u);
    }
  }
  return uses;
}

test('roundedBox: closed, outward, smooth, with extents equal to the size', () => {
  for (const [size, radius, segments] of [
    [[2, 1, 3], 0.2, 3], [[1, 1, 1], 0.5, 2], [[4, 0.5, 2], 0.25, 1], [[1, 2, 1], 9, 4],
  ] as const) {
    const g = roundedBox({ size, radius, segments });
    const what = `${size} r ${radius}`;
    for (const [id, [forward, back]] of edgeUses(g)) assert.ok(forward === 1 && back === 1, `${what}: edge ${id} used ${forward}+${back}`);
    for (let axis = 0; axis < 3; axis++) {
      const values = Array.from({ length: g.positions.length / 3 }, (_, i) => g.positions[3 * i + axis]);
      near(Math.max(...values), size[axis] / 2, 1e-6, `${what} max`);
      near(Math.min(...values), -size[axis] / 2, 1e-6, `${what} min`);
    }
    const r = Math.min(radius, Math.min(...size) / 2);
    for (let i = 0; i < g.positions.length / 3; i++) {
      // A rounded box is the points at distance r from the inner box, and its normal points away from that box.
      const p = vertex(g.positions, i), n = vertex(g.normals, i);
      const inner = p.map((v, k) => Math.max(-(size[k] / 2 - r), Math.min(size[k] / 2 - r, v)));
      const away = sub(p, inner);
      near(Math.hypot(...away), r, 1e-6, `${what} distance`);
      near(dot(away, n), r, 1e-6, `${what} normal`);
      near(Math.hypot(...n), 1, 1e-6, `${what} unit`);
    }
    for (const [a, b, c] of triangles(g)) {
      const face = cross(sub(vertex(g.positions, b), vertex(g.positions, a)), sub(vertex(g.positions, c), vertex(g.positions, a)));
      assert.ok(Math.hypot(...face) > 1e-9, `${what}: a triangle with no area`);
      assert.ok(dot(face, vertex(g.normals, a)) > 0, `${what}: winding`);
    }
    assert.equal(g.groups.length, 6);
    assert.ok(g.uvs.every(v => v >= -1e-6 && v <= 1 + 1e-6));
    buildMesh({ name: 'rounded', ...g });
  }
});

test('roundedBox: radius 0 is a box, uv runs by distance, and bad input is refused', () => {
  assert.deepEqual(roundedBox({ size: [1, 2, 3], radius: 0 }), box(1, 2, 3));
  assert.deepEqual(roundedBox(), roundedBox({ size: 1, radius: 0.1, segments: 2 }));
  // Face +z of a 1 × 1 × 1 box with radius 0.25: the flat part starts after an eighth of a circle of the surface.
  const g = roundedBox({ size: 1, radius: 0.25, segments: 1 }), group = g.groups[4];
  const flat = 0.25 * Math.PI / 4, length = flat * 2 + 0.5;
  const us = [...new Set([...g.indices.slice(group.start, group.start + group.count)].map(i => g.uvs[2 * i].toFixed(5)))].sort();
  assert.deepEqual(us, [0, flat / length, (flat + 0.5) / length, 1].map(u => u.toFixed(5)));
  for (const bad of [{ size: 0 }, { size: [1, -1, 1] }, { radius: -0.1 }, { radius: NaN }, { segments: 0 }, { segments: 1000 }]) {
    assert.throws(() => roundedBox(bad), /roundedBox/, JSON.stringify(bad));
  }
});

/** The segments, each as its two ends in a fixed order. */
const segments = (s: Float32Array): string[] => Array.from({ length: s.length / 6 }, (_, i) =>
  [s.slice(6 * i, 6 * i + 3), s.slice(6 * i + 3, 6 * i + 6)].map(p => [...p].map(v => (v + 0).toFixed(3).replace('-0.000', '0.000')).join()).sort().join(' '));

test('edges: a cube has its 12, a cylinder its two rings, a sheet its border', () => {
  const cube = segments(edges(box(2, 2, 2), Math.PI / 6));
  assert.equal(new Set(cube).size, 12);
  assert.equal(cube.length, 12);
  for (const s of cube) {
    const [a, b] = s.split(' ').map(p => p.split(',').map(Number));
    near(Math.hypot(...sub(a, b)), 2, 1e-3, 'a cube edge, not a face diagonal');
  }
  // Side faces of 32 meet at 11.25°, under 30°; the caps meet the side at 90°.
  const rings = edges(cylinder(1, 1, 3, 32), Math.PI / 6);
  assert.equal(rings.length / 6, 64);
  for (let i = 0; i < rings.length; i += 3) {
    near(Math.abs(rings[i + 1]), 1.5, 1e-6, 'on a cap');
    near(Math.hypot(rings[i], rings[i + 2]), 1, 1e-6, 'on the rim');
  }
  // At the default 1° the side's 32 upright edges join them.
  assert.equal(edges(cylinder(1, 1, 3, 32)).length / 6, 96);
  // A 3 × 2 grid has 10 border segments and no inner ones, since its faces are flat.
  assert.equal(edges(plane(3, 2, 3, 2)).length / 6, 10);
  assert.equal(edges(plane(3, 2, 3, 2), 0).length / 6, 10);
  // Without indices, and with a triangle of no area.
  assert.equal(edges({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 2, 0, 0, 2, 0, 0, 2, 0, 0] }).length / 6, 3);
  assert.throws(() => edges(box(), -1), /edges: angle/);
  assert.throws(() => edges({ positions: [0, 0] }), /edges: mesh.positions/);
  assert.throws(() => edges({ positions: [0, 0, 0], indices: [0, 1, 2] }), /not a vertex/);
});
