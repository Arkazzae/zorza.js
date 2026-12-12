import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh, buildMeshes, plane, tessellate, type MeshInput } from '../../src/asset/geometry.ts';

const quad: MeshInput = {
  name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3],
  attributes: [{ name: 'wet', size: 1, values: [0, 0, 1, 1] }],
  submeshes: [{ firstIndex: 0, indexCount: 3, material: 2 }, { firstIndex: 3, indexCount: 3, material: 4 }],
};
const hill = { width: 3, height: 3, data: Uint8Array.of(0, 0, 0, 0, 255, 0, 0, 0, 0), scale: 0.4, reference: 0, address: 'clamp' as const };

test('shared midpoints across materials, bilinear height, regenerated normals, custom fields and bounds', () => {
  const mesh = tessellate(quad, { displacement: hill });
  assert.equal(mesh.positions.length, 9 * 3);
  assert.equal(mesh.indices.length, 24);
  assert.deepEqual(mesh.submeshes, [{ firstIndex: 0, indexCount: 12, material: 2 }, { firstIndex: 12, indexCount: 12, material: 4 }]);
  assert.equal(mesh.positions[6 * 3 + 2], Math.fround(0.4));
  assert.equal(mesh.attributes![0].values[6], 0.5);
  assert.ok(mesh.normals![2] < 1);
  assert.equal(buildMesh(mesh).aabbMax[2], Math.fround(0.4));
  assert.equal(quad.positions.length, 12);
  assert.equal(quad.submeshes![1].firstIndex, 3);
});

function area(mesh: MeshInput): number {
  const p = mesh.positions;
  let total = 0;
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const a = 3 * mesh.indices[t], b = 3 * mesh.indices[t + 1], c = 3 * mesh.indices[t + 2];
    const twice = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a]);
    assert.ok(twice > 0);
    total += twice * 0.5;
  }
  return total;
}

test('one and two edge splits in every rotation preserve winding and area', () => {
  for (const [cut, count] of [[2.1, 2], [1.5, 3], [0.9, 4], [3, 1]]) {
    for (let i = 0; i < 3; i++) {
      const input = { name: 'triangle', positions: [0, 0, 0, 2, 0, 0, 0, 1, 0], indices: [i, (i + 1) % 3, (i + 2) % 3] };
      const mesh = tessellate(input, { maxEdgeLength: cut });
      assert.equal(mesh.indices.length / 3, count);
      assert.equal(area(mesh), 1);
    }
  }
  const sparse = tessellate(quad, { levels: 8, maxEdgeLength: 1.1 });
  assert.equal(sparse.positions.length / 3, 5);
  assert.equal(area(sparse), 1);
  assert.equal(Array.from(sparse.indices).filter(i => i === 4).length, 4);
});

test('split UVs keep independent streams and stitch the whole displaced border', () => {
  const source = {
    name: 'cliff', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0],
    uvs: [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1], indices: [0, 1, 2, 3, 4, 5],
  };
  const displacement = { ...hill, data: Float32Array.of(0, 1), width: 2, height: 1, scale: 1 };
  const stitched = tessellate(source, { levels: 3, displacement });
  let points = 0;
  for (let i = 0; i < stitched.positions.length; i += 3) {
    if (stitched.positions[i] !== stitched.positions[i + 1]) continue;
    assert.equal(stitched.positions[i + 2], 0.5);
    points++;
  }
  assert.equal(points, 18);
  const split = tessellate(source, { displacement: { ...displacement, stitch: false } });
  assert.equal(split.positions[2], 0); assert.equal(split.positions[11], 1);
  assert.equal(stitched.uvs![0], 0); assert.equal(stitched.uvs![6], 1);
});

test('texture centre addressing, byte colours and zero scale', () => {
  const colors = new Uint8Array(16); colors.fill(255, 4, 8);
  const input = { ...quad, colors };
  const a = tessellate(input, { displacement: { ...hill, scale: 0 } });
  const b = tessellate(input);
  assert.deepEqual(a, b);
  assert.equal(a.colors![16], 0.5);
  const wrapped = tessellate(quad, { levels: 0, displacement: { ...hill, data: Uint8Array.of(0, 255), width: 2, height: 1, address: 'repeat' } });
  assert.equal(wrapped.positions[2], Math.fround(0.2));
});

