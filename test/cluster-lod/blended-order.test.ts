import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { ClusterDraws } from '../../src/render/cluster-draws.ts';
import { createDrawList, DRAW_FIELDS, D_FIRST_INSTANCE, D_INSTANCE_COUNT, pushDraw } from '../../src/render/draw-list.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import type { GeometryTable } from '../../src/render/meshes.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

test('disjoint roots keep every range of the far blended instance ahead of the near one', () => {
  const mesh = buildMesh({ name: 'two', positions: Float32Array.of(0,0,0, 1,0,0, 0,1,0, 1,1,0),
    indices: Uint32Array.of(0,1,2, 1,3,2), material: 0 });
  // An unreduced leaf is also a root. The other leaf has a separate replacement.
  const indices = Uint16Array.of(0,1,2, 1,3,2, 0,1,2, 1,3,2, 1,3,2);
  const clusterLod = { groups: Float64Array.of(0,0,0,2,0.01), radius: 2, pixelError: 1,
    clusters: Int32Array.of(-1,-1,6,3, -1,0,9,3, 0,-1,12,3) };
  const cuts = new ClusterDraws([{ ...mesh, indexFormat: 'uint16', indices: new Uint8Array(indices.buffer), clusterLod }]);
  const set = { drawOrder: Uint32Array.of(0,1), itemInstance: Uint32Array.of(0,1), list: createDrawList(2),
    transforms: Float32Array.of(0,0,-1,1,0,0,0,1, 0,0,0,1,0,0,0,1), glassStart: 0, opaqueEnd: 0 } as DynamicSet;
  const g = { mesh: Uint32Array.of(0), firstIndex: Uint32Array.of(10), indexCount: Uint32Array.of(6) } as GeometryTable;
  const cam = createCamera();
  lookAt(cam, 0, 0, 1000, 0, 0, 0);
  updateCamera(cam, 800, 600);
  pushDraw(set.list, 0, 0, 0, 0, 2);
  cuts.prepare(set, g, cam, 800, 600);
  const drawn = [];
  for (let i = 0; i < set.list.count; i++) {
    const o = i * DRAW_FIELDS, first = set.list.data[o + D_FIRST_INSTANCE];
    for (let j = 0; j < set.list.data[o + D_INSTANCE_COUNT]; j++) drawn.push([first + j, set.list.ranges![2 * i]]);
  }
  assert.deepEqual(drawn, [[0,16], [0,22], [1,16], [1,22]]);
});
