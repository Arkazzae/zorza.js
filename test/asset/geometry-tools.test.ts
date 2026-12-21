import { test } from 'node:test';
import assert from 'node:assert/strict';
import { box, buildMesh, cylinder, decal, edges, plane, roundedBox, sphere, type Geometry } from '../../src/asset/geometry.ts';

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

function area(g: Geometry): number {
  let sum = 0;
  for (const [a, b, c] of triangles(g)) {
    sum += Math.hypot(...cross(sub(vertex(g.positions, b), vertex(g.positions, a)), sub(vertex(g.positions, c), vertex(g.positions, a)))) / 2;
  }
  return sum;
}

test('decal: on a flat wall it is the box\'s rectangle, upright, lifted by the offset', () => {
  const wall = plane(4, 4, 7, 5);
  const g = decal(wall, { position: [0.3, -0.2, 0], size: [1, 0.5, 1] })!;
  near(area(g), 0.5, 1e-6, 'area');
  for (let i = 0; i < g.positions.length / 3; i++) {
    const [x, y, z] = vertex(g.positions, i);
    near(z, 0.002, 1e-7, 'offset');
    near(g.uvs[2 * i], (x - 0.3) / 1 + 0.5, 1e-6, 'u');
    near(g.uvs[2 * i + 1], 0.5 - (y + 0.2) / 0.5, 1e-6, 'v down');
    assert.deepEqual(vertex(g.normals, i), [0, 0, 1]);
  }
  for (const [a, b, c] of triangles(g)) assert.ok(cross(sub(vertex(g.positions, b), vertex(g.positions, a)), sub(vertex(g.positions, c), vertex(g.positions, a)))[2] > 0);
  buildMesh({ name: 'mark', ...g });
  // Rolled a quarter turn about the projection axis, u runs up the wall.
  const rolled = decal(wall, { position: [0, 0, 0], size: 1, rotation: [0, 0, Math.PI / 2], offset: 0 })!;
  for (let i = 0; i < rolled.positions.length / 3; i++) near(rolled.uvs[2 * i], rolled.positions[3 * i + 1] + 0.5, 1e-6, 'u up');
});

test('decal: a corner takes both walls', () => {
  // Wall A in z = 0 facing +z for x in [0, 4]; wall B in x = 0 facing +x for z in [0, 4].
  const walls = {
    positions: [0, -2, 0, 4, -2, 0, 4, 2, 0, 0, 2, 0, 0, -2, 4, 0, -2, 0, 0, 2, 0, 0, 2, 4],
    indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
  };
  const g = decal(walls, { position: [0, 0, 0], size: [1, 1, 2], rotation: [0, Math.PI / 4, 0], offset: 0 })!;
  // Seen at 45°, half the box's width, 0.5, covers 0.5 √2 of each wall.
  near(area(g), 2 * 0.5 * Math.SQRT2, 1e-6, 'area');
  for (let i = 0; i < g.positions.length / 3; i++) {
    const [x, , z] = vertex(g.positions, i), [nx, , nz] = vertex(g.normals, i);
    near(g.uvs[2 * i], (x - z) / Math.SQRT2 + 0.5, 1e-6, 'u runs across the corner');
    assert.ok(nz === 1 ? Math.abs(z) < 1e-6 : nx === 1 && Math.abs(x) < 1e-6, 'each wall keeps its normal');
  }
});

test('decal: on a curved surface the area and uv follow the arc', () => {
  const g = decal(cylinder(2, 2, 4, 512), { position: [0, 0, 2], size: [1, 1, 1], offset: 0 })!;
  near(area(g), 2 * 2 * Math.asin(0.25) * 1, 1e-4, 'arc length times height');
  for (let i = 0; i < g.positions.length / 3; i++) {
    const [x, y, z] = vertex(g.positions, i), [nx, , nz] = vertex(g.normals, i);
    near(Math.hypot(x, z), 2, 1e-4, 'on the surface');
    near(nx, x / 2, 0.02, 'normal x'); near(nz, z / 2, 0.02, 'normal z');
    near(g.uvs[2 * i], x + 0.5, 1e-6, 'u'); near(g.uvs[2 * i + 1], 0.5 - y, 1e-6, 'v');
  }
  near(Math.min(...g.uvs), 0, 1e-6, 'covers'); near(Math.max(...g.uvs), 1, 1e-6, 'covers');
});

test('decal: nothing inside the box is reported as null, and bad input is refused', () => {
  const wall = plane(1, 1);
  assert.equal(decal(wall, { position: [5, 0, 0], size: 1 }), null);
  assert.equal(decal(wall, { position: [0, 0, 3], size: 1 }), null, 'behind the depth');
  assert.equal(decal(wall, { position: [0, 0, 0], size: 1, rotation: [0, Math.PI, 0] }), null, 'facing away');
  assert.equal(decal(wall, { position: [1, 0, 0], size: 1 }), null, 'only touching');
  assert.throws(() => decal(wall, { position: [0, 0, 0], size: 0 }), /decal: size/);
  assert.throws(() => decal(wall, { position: [0, NaN, 0], size: 1 }), /decal: position/);
  assert.throws(() => decal(wall, { position: [0, 0, 0], size: 1, offset: -1 }), /decal: offset/);
  assert.throws(() => decal(wall, { position: [0, 0, 0], size: 1, rotation: [0, 0, 0], quaternion: [0, 0, 0, 1] }), /not both/);
  assert.throws(() => decal({ ...sphere(), joints: [] } as never, { position: [0, 0, 1], size: 1 }), /static/);
});
