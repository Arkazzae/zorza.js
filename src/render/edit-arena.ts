// The arena state a WebGPU scene edit prepares (edit-webgpu.ts, edit-statics.ts): its pools of pages, page arrays and
// arena as the edit leaves them, and how a mesh's bytes are written into the pools and its rows moved there.

import { fail } from '../core/assert.ts';
import { createBuffer, type GpuMemory } from '../gpu/resources.ts';
import { allocateRange, type ArenaPool, type ArenaRange } from './arena-pages.ts';
import type { MeshDesc } from './content-types.ts';
import { INDEX_U32, type MeshArena } from './meshes.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { strideOf } from './vertex-layout.ts';

export interface PreparedMeshes {
  readonly first: number;
  readonly descs: readonly MeshDesc[];
  /** The arena tables of the added meshes alone (buildMeshArena), their rows moved to where their ranges are. */
  readonly tables: MeshArena<never> | null;
  readonly ranges: readonly { readonly vertex: ArenaRange; readonly index: ArenaRange }[];
  /** The pools with this edit's ranges taken and released ones given back; the scene's until the edit publishes. */
  readonly vertexPools: ArenaPool[];
  readonly indexPools: ArenaPool[];
  /** Pages this edit opened, by slot. */
  readonly opened: { readonly vertex: boolean; readonly slot: number; readonly buffer: GPUBuffer }[];
  /** Pages the released meshes left empty, by slot. */
  readonly emptied: { readonly vertex: boolean; readonly slot: number }[];
  /**
   * The arena as this edit leaves it: the scene's tables with the added meshes' joined on, and the page arrays with this
   * edit's pages opened and emptied ones gone. What the rest of the prepare reads (a static of an added mesh), and what
   * publish installs in the scene's arena and DrawResources.
   */
  arena: MeshArena<GPUBuffer>;
  vertexPages: (GPUBuffer | null)[];
  indexPages: (GPUBuffer | null)[];
}

/**
 * Writes a mesh's vertices and indices into a vertex range and an index range of `state`'s pools, opening a page in
 * `mem` when none fits (listed in `state.opened`). The ranges are ones no frame draws from. Returns them.
 */
export function placeMeshBytes(
  r: Renderer, scene: RenderScene, state: Pick<PreparedMeshes, 'vertexPools' | 'indexPools' | 'opened' | 'vertexPages' | 'indexPages'>,
  mem: GpuMemory, m: MeshDesc, layout: number, format: number,
): { vertex: ArenaRange; index: ArenaRange } {
  const open = (vertex: boolean, layoutOrFormat: number) => (page: number, size: number): void => {
    const buffer = createBuffer(r.device, mem, `${vertex ? 'vertices' : 'indices'}.page${page}.${layoutOrFormat}`, size,
      (vertex ? GPUBufferUsage.VERTEX : GPUBufferUsage.INDEX) | GPUBufferUsage.COPY_DST);
    state.opened.push({ vertex, slot: page * 2 + layoutOrFormat, buffer });
    (vertex ? state.vertexPages : state.indexPages)[page * 2 + layoutOrFormat] = buffer;
  };
  const vertex = allocateRange(state.vertexPools[layout], m.vertices.byteLength, open(true, layout));
  const index = allocateRange(state.indexPools[format], m.indices.byteLength, open(false, format));
  const pageBuffer = (isVertex: boolean, slot: number): GPUBuffer => {
    const page0 = isVertex ? scene.arena.vertexBuffers[slot] : scene.arena.indexBuffers[slot];
    return (slot < 2 ? page0 : (isVertex ? state.vertexPages : state.indexPages)[slot]) ?? fail(`scene edit: page slot ${slot} has no buffer`);
  };
  r.device.queue.writeBuffer(pageBuffer(true, vertex.page * 2 + layout), vertex.offset, m.vertices as Uint8Array<ArrayBuffer>);
  // Index writes are whole words: a uint16 mesh with an odd count is padded.
  const indices = m.indices.byteLength % 4 === 0 ? m.indices : Uint8Array.from({ length: index.size }, (_, i) => m.indices[i] ?? 0);
  r.device.queue.writeBuffer(pageBuffer(false, index.page * 2 + format), index.offset, indices as Uint8Array<ArrayBuffer>);
  return { vertex, index };
}

/** Moves the rows of mesh `k` of `tables` (an arena of its own) to `at`, where placeMeshBytes put its bytes. */
export function moveMeshRows(tables: MeshArena<never>, k: number, m: MeshDesc, at: { vertex: ArenaRange; index: ArenaRange }): void {
  const g = tables.geometry, layout = tables.meshLayout[k], format = g.indexFormat[tables.firstGeometry[k]];
  const stride = strideOf(m.layout), isz = format === INDEX_U32 ? 4 : 2;
  const firstRow = tables.firstGeometry[k], baseFrom = tables.firstVertex[k], indexFrom = g.firstIndex[firstRow] - m.submeshes[0].firstIndex;
  for (let row = firstRow; row < firstRow + tables.submeshCount[k]; row++) {
    g.baseVertex[row] += at.vertex.offset / stride - baseFrom;
    g.firstIndex[row] += at.index.offset / isz - indexFrom;
    g.vertexSlot[row] = at.vertex.page * 2 + layout;
    g.indexSlot[row] = at.index.page * 2 + format;
  }
  tables.firstVertex[k] = at.vertex.offset / stride;
}

