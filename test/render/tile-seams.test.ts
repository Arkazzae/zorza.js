// Two terrain tiles that share a border decode it to the same numbers when both are built with one set of ranges and
// neither is merged (docs/guides/custom-meshes.md, "Tiles that meet"). A rounding difference of a fraction of a
// millimetre shows as cracks: MSAA samples pass between the two edges.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { mergeStatics } from '../../src/render/static-merge.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import type { ResolvedStatic } from '../../src/render/content-defaults.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

const CELLS = 16, SIZE = 16;
// The two tiles differ in their height range: the second climbs away from the border.
const height = (x: number, z: number): number => Math.sin(x * 0.37) * 3 + Math.cos(z * 0.23) * 2 + Math.max(0, x - SIZE) * 1.7;
const RANGES = { aabbMin: [0, -8, 0], aabbMax: [SIZE, 40, SIZE] };

function tile(column: number, ranges?: typeof RANGES): MeshDesc {
  const positions: number[] = [], indices: number[] = [];
  for (let j = 0; j <= CELLS; j++) for (let i = 0; i <= CELLS; i++) positions.push(i, height(column * SIZE + i, j), j);
  for (let j = 0; j < CELLS; j++) {
    for (let i = 0; i < CELLS; i++) {
      const a = j * (CELLS + 1) + i;
      indices.push(a, a + CELLS + 1, a + 1, a + 1, a + CELLS + 1, a + CELLS + 2);
    }
  }
  return buildMesh({ name: `tile${column}`, positions, indices, ...(ranges ? { ranges } : {}) });
}

/** The world positions, as the vertex shader adds them in f32, of the mesh's vertices at world x = SIZE, by z. */
function border(m: MeshDesc, offset: number): number[][] {
  const p = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax).positions;
  const out: number[][] = [];
  for (let v = 0; v < m.vertexCount; v++) {
    if (Math.abs(p[v * 3] + offset - SIZE) < 0.01) out[Math.round(p[v * 3 + 2])] = [Math.fround(p[v * 3] + offset), p[v * 3 + 1], p[v * 3 + 2]];
  }
  assert.equal(out.length, CELLS + 1);
  return out;
}

function placed(meshes: MeshDesc[], merge: boolean): { meshes: readonly MeshDesc[]; offsets: number[] } {
  const statics = meshes.map((_, i): ResolvedStatic => ({ mesh: i, position: [i * SIZE, 0, 0], rotation: [0, 0, 0, 1], scale: 1, merge }));
  const result = mergeStatics({ meshes, statics, mergeableMaterial: () => true, chunkOf: (i) => i });
  // A merged mesh is in world space.
  return merge ? { meshes: result.meshes, offsets: [0, 0] } : { meshes, offsets: [0, SIZE] };
}

test('tiles with one set of ranges, placed with merge: false, decode their shared border to equal numbers', () => {
  const { meshes, offsets } = placed([tile(0, RANGES), tile(1, RANGES)], false);
  assert.deepEqual(border(meshes[0], offsets[0]), border(meshes[1], offsets[1]));
});

test('a shared range alone is not enough: each tile\'s own range, or merging, rounds the border apart', () => {
  const own = placed([tile(0), tile(1)], false);
  assert.notDeepEqual(border(own.meshes[0], own.offsets[0]), border(own.meshes[1], own.offsets[1]));
  const merged = placed([tile(0, RANGES), tile(1, RANGES)], true);
  assert.equal(merged.meshes.length, 2);
  assert.notDeepEqual(border(merged.meshes[0], merged.offsets[0]), border(merged.meshes[1], merged.offsets[1]));
});
