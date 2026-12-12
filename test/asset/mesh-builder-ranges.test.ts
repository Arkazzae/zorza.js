// buildMesh with pinned quantisation ranges (MeshInput.ranges) and declared mutable vertices: a mesh built again with
// its own ranges keeps every number of its box and range, and its bytes change only where its vertices did.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh, buildMeshes, type MeshInput } from '../../src/asset/mesh-builder.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

/** An n × n grid of heights (a terrain patch), smooth normals and tangents generated, uv0 over [0, 1]. */
function terrain(n: number, height: (x: number, z: number) => number, extra: Partial<MeshInput> = {}): MeshInput {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      positions.push(x, height(x, z), z);
      uvs.push(x / (n - 1), z / (n - 1));
    }
  }
  for (let z = 0; z + 1 < n; z++) {
    for (let x = 0; x + 1 < n; x++) {
      const a = z * n + x, b = a + 1, c = a + n, d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  return { name: 'terrain', positions, uvs, indices, ...extra };
}

/** The vertices whose bytes differ between two meshes of the same layout and count. */
function changedVertices(a: MeshDesc, b: MeshDesc): number[] {
  assert.equal(a.vertexCount, b.vertexCount);
  const stride = a.vertices.byteLength / a.vertexCount, out: number[] = [];
  for (let v = 0; v < a.vertexCount; v++) {
    for (let k = 0; k < stride; k++) {
      if (a.vertices[v * stride + k] !== b.vertices[v * stride + k]) { out.push(v); break; }
    }
  }
  return out;
}

const box = { aabbMin: [0, -2.5, 0], aabbMax: [7, 2.5, 7], uvMin: [0, 0], uvMax: [1, 1] };

test('pinned ranges are the mesh\'s box and uv0 range, number for number', () => {
  const ranges = { aabbMin: [-0.1, -2.5, -0.3], aabbMax: [7.3, 2.7, 7.1], uvMin: [-0.2, 0], uvMax: [1, 1.3] };
  const m = buildMesh(terrain(8, () => 0, { ranges }));
  assert.deepEqual([m.aabbMin, m.aabbMax, m.uvMin, m.uvMax], [ranges.aabbMin, ranges.aabbMax, ranges.uvMin, ranges.uvMax]);
  assert.equal((m as MeshDesc & { mutable?: boolean }).mutable, undefined);
  const own = buildMesh(terrain(8, () => 0));
  assert.deepEqual([own.aabbMin, own.aabbMax], [[0, 0, 0], [7, 0, 7]], 'without ranges: the input\'s own box');
});

test('a value outside a pinned range fails, naming the vertex', () => {
  assert.throws(() => buildMesh(terrain(8, (x, z) => x === 3 && z === 2 ? 3 : 0, { ranges: box })),
    /mesh 'terrain': positions\[58\] \(vertex 19\) is 3, outside the pinned range -2.5 to 2.5 \(ranges\)/);
  assert.throws(() => buildMesh(terrain(8, () => 0, { ranges: { ...box, aabbMin: [0, 1, 0], aabbMax: [7, -1, 7] } })), /ranges positions is not a range on axis 1/);
  assert.throws(() => buildMesh(terrain(8, () => 0, { ranges: { aabbMin: [0, 0], aabbMax: [1, 1, 1] } })), /ranges.aabbMin needs 3 numbers/);
  assert.throws(() => buildMesh(terrain(8, () => 0, { ranges: { aabbMin: [0, 0, 0], aabbMax: [7, 1, 7], uvMin: [0, 0] } })), /uvMin and ranges.uvMax come together/);
  assert.throws(() => buildMesh(terrain(8, () => 0, { mutable: 'yes' as unknown as boolean })), /mutable is yes, not a boolean/);
});

test('built again from its own ranges, a mesh changes only at the moved vertex and its neighbours', () => {
  const flat = buildMesh(terrain(8, () => 0, { ranges: box, mutable: true }));
  assert.equal((flat as MeshDesc & { mutable?: boolean }).mutable, true);
  const again = buildMesh(terrain(8, () => 0, { ranges: flat, mutable: true }));
  assert.deepEqual(again.vertices, flat.vertices, 'the same values give the same bytes');
  assert.deepEqual([again.aabbMin, again.aabbMax, again.uvMin, again.uvMax], [flat.aabbMin, flat.aabbMax, flat.uvMin, flat.uvMax]);
  // Raise vertex (3, 2): its position, and the generated normals and tangents of the triangles around it, change.
  const bump = buildMesh(terrain(8, (x, z) => x === 3 && z === 2 ? 1 : 0, { ranges: flat, mutable: true }));
  const changed = changedVertices(flat, bump);
  const ring = [[3, 2], [2, 2], [4, 2], [3, 1], [3, 3], [4, 1], [2, 3]].map(([x, z]) => z * 8 + x);
  assert.ok(changed.includes(2 * 8 + 3), 'the moved vertex');
  for (const v of changed) assert.ok(ring.includes(v), `vertex ${v} is not next to the moved one`);
  assert.deepEqual(changedVertices(flat, buildMesh(terrain(8, () => 0, { ranges: bump, mutable: true }))), [], 'and back again');
});

test('buildMeshes parts share the pinned box', () => {
  const parts = buildMeshes(terrain(8, () => 0, { ranges: box, mutable: true }));
  assert.equal(parts.length, 1);
  assert.deepEqual(parts[0].aabbMax, box.aabbMax);
  assert.equal((parts[0] as MeshDesc & { mutable?: boolean }).mutable, true);
});
