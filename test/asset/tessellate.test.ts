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
