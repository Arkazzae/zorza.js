// The Cluster LOD path as the engine runs it: render/cluster-draws.ts itself, fed the experiment's instances in the
// shape the renderer keeps them, so that the comparison is with the engine's own selection and not with a copy.

import type { ClusterMesh } from '../../src/cluster-lod/index.ts';
import { ClusterDraws } from '../../src/render/cluster-draws.ts';
import { createDrawList, DRAW_FIELDS, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, pushDraw } from '../../src/render/draw-list.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import type { GeometryTable } from '../../src/render/meshes.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';
import type { MeshletInstance, MeshletMesh } from './meshlets.ts';

export interface CpuDraw {
  readonly instance: number;
  /** A range of the shared index buffer. */
  readonly first: number;
  readonly count: number;
}

export interface CpuCut {
  /** Selects for the instances in `visible` (indices into the instance list, grouped by mesh); returns the draws. */
  select(camera: Camera, width: number, height: number, visible: readonly number[]): CpuDraw[];
}

/** @param indexBase Where each mesh's index pool begins in the shared buffer. */
export function createCpuCut(sources: readonly ClusterMesh[], meshes: readonly MeshletMesh[], instances: readonly MeshletInstance[], indexBase: readonly number[], pixelError: number): CpuCut {
  const draws = new ClusterDraws(sources.map((m) => ({ ...m, clusterLod: { ...m.clusterLod!, pixelError } })));
  const transforms = new Float32Array(instances.length * 8), cullRadius = new Float32Array(instances.length);
  instances.forEach((i, h) => {
    transforms.set([...i.position, i.scale, ...i.quaternion], h * 8);
    cullRadius[h] = meshes[i.mesh].bounds[3];
  });
  const geometry = {
    mesh: meshes.map((_, i) => i),
    firstIndex: meshes.map((_, i) => indexBase[i]),
    indexCount: sources.map((m) => m.submeshes[0].indexCount),
    baseVertex: meshes.map(() => 0),
    count: meshes.length,
  } as unknown as GeometryTable;
  const set = {
    transforms, cullRadius, st: null, itemInstance: Int32Array.from(instances, (_, i) => i),
    drawOrder: new Int32Array(instances.length), list: createDrawList(meshes.length), glassStart: 0, opaqueEnd: 0, triangles: 0,
  } as unknown as DynamicSet;
  let spare = createDrawList(meshes.length);
  const out: CpuDraw[] = [];
  return {
    select(camera, width, height, visible) {
      // The renderer hands the cut one instanced draw per mesh; the cut swaps the list for its own.
      const list = spare;
      list.count = 0;
      for (let k = 0; k < visible.length;) {
        const mesh = instances[visible[k]].mesh, first = k;
        while (k < visible.length && instances[visible[k]].mesh === mesh) set.drawOrder[k] = visible[k++];
        pushDraw(list, 0, 0, mesh, first, k - first);
      }
      set.list = list;
      set.glassStart = set.opaqueEnd = list.count;
      draws.prepare(set, geometry, camera, width, height);
      spare = list;
      const { data, ranges, count } = set.list;
      out.length = 0;
      for (let i = 0; i < count; i++) {
        const o = i * DRAW_FIELDS, geo = data[o + D_GEOMETRY];
        if (ranges === undefined) throw new Error(`cpu cut: draw ${i} of mesh ${geo} has no range`);
        for (let j = 0; j < data[o + D_INSTANCE_COUNT]; j++) {
          out.push({ instance: set.drawOrder[data[o + D_FIRST_INSTANCE] + j], first: ranges[i * 2], count: ranges[i * 2 + 1] });
        }
      }
      return out;
    },
  };
}
