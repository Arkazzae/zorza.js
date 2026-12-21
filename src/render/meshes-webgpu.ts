// The WebGPU side of meshes.ts: the arena's vertex and index buffers on the device. Only the WebGPU renderer imports
// it, so a WebGL 2 start, which shares meshes.ts's layout tables and checks, does not download it
// (tools/check-architecture.ts).

import type { GpuMemory } from '../gpu/resources.ts';
import { createBufferWithData } from '../gpu/resources-webgpu.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import { buildMeshArena, type MeshArena } from './meshes.ts';

/**
 * Uploads an arena on WebGPU. `skip[i] = 1` keeps mesh i out of the GPU buffers (its geometry rows still exist
 * for bookkeeping). `twins[i] = 1` gives mesh i stretch and mirror twin rows (MeshArena.twinGeometry).
 * `editable` (SceneOptions.editable) gives its buffers COPY_DST, so that scene edits write meshes
 * into their free ranges (RFC 22): they are page 0 of the arena's pages (arena-pages.ts).
 */
export function createMeshArena(
  device: GPUDevice, mem: GpuMemory, meshes: readonly MeshDesc[], materialCount: number, skip?: Uint8Array, twins?: ArrayLike<number>,
  editable = false,
): MeshArena<GPUBuffer> {
  const data = buildMeshArena(meshes, materialCount, skip, twins);
  // A group-paged mesh writes its pool slots in place (cluster-draws.ts).
  const copy = editable || meshes.some(m => m.clusterStream) ? GPUBufferUsage.COPY_DST : 0;
  const vertexBuffers = data.vertices.map((d, k) => d.byteLength ? createBufferWithData(device, mem, k ? 'vertices.skinned' : 'vertices.static', d, GPUBufferUsage.VERTEX | copy) : null);
  if (data.secondary !== null) {
    for (const [layout, bytes] of data.secondary.entries()) {
      vertexBuffers[2 + layout] = bytes ? createBufferWithData(device, mem, `vertices.secondaryUv.${layout}`, bytes, GPUBufferUsage.VERTEX | copy) : null;
    }
  }
  const indexBuffers = data.indices.map((d, k) => d.byteLength ? createBufferWithData(device, mem, k ? 'indices.u32' : 'indices.u16', d, GPUBufferUsage.INDEX | copy) : null);
  return { ...data.tables, vertexBuffers, indexBuffers };
}
