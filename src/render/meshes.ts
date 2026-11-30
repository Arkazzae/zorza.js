// Mesh arena: every mesh of a scene appended into one vertex buffer per
// layout and one index buffer per index format, so draws switch buffers only
// when the layout or index format changes. Each submesh becomes a "geometry"
// row the draw lists refer to by index.

import { fail } from '../core/assert.ts';
import { createBufferWithData, type GpuMemory } from '../gpu/resources.ts';
import type { MeshDesc } from './content-types.ts';
import { strideOf } from './vertex-layout.ts';

export const LAYOUT_STATIC = 0;
export const LAYOUT_SKINNED = 1;
export const INDEX_U16 = 0;
export const INDEX_U32 = 1;

/** Per-submesh draw geometry, struct-of-arrays. */
export interface GeometryTable {
  count: number;
  readonly mesh: Uint32Array;
  readonly layout: Uint8Array;
  readonly indexFormat: Uint8Array;
  /** Absolute first index inside the index arena of its format. */
  readonly firstIndex: Uint32Array;
  readonly indexCount: Uint32Array;
  /** Absolute base vertex inside the vertex arena of its layout. */
  readonly baseVertex: Int32Array;
  /** Default material of the submesh (scene material index). */
  readonly material: Uint32Array;
  /** 1 when the mesh carries vertex colours in uv.zw (MeshDesc.vertexColors): the forward variant reads them. */
  readonly colors: Uint8Array;
}

/** Per-mesh dequantisation, 12 floats per mesh. */
export const MESH_FLOATS = 12;
export const MI_POS_SCALE = 0;   // xyz
export const MI_POS_OFFSET = 4;  // xyz
export const MI_UV0 = 8;         // scale xy, offset zw
// Local bounds live in separate tables: sphere (centre xyz, radius) and AABB.

export interface MeshArena {
  readonly vertexBuffers: (GPUBuffer | null)[];
  readonly indexBuffers: (GPUBuffer | null)[];
  readonly geometry: GeometryTable;
  /** First geometry row of each mesh; submesh s of mesh m is row firstGeometry[m] + s. */
  readonly firstGeometry: Uint32Array;
  readonly submeshCount: Uint16Array;
  readonly meshInfo: Float32Array;
  /** Local bounding sphere per mesh: centre xyz, radius (around MeshDesc.boundsMin/boundsMax when given). */
  readonly bounds: Float32Array;
  /** Local AABB per mesh: min xyz, max xyz (the dequantisation box; static placement reads it). */
  readonly aabbs: Float32Array;
  /** 1 when the mesh's vertices and indices are on the GPU (0: merged into static geometry only). */
  readonly uploaded: Uint8Array;
  /**
   * Radius of a sphere centred on the mesh origin that contains the mesh
   * (|centre| + radius): dynamic culling then needs no rotation per instance.
   */
  readonly cullRadius: Float32Array;
  readonly meshLayout: Uint8Array;
  readonly names: Map<string, number>;
}