test('a local region only splits intersecting edge bounds and keeps the neighbouring triangles connected', () => {
  const mesh = tessellate(quad, { region: [0.2, 0.2, -1, 0.8, 0.8, 1] });
  assert.equal(mesh.positions.length / 3, 5);
  assert.equal(mesh.indices.length, 12);
  assert.equal(area(mesh), 1);
  assert.throws(() => tessellate(quad, { region: [1, 0, 0, 0, 1, 1] }), /region/);
});

test('wide output and splitting use the existing mesh builder', () => {
  const high = tessellate({ name: 'ridge', ...plane() }, { levels: 8 });
  assert.equal(high.indices.length / 3, 131072);
  assert.equal(buildMesh({ ...high, wideIndices: true }).indexFormat, 'uint32');
  const chunks = buildMeshes(high);
  assert.ok(chunks.length > 1 && chunks.every(c => c.indexFormat === 'uint16'));
});

test('budgets, unsupported inputs and bad heights fail before upload', () => {
  assert.throws(() => tessellate(quad, { levels: 9 }), /levels/);
  assert.throws(() => tessellate(quad, { maxTriangles: 7 }), /maxTriangles/);
  assert.throws(() => tessellate(quad, { maxEdgeLength: NaN }), /maxEdge/);
  assert.throws(() => tessellate({ ...quad, joints: [] }), /skinned/);
  assert.throws(() => tessellate({ ...quad, indices: [0, 1, 9] }), /indices/);
  assert.throws(() => tessellate({ ...quad, uvs: undefined }, { displacement: hill }), /primary UV/);
  assert.throws(() => tessellate(quad, { displacement: { ...hill, width: 1 } }), /height per texel/);
  assert.throws(() => tessellate(quad, { displacement: { ...hill, width: 1, height: 1, data: Float32Array.of(NaN) } }), /non-finite/);
});

test('repeated local splits on an alternating grid leave no unmatched interior edge or T-junction', () => {
  const positions: number[] = [], indices: number[] = [];
  for (let y = 0; y <= 3; y++) for (let x = 0; x <= 3; x++) {
    positions.push(x, y, 0);
    if (x === 3 || y === 3) continue;
    const a = 4 * y + x;
    if ((x + y) % 2) indices.push(a, a + 1, a + 5, a, a + 5, a + 4);
    else indices.push(a, a + 1, a + 4, a + 1, a + 5, a + 4);
  }
  const mesh = tessellate({ name: 'grid', positions, indices }, {
    levels: 4, maxEdgeLength: 0.18, region: [0.75, 0.5, -1, 1.3, 1.75, 1],
  });
  assert.equal(area(mesh), 9);
  assert.ok(mesh.indices.length > indices.length * 4);
  const p = mesh.positions, edges = new Map<number, number>();
  const vertices = p.length / 3;
  for (let t = 0; t < mesh.indices.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const i = mesh.indices[t + k], j = mesh.indices[t + (k + 1) % 3];
      const key = Math.min(i, j) * vertices + Math.max(i, j);
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  for (const [key, count] of edges) {
    const a = 3 * Math.floor(key / vertices), b = 3 * (key % vertices);
    const boundary = [0, 1].some(c => p[a + c] === p[b + c] && (p[a + c] === 0 || p[a + c] === 3));
    assert.equal(count, boundary ? 1 : 2);
  }
});

test('stitched UV seams share area-weighted normals only where source normals matched', () => {
  // The right chart has twice the projected area of the left. Only its outer tip moves.
  const source = {
    name: 'seam', positions: [0, 0, 0, 2, 0, 0, 0, 1, 0, -0, 0, 0, 0, 1, 0, -1, 0, 0],
    uvs: [0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 1], indices: [0, 1, 2, 3, 4, 5],
  };
  const displacement = { ...hill, data: Float32Array.of(0, 1), width: 2, height: 1, scale: 1 };
  const mesh = tessellate(source, { levels: 0, displacement });
  assert.deepEqual(Array.from(mesh.indices), source.indices);
  assert.deepEqual(Array.from(mesh.uvs!), source.uvs);
  for (const i of [0, 2, 3, 4]) {
    assert.equal(mesh.normals![3 * i], Math.fround(-1 / Math.sqrt(10)));
    assert.equal(mesh.normals![3 * i + 2], Math.fround(3 / Math.sqrt(10)));
  }
  const normals = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1, 0];
  const hard = tessellate({ ...source, normals }, { levels: 0, displacement });
  const loose = tessellate(source, { levels: 0, displacement: { ...displacement, stitch: false } });
  assert.deepEqual(hard.normals, loose.normals);
  assert.notEqual(hard.normals![0], hard.normals![9]);
});

