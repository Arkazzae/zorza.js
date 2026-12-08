// Mesh arena: every mesh of a scene appended into one vertex buffer per
// layout and one index buffer per index format, so draws switch buffers only
// when the layout or index format changes. Each submesh becomes a "geometry"
// row the draw lists refer to by index. A mesh whose instances may take a
// per-axis scale (SceneOptions.stretch, or a static placed with three scales)
// also gets twin rows after every mesh's own rows: a stretch row and a mirror
// row per submesh, copies sharing its vertices and indices whose geometry
// features carry FEATURE_STRETCH (and FEATURE_MIRROR), so the dynamic state key,
// whose geometry field tells them apart, still decides the whole pipeline.

import { fail } from '../core/assert.ts';
import { createBufferWithData, type GpuMemory } from '../gpu/resources.ts';
import type { MeshDesc } from './content-types.ts';
import { FEATURE_MIRROR, FEATURE_STRETCH, geometryFeatures } from './materials.ts';
import { SECONDARY_UV_STRIDE, strideOf } from './vertex-layout.ts';

/**
 * u32 words per target and vertex, by MorphDesc.attributes (1 position; 2 and normal; 3 and tangent): the pack's
 * layout (src/asset/pack-format.ts MORPH_WORDS, which render may not import; test/render/morph.test.ts compares them).
 */
export const MORPH_WORDS: readonly number[] = [0, 2, 3, 5];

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
  /**
   * The geometry's half of the feature word of every material drawn on it (materials.ts geometryFeatures): vertex
   * colours in uv.zw (MeshDesc.vertexColors) and morph targets (MeshDesc.morph).
   */
  readonly features: Uint32Array;
  /** 1 when the mesh has morph targets (MeshDesc.morph): it draws with the morph variants and its records name a morph block. */
  readonly morph: Uint8Array;
  /**
   * The vertex buffer the row draws from: page × 2 + layout, an editable scene's arena being pages of buffers (RFC 22).
   * The row's layout on page 0, which is the only page a scene built without SceneOptions.editable has.
   */
  readonly vertexSlot: Uint16Array;
  /** The index buffer the row draws from: page × 2 + index format; the row's index format on page 0. */
  readonly indexSlot: Uint16Array;
}

/** Per-mesh dequantisation, 12 floats per mesh. */
export const MESH_FLOATS = 12;
export const MI_POS_SCALE = 0;   // xyz
export const MI_POS_OFFSET = 4;  // xyz
export const MI_UV0 = 8;         // scale xy, offset zw
// Local bounds live in separate tables: sphere (centre xyz, radius) and AABB.

/**
 * The arena: the tables (backend-neutral) and its buffers, B being the backend's buffer (GPUBuffer on WebGPU,
 * GlBuffer on WebGL 2): vertexBuffers[layout] (then [2 + layout], the secondary UV streams, when a mesh has one)
 * and indexBuffers[format]. Code that only reads the tables takes MeshArena, whose buffers are unknown.
 */
export interface MeshArena<B = unknown> {
  readonly vertexBuffers: readonly (B | null)[];
  readonly indexBuffers: readonly (B | null)[];
  readonly geometry: GeometryTable;
  /** First geometry row of each mesh; submesh s of mesh m is row firstGeometry[m] + s. */
  readonly firstGeometry: Uint32Array;
  /**
   * First stretch twin row of each mesh, or −1 for a mesh without twins: submesh s's stretch row is
   * twinGeometry[m] + s and its mirror row twinGeometry[m] + submeshCount[m] + s.
   */
  readonly twinGeometry: Int32Array;
  readonly submeshCount: Uint16Array;
  readonly meshInfo: Float32Array;
  /** Local bounding sphere per mesh: centre xyz, radius (around MeshDesc.boundsMin/boundsMax when given). */
  readonly bounds: Float32Array;
  /**
   * Local AABB per mesh: min xyz, max xyz (the dequantisation box; static placement reads it). For a mesh with
   * morph targets, the box around it and MeshDesc.boundsMin/boundsMax, so a static chunk holds every shape.
   */
  readonly aabbs: Float32Array;
  /** First vertex of each uploaded mesh in its layout's vertex buffer (what vertex_index counts from). */
  readonly firstVertex: Uint32Array;
  /** 1 when the mesh's vertices and indices are on the GPU (0: merged into static geometry only). */
  readonly uploaded: Uint8Array;
  /**
   * By hook id, for the scene's hooks that read mesh vertex attributes (hook-streams.ts): 1 for each geometry row whose
   * mesh has them, which spawn and setMaterial check before putting a material with the hook on a row. Absent without such hooks.
   */
  hookRows?: readonly (Uint8Array | undefined)[];
  /**
   * Radius of a sphere centred on the mesh origin that contains the mesh
   * (|centre| + radius): dynamic culling then needs no rotation per instance.
   */
  readonly cullRadius: Float32Array;
  readonly meshLayout: Uint8Array;
  readonly names: Map<string, number>;
}