function validateMesh(m: MeshDesc, i: number, materialCount: number): void {
  const where = `mesh ${i} (${m.name})`;
  const stride = strideOf(m.layout);
  if (m.layout !== 'static' && m.layout !== 'skinned') fail(`${where}: unknown layout ${m.layout}`);
  if (m.vertices.byteLength !== m.vertexCount * stride) fail(`${where}: ${m.vertices.byteLength} vertex bytes, expected ${m.vertexCount} × ${stride}`);
  const isz = m.indexFormat === 'uint16' ? 2 : m.indexFormat === 'uint32' ? 4 : fail(`${where}: bad indexFormat`);
  if (m.indices.byteLength % isz !== 0) fail(`${where}: index bytes not a multiple of ${isz}`);
  const indexTotal = m.indices.byteLength / isz;
  if (m.submeshes.length === 0) fail(`${where}: no submeshes`);
  const view = m.indices.byteOffset % isz === 0
    ? (isz === 2 ? new Uint16Array(m.indices.buffer, m.indices.byteOffset, indexTotal) : new Uint32Array(m.indices.buffer, m.indices.byteOffset, indexTotal))
    : (isz === 2 ? new Uint16Array(m.indices.slice().buffer) : new Uint32Array(m.indices.slice().buffer));
  for (const [s, sm] of m.submeshes.entries()) {
    const base = sm.baseVertex ?? 0;
    if (sm.indexCount % 3 !== 0) fail(`${where} submesh ${s}: indexCount not a multiple of 3`);
    if (sm.firstIndex < 0 || sm.firstIndex + sm.indexCount > indexTotal) fail(`${where} submesh ${s}: index range out of bounds`);
    if (!(sm.material >= 0 && sm.material < materialCount)) fail(`${where} submesh ${s}: material ${sm.material} out of range`);
    if (m.indicesChecked && base === 0) continue;
    for (let k = sm.firstIndex, e = sm.firstIndex + sm.indexCount; k < e; k++) {
      if (view[k] + base >= m.vertexCount) fail(`${where} submesh ${s}: index ${view[k]} + ${base} ≥ vertexCount ${m.vertexCount}`);
    }
  }
  for (const [k, n] of [['aabbMin', 3], ['aabbMax', 3], ['uvMin', 2], ['uvMax', 2]] as const) {
    const a = m[k];
    if (!a || a.length < n) fail(`${where}: ${k} needs ${n} numbers`);
  }
  if (m.boundsMin || m.boundsMax) {
    const lo = m.boundsMin, hi = m.boundsMax;
    if (!lo || !hi || lo.length < 3 || hi.length < 3) fail(`${where}: boundsMin and boundsMax need 3 numbers each`);
    for (let k = 0; k < 3; k++) {
      if (!(Number.isFinite(lo[k]) && Number.isFinite(hi[k]) && lo[k] <= hi[k])) fail(`${where}: bounds are not a box (axis ${k}: ${lo[k]} to ${hi[k]})`);
    }
  }
}