test('range and draw records are independent even without splits, pinned bounds enclose the result', () => {
  const ranges = { aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [0, 0], uvMax: [1, 1] };
  const input = { ...quad, ranges, lightmapUvs: quad.uvs };
  const copy = tessellate(input, { levels: 0 });
  assert.deepEqual(copy.ranges, ranges);
  assert.notEqual(copy.ranges!.uvMax, ranges.uvMax);
  assert.notEqual(copy.ranges!.aabbMax, ranges.aabbMax);
  assert.notEqual(copy.submeshes![0], input.submeshes![0]);
  assert.throws(() => tessellate(input, { displacement: hill }), /outside the pinned range/);
  const valid = tessellate({ ...input, ranges: { ...ranges, aabbMax: [1, 1, 0.5] } }, { displacement: hill });
  assert.deepEqual(valid.lightmapUvs, valid.uvs);
  assert.equal(buildMesh(valid).aabbMax[2], 0.5);
});

test('rejects invalid array-like data, sparse metadata and malformed options with named diagnostics', () => {
  for (const run of [buildMesh, tessellate]) {
    assert.throws(() => run({ ...quad, indices: { length: -3 } }), /indices/);
    assert.throws(() => run({ ...quad, positions: { length: -3 } }), /positions/);
    assert.throws(() => run({ ...quad, submeshes: Array(1) }), /submeshes\[0\]/);
    assert.throws(() => run({ ...quad, attributes: Array(1) }), /attributes\[0\]/);
    assert.throws(() => run({ ...quad, colors: null as never }), /colors/);
    assert.throws(() => run({ ...quad, uvs: Array(8).fill('0') }), /uvs\[0\]/);
    assert.throws(() => run({ ...quad, mutable: 1 as never }), /mutable/);
    assert.throws(() => run({ ...quad, tangents: new Float32Array(16) }), /tangents/);
  }
  assert.throws(() => tessellate(quad, null as never), /options/);
  assert.throws(() => tessellate(quad, { region: Array(6) as never }), /region/);
  assert.throws(() => tessellate(quad, { region: null as never }), /region/);
  assert.throws(() => tessellate(quad, { displacement: null as never }), /displacement/);
  const data = new Float32Array(9);
  data[4] = NaN;
  assert.throws(() => tessellate(quad, { levels: 0, displacement: { ...hill, data } }), /non-finite height at texel 4/);
  assert.throws(() => tessellate(quad, { maxTriangles: 2, displacement: { ...hill, data } }), /non-finite height/);
});

test('a midpoint must be distinguishable from either endpoint in float32', () => {
  const step = 2 ** -23;
  const triangle = { name: 'tiny', positions: [1, 0, 0, 1 + step, 0, 0, 1, step, 0], indices: [0, 1, 2] };
  assert.throws(() => tessellate(triangle), /float32 precision/);
  const local = tessellate({ ...triangle, positions: [0, 0, 0, step, 0, 0, 0, step, 0] });
  assert.equal(area(local), step * step / 2);
});