export function validateMesh(m: MeshDesc, i: number, materialCount: number): void {
  const where = `mesh ${i} (${m.name})`;
  const stride = strideOf(m.layout);
  if (m.layout !== 'static' && m.layout !== 'skinned') fail(`${where}: unknown layout ${m.layout}`);
  if (m.secondaryUv !== undefined && m.secondaryUv.byteLength !== m.vertexCount * SECONDARY_UV_STRIDE) {
    fail(`${where}: secondaryUv needs two float32 values per vertex`);
  }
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
  if (m.morph) validateMorph(m, where);
}

function validateMorph(m: MeshDesc, where: string): void {
  const mo = m.morph!;
  if (!(Number.isInteger(mo.targetCount) && mo.targetCount >= 1 && mo.targetCount <= 1 << 16)) fail(`${where}: morph targetCount ${mo.targetCount} is not in [1, 65536]`);
  if (!(mo.attributes === 1 || mo.attributes === 2 || mo.attributes === 3)) fail(`${where}: morph attributes ${mo.attributes} is not 1, 2 or 3`);
  const bytes = mo.targetCount * m.vertexCount * MORPH_WORDS[mo.attributes] * 4;
  if (mo.deltas.byteLength !== bytes) fail(`${where}: ${mo.deltas.byteLength} morph delta bytes, expected ${mo.targetCount} targets × ${m.vertexCount} vertices × ${MORPH_WORDS[mo.attributes]} words`);
  if (mo.scales.length < mo.targetCount * 3) fail(`${where}: morph scales need 3 numbers per target`);
  for (let k = 0; k < mo.targetCount * 3; k++) if (!(Number.isFinite(mo.scales[k]) && mo.scales[k] >= 0)) fail(`${where}: morph scale ${k} is ${mo.scales[k]}`);
  if (mo.weights) {
    if (mo.weights.length !== mo.targetCount) fail(`${where}: ${mo.weights.length} default morph weights for ${mo.targetCount} targets`);
    for (let k = 0; k < mo.targetCount; k++) if (!Number.isFinite(mo.weights[k])) fail(`${where}: default morph weight ${k} is ${mo.weights[k]}`);
  }
}

/** The bytes an arena's buffers are made from: buildMeshArena's result, uploaded by the backend. */
export interface MeshArenaData {
  /** The arena with empty buffer lists (the backend fills its own copy). */
  readonly tables: MeshArena<never>;
  /** Vertex bytes per layout (LAYOUT_*); empty when no mesh of the layout is uploaded. */
  readonly vertices: readonly Uint8Array[];
  /** Secondary UV bytes per layout, or null where no mesh of the layout has the stream; null when none has. */
  readonly secondary: readonly (Uint8Array | null)[] | null;
  /** Index bytes per format (INDEX_*); each mesh's block starts 4-byte aligned. */
  readonly indices: readonly Uint8Array[];
}

/**
 * Uploads an arena on WebGPU. `skip[i] = 1` keeps mesh i out of the GPU buffers (its geometry rows still exist
 * for bookkeeping). `twins[i] = 1` gives mesh i stretch and mirror twin rows (MeshArena.twinGeometry).
 */