/** `skip[i] = 1` keeps mesh i out of the GPU buffers (its geometry rows still exist for bookkeeping). */
export function createMeshArena(
  device: GPUDevice, mem: GpuMemory, meshes: readonly MeshDesc[], materialCount: number, skip?: Uint8Array,
): MeshArena {
  const vertexBytes = [0, 0];
  const indexBytes = [0, 0];
  let submeshTotal = 0;
  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i];
    validateMesh(m, i, materialCount);
    if (skip && skip[i]) { submeshTotal += m.submeshes.length; continue; }
    vertexBytes[m.layout === 'skinned' ? 1 : 0] += m.vertices.byteLength;
    // Keep every mesh's index block 4-byte aligned (uint16 meshes may have odd counts).
    indexBytes[m.indexFormat === 'uint32' ? 1 : 0] += (m.indices.byteLength + 3) & ~3;
    submeshTotal += m.submeshes.length;
  }
  const vdata = [new Uint8Array(vertexBytes[0]), new Uint8Array(vertexBytes[1])];
  const idata = [new Uint8Array(indexBytes[0]), new Uint8Array(indexBytes[1])];
  const vfill = [0, 0], ifill = [0, 0];
  const geometry: GeometryTable = {
    count: submeshTotal,
    mesh: new Uint32Array(submeshTotal), layout: new Uint8Array(submeshTotal), indexFormat: new Uint8Array(submeshTotal),
    firstIndex: new Uint32Array(submeshTotal), indexCount: new Uint32Array(submeshTotal), baseVertex: new Int32Array(submeshTotal),
    material: new Uint32Array(submeshTotal), colors: new Uint8Array(submeshTotal),
  };
  const firstGeometry = new Uint32Array(meshes.length);
  const submeshCount = new Uint16Array(meshes.length);
  const meshInfo = new Float32Array(meshes.length * MESH_FLOATS);
  const bounds = new Float32Array(meshes.length * 4);
  const aabbs = new Float32Array(meshes.length * 6);
  const uploaded = new Uint8Array(meshes.length);
  const cullRadius = new Float32Array(meshes.length);
  const meshLayout = new Uint8Array(meshes.length);
  const names = new Map<string, number>();
  let g = 0;
  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i];
    const layout = m.layout === 'skinned' ? LAYOUT_SKINNED : LAYOUT_STATIC;
    const fmt = m.indexFormat === 'uint32' ? INDEX_U32 : INDEX_U16;
    const stride = strideOf(m.layout);
    const isz = fmt === INDEX_U32 ? 4 : 2;
    const vbase = vfill[layout] / stride;
    const ibase = ifill[fmt] / isz;
    if (!(skip && skip[i])) {
      vdata[layout].set(m.vertices, vfill[layout]);
      vfill[layout] += m.vertices.byteLength;
      idata[fmt].set(m.indices, ifill[fmt]);
      ifill[fmt] += (m.indices.byteLength + 3) & ~3;
      uploaded[i] = 1;
    }
    firstGeometry[i] = g;
    submeshCount[i] = m.submeshes.length;
    meshLayout[i] = layout;
    if (!names.has(m.name)) names.set(m.name, i);
    for (const sm of m.submeshes) {
      geometry.mesh[g] = i;
      geometry.layout[g] = layout;
      geometry.indexFormat[g] = fmt;
      geometry.firstIndex[g] = ibase + sm.firstIndex;
      geometry.indexCount[g] = sm.indexCount;
      geometry.baseVertex[g] = vbase + (sm.baseVertex ?? 0);
      geometry.material[g] = sm.material;
      geometry.colors[g] = m.vertexColors === true ? 1 : 0;
      g++;
    }
    const o = i * MESH_FLOATS;
    for (let k = 0; k < 3; k++) {
      meshInfo[o + MI_POS_SCALE + k] = m.aabbMax[k] - m.aabbMin[k];
      meshInfo[o + MI_POS_OFFSET + k] = m.aabbMin[k];
    }
    meshInfo[o + MI_UV0] = m.uvMax[0] - m.uvMin[0];
    meshInfo[o + MI_UV0 + 1] = m.uvMax[1] - m.uvMin[1];
    meshInfo[o + MI_UV0 + 2] = m.uvMin[0];
    meshInfo[o + MI_UV0 + 3] = m.uvMin[1];
    for (let k = 0; k < 3; k++) { aabbs[i * 6 + k] = m.aabbMin[k]; aabbs[i * 6 + 3 + k] = m.aabbMax[k]; }
    // Box-centred bounding sphere; generous but cheap. The box is the dequantisation box, which holds
    // a skinned mesh in its bind pose only: one whose clips move it brings the box of every pose
    // (MeshDesc.boundsMin/boundsMax), so that an instance is not culled while a raised part is in view.
    const lo = m.boundsMin ?? m.aabbMin, hi = m.boundsMax ?? m.aabbMax;
    bounds[i * 4] = (lo[0] + hi[0]) * 0.5;
    bounds[i * 4 + 1] = (lo[1] + hi[1]) * 0.5;
    bounds[i * 4 + 2] = (lo[2] + hi[2]) * 0.5;
    bounds[i * 4 + 3] = 0.5 * Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
    cullRadius[i] = Math.hypot(bounds[i * 4], bounds[i * 4 + 1], bounds[i * 4 + 2]) + bounds[i * 4 + 3];
  }
  const vertexBuffers = vdata.map((d, k) => d.byteLength ? createBufferWithData(device, mem, k ? 'vertices.skinned' : 'vertices.static', d, GPUBufferUsage.VERTEX) : null);
  const indexBuffers = idata.map((d, k) => d.byteLength ? createBufferWithData(device, mem, k ? 'indices.u32' : 'indices.u16', d, GPUBufferUsage.INDEX) : null);
  return { vertexBuffers, indexBuffers, geometry, firstGeometry, submeshCount, meshInfo, bounds, aabbs, cullRadius, uploaded, meshLayout, names };
}
