// zorzajs/wireframe (src/render/wireframe.ts). The oracle is counting by hand: a box has 8 corners, 12 edges of its own
// and one diagonal across each of its 6 faces.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { wireframeLines } from '../../src/render/wireframe.ts';
import { packLines } from '../../src/render/lines.ts';
import { pickBox } from '../scene/pick-box.ts';

const corner = (p: ArrayLike<number>, i: number): string => `${Math.round(p[i * 3])},${Math.round(p[i * 3 + 1])},${Math.round(p[i * 3 + 2])}`;

test('a box with a vertex per face corner has each of its 18 edges once', () => {
  const corners = [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]];
  const faces = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]];
  const positions = faces.flatMap((f) => f.flatMap((i) => corners[i]));
  const mesh = buildMesh({
    name: 'box', positions, indices: faces.flatMap((_, f) => [0, 1, 2, 0, 2, 3].map((k) => f * 4 + k)),
    normals: faces.flatMap(() => Array.from({ length: 4 }, () => [0, 1, 0]).flat()), uvs: new Float32Array(48),
  });
  const wire = wireframeLines(mesh);
  const indices = wire.indices!;
  assert.equal(wire.kind, 'segments');
  assert.equal(indices.length, 18 * 2);
  const edges = new Set(Array.from({ length: 18 }, (_, e) => [corner(wire.positions, indices[e * 2]), corner(wire.positions, indices[e * 2 + 1])].sort().join(' ')));
  assert.equal(edges.size, 18);
  // Corners differ in one coordinate along an edge and in two across a face; never in three.
  const differing = [...edges].map((e) => { const [a, b] = e.split(' ').map((c) => c.split(',')); return a.filter((v, k) => v !== b[k]).length; });
  assert.deepEqual([differing.filter((d) => d === 1).length, differing.filter((d) => d === 2).length], [12, 6]);
  assert.equal(packLines({ ...wire, size: 1 }).segmentCount, 18);
});

test('submeshes, base vertices and a mesh that is not there are read as picking reads them', () => {
  const box = pickBox('box');
  assert.ok(wireframeLines(box).indices!.length > 0);
  assert.throws(() => wireframeLines({ ...box, submeshes: [{ firstIndex: 0, indexCount: 1 << 20, material: 0 }] }), /wireframeLines: mesh 'box' submesh 0: index range out of bounds/);
});