/**
 * The arena on the GPU. `editable` (SceneOptions.editable) gives its buffers COPY_DST, so that scene edits write meshes
 * into their free ranges (RFC 22): they are page 0 of the arena's pages (arena-pages.ts).
 */
export function createMeshArena(
  device: GPUDevice, mem: GpuMemory, meshes: readonly MeshDesc[], materialCount: number, skip?: Uint8Array, twins?: ArrayLike<number>,
  editable = false,
): MeshArena<GPUBuffer> {
  const data = buildMeshArena(meshes, materialCount, skip, twins);
  const copy = editable ? GPUBufferUsage.COPY_DST : 0;
  const vertexBuffers = data.vertices.map((d, k) => d.byteLength ? createBufferWithData(device, mem, k ? 'vertices.skinned' : 'vertices.static', d, GPUBufferUsage.VERTEX | copy) : null);
  if (data.secondary !== null) {
    for (const [layout, bytes] of data.secondary.entries()) {
      vertexBuffers[2 + layout] = bytes ? createBufferWithData(device, mem, `vertices.secondaryUv.${layout}`, bytes, GPUBufferUsage.VERTEX | copy) : null;
    }
  }
  const indexBuffers = data.indices.map((d, k) => d.byteLength ? createBufferWithData(device, mem, k ? 'indices.u32' : 'indices.u16', d, GPUBufferUsage.INDEX | copy) : null);
  return { ...data.tables, vertexBuffers, indexBuffers };
}

/** Validates the meshes and lays out the arena's tables and bytes, with no GPU work (createMeshArena's arguments). */
export function buildMeshArena(meshes: readonly MeshDesc[], materialCount: number, skip?: Uint8Array, twins?: ArrayLike<number>): MeshArenaData {
  const vertexBytes = [0, 0];
  const indexBytes = [0, 0];
  const secondaryLayouts = [false, false];
  let submeshTotal = 0;
  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i];
    validateMesh(m, i, materialCount);
    if (skip && skip[i]) { submeshTotal += m.submeshes.length; continue; }
    const layout = m.layout === 'skinned' ? 1 : 0;
    vertexBytes[layout] += m.vertices.byteLength;
    if (m.secondaryUv) secondaryLayouts[layout] = true;
    // Keep every mesh's index block 4-byte aligned (uint16 meshes may have odd counts).
    indexBytes[m.indexFormat === 'uint32' ? 1 : 0] += (m.indices.byteLength + 3) & ~3;
    submeshTotal += m.submeshes.length;
  }
  let twinTotal = 0;
  if (twins) for (let i = 0; i < meshes.length; i++) if (twins[i]) twinTotal += 2 * meshes[i].submeshes.length;
  submeshTotal += twinTotal;
  const vdata = [new Uint8Array(vertexBytes[0]), new Uint8Array(vertexBytes[1])];
  const secondaryData = secondaryLayouts.map((used, layout) => used
    ? new Uint8Array(vertexBytes[layout] / strideOf(layout === LAYOUT_SKINNED ? 'skinned' : 'static') * SECONDARY_UV_STRIDE)
    : null);
  const idata = [new Uint8Array(indexBytes[0]), new Uint8Array(indexBytes[1])];
  const vfill = [0, 0], ifill = [0, 0];
  const geometry: GeometryTable = {
    count: submeshTotal,
    mesh: new Uint32Array(submeshTotal), layout: new Uint8Array(submeshTotal), indexFormat: new Uint8Array(submeshTotal),
    firstIndex: new Uint32Array(submeshTotal), indexCount: new Uint32Array(submeshTotal), baseVertex: new Int32Array(submeshTotal),
    material: new Uint32Array(submeshTotal), features: new Uint32Array(submeshTotal), morph: new Uint8Array(submeshTotal),
    vertexSlot: new Uint16Array(submeshTotal), indexSlot: new Uint16Array(submeshTotal),
  };
  const firstGeometry = new Uint32Array(meshes.length);
  const twinGeometry = new Int32Array(meshes.length).fill(-1);
  const firstVertex = new Uint32Array(meshes.length);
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
      if (m.secondaryUv) secondaryData[layout]!.set(m.secondaryUv, vbase * SECONDARY_UV_STRIDE);
      vfill[layout] += m.vertices.byteLength;
      idata[fmt].set(m.indices, ifill[fmt]);
      ifill[fmt] += (m.indices.byteLength + 3) & ~3;
      uploaded[i] = 1;
    }
    firstGeometry[i] = g;
    firstVertex[i] = vbase;
    submeshCount[i] = m.submeshes.length;
    meshLayout[i] = layout;
    if (!names.has(m.name)) names.set(m.name, i);
    for (const sm of m.submeshes) {
      geometry.mesh[g] = i;
      geometry.layout[g] = layout;
      geometry.indexFormat[g] = fmt;
      geometry.vertexSlot[g] = layout;
      geometry.indexSlot[g] = fmt;
      geometry.firstIndex[g] = ibase + sm.firstIndex;
      geometry.indexCount[g] = sm.indexCount;
      geometry.baseVertex[g] = vbase + (sm.baseVertex ?? 0);
      geometry.material[g] = sm.material;
      geometry.features[g] = geometryFeatures(m);
      geometry.morph[g] = m.morph ? 1 : 0;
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
    // A static placement of a morphed mesh is drawn with its weights, so its chunk must hold every shape they give.
    if (m.morph && m.boundsMin && m.boundsMax) {
      for (let k = 0; k < 3; k++) {
        aabbs[i * 6 + k] = Math.min(aabbs[i * 6 + k], m.boundsMin[k]);
        aabbs[i * 6 + 3 + k] = Math.max(aabbs[i * 6 + 3 + k], m.boundsMax[k]);
      }
    }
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
  // Twin rows: a copy of each submesh row with the stretch bit, then one with the mirror bit too.
  for (let i = 0; twinTotal > 0 && i < meshes.length; i++) {
    if (!twins![i]) continue;
    const first = firstGeometry[i], subs = submeshCount[i];
    twinGeometry[i] = g;
    for (let k = 0; k < 2; k++) {
      for (let s = 0; s < subs; s++, g++) {
        const from = first + s;
        geometry.mesh[g] = i;
        geometry.layout[g] = geometry.layout[from];
        geometry.indexFormat[g] = geometry.indexFormat[from];
        geometry.vertexSlot[g] = geometry.vertexSlot[from];
        geometry.indexSlot[g] = geometry.indexSlot[from];
        geometry.firstIndex[g] = geometry.firstIndex[from];
        geometry.indexCount[g] = geometry.indexCount[from];
        geometry.baseVertex[g] = geometry.baseVertex[from];
        geometry.material[g] = geometry.material[from];
        geometry.features[g] = (geometry.features[from] | FEATURE_STRETCH | (k === 1 ? FEATURE_MIRROR : 0)) >>> 0;
        geometry.morph[g] = geometry.morph[from];
      }
    }
  }
  const tables: MeshArena<never> = {
    vertexBuffers: [], indexBuffers: [], geometry, firstGeometry, twinGeometry, firstVertex, submeshCount, meshInfo, bounds, aabbs, cullRadius,
    uploaded, meshLayout, names,
  };
  return { tables, vertices: vdata, secondary: secondaryLayouts[0] || secondaryLayouts[1] ? secondaryData : null, indices: idata };
}

/**
 * Grows every mesh's culling bounds by `pad` (a vertex hook's maxDisplacement): sphere, radius about the origin and box.
 * A scene edit pads the meshes it adds by the build's pad (SceneEdits.boundsPad).
 */
export function padMeshBounds(arena: Pick<MeshArena, 'bounds' | 'cullRadius' | 'aabbs'>, pad: number): void {
  if (!(pad > 0)) return;
  for (let i = 0; i < arena.cullRadius.length; i++) {
    arena.bounds[i * 4 + 3] += pad;
    arena.cullRadius[i] += pad;
    for (let k = 0; k < 3; k++) { arena.aabbs[i * 6 + k] -= pad; arena.aabbs[i * 6 + 3 + k] += pad; }
  }
}
