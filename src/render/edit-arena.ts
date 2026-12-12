// The arena state a WebGPU scene edit prepares (edit-webgpu.ts, edit-statics.ts): its pools of pages, page arrays and
// arena as the edit leaves them, and how a mesh's bytes are written into the pools and its rows moved there.

import { EngineError, fail } from '../core/assert.ts';
import { createBuffer, type GpuMemory } from '../gpu/resources.ts';
import { allocateRange, type ArenaFree, type ArenaPool, type ArenaRange } from './arena-pages.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import { INDEX_U32, type GeometryTable, type MeshArena } from './meshes.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { strideOf } from './vertex-layout.ts';

export interface PreparedMeshes {
  readonly first: number;
  readonly descs: readonly MeshDesc[];
  /** The arena tables of the added meshes alone (buildMeshArena), their rows moved to where their ranges are. */
  readonly tables: MeshArena<never> | null;
  readonly ranges: readonly { readonly vertex: ArenaRange; readonly index: ArenaRange }[];
  /** Copies of the scene's pools with this edit's ranges taken; the scene's until the edit publishes. */
  readonly vertexPools: ArenaPool[];
  readonly indexPools: ArenaPool[];
  /** Pages this edit opened, by slot. */
  readonly opened: { readonly vertex: boolean; readonly slot: number; readonly buffer: GPUBuffer }[];
  /**
   * Ranges the edit gives back: the bytes of the meshes it releases and replaces, and the merged meshes of the chunks it
   * records again. Frames go on drawing them until the edit publishes, so they stay taken in the prepare's pools (no
   * write of this edit can land in them) and publishMeshes frees them, and releases a page they leave empty. A failed
   * or discarded edit drops its copies of the pools, so the scene's keep them taken.
   */
  readonly held: { readonly vertex: boolean; readonly pool: number; readonly range: ArenaRange }[];
  /**
   * The arena as this edit leaves it: the scene's tables with the added meshes' joined on, and the page arrays with this
   * edit's pages opened. What the rest of the prepare reads (a static of an added mesh), and what publish installs in
   * the scene's arena and DrawResources.
   */
  arena: MeshArena<GPUBuffer>;
  vertexPages: (GPUBuffer | null)[];
  indexPages: (GPUBuffer | null)[];
  /** The arena index of each added mesh. */
  readonly indices: readonly number[];
  /** The meshes replaced: their content and arena indices, descriptions (materials as slots) and new ranges. */
  readonly replaced: readonly { readonly index: number; readonly arena: number; readonly desc: MeshDesc; readonly ranges: { readonly vertex: ArenaRange; readonly index: ArenaRange } }[];
  /** The arena entries free for the rest of the prepare to take (placeInArena), the scene's until the edit publishes. */
  readonly free: ArenaFree;
}

/**
 * Writes a mesh's vertices and indices into a vertex range and an index range of `state`'s pools, opening a page in
 * `mem` when none fits (listed in `state.opened`). The ranges are ones no frame draws from: the pools free a range a
 * frame may still draw only at the publish point (PreparedMeshes.held). Returns them.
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


/** Takes `count` rows from the smallest run of `runs` that holds them; null when none does. */
function takeRows(runs: { first: number; count: number }[], count: number): number | null {
  let best = -1;
  for (let k = 0; k < runs.length; k++) if (runs[k].count >= count && (best < 0 || runs[k].count < runs[best].count)) best = k;
  if (best < 0) return null;
  const run = runs[best], first = run.first;
  run.first += count;
  run.count -= count;
  if (run.count === 0) runs.splice(best, 1);
  return first;
}

/** Gives arena mesh `mesh` of `arena` back to `free`: its index and its rows, joined with the runs they touch. */
export function freeArenaMesh(free: ArenaFree, arena: MeshArena<unknown>, mesh: number): void {
  free.meshes.push(mesh);
  let first = arena.firstGeometry[mesh], count = arena.submeshCount[mesh];
  for (let k = free.rows.length - 1; k >= 0; k--) {
    const r = free.rows[k];
    if (r.first + r.count === first || first + count === r.first) {
      first = Math.min(first, r.first);
      count += r.count;
      free.rows.splice(k, 1);
    }
  }
  free.rows.push({ first, count });
}

type Typed = Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type NoMissingTables<T extends never> = T;

/** The geometry table's per-row arrays. */
const ROW_TABLES = [
  'layout', 'indexFormat', 'firstIndex', 'indexCount', 'baseVertex', 'material', 'features', 'morph', 'vertexSlot', 'indexSlot', 'mesh',
] as const satisfies readonly (Exclude<keyof GeometryTable, 'count'>)[];
type RowTable = typeof ROW_TABLES[number] | NoMissingTables<Exclude<keyof GeometryTable, typeof ROW_TABLES[number] | 'count'>>;

/** The arena's per-mesh arrays besides firstGeometry and twinGeometry, whose rows are assigned separately. */
export const MESH_TABLES = [
  'submeshCount', 'meshInfo', 'bounds', 'aabbs', 'firstVertex', 'uploaded', 'cullRadius', 'meshLayout',
] as const satisfies readonly (keyof MeshArena)[];
// Buffer slots, per-hook row masks and mesh name lookups are handled by the scene, outside per-mesh copies.
type OtherArenaFields = 'vertexBuffers' | 'indexBuffers' | 'geometry' | 'hookRows' | 'names' | 'firstGeometry' | 'twinGeometry';
type MeshTable = typeof MESH_TABLES[number] | NoMissingTables<Exclude<keyof MeshArena, typeof MESH_TABLES[number] | OtherArenaFields>>;

function copyTable<T extends Typed>(table: T, used: number, length: number): T {
  const out = new (table.constructor as new (n: number) => T)(length);
  out.set(table.subarray(0, Math.min(used, length)));
  return out;
}

/**
 * `arena` with the meshes of `t` (an arena of their own, rows from 0, already moved to their ranges) placed in it, in
 * new arrays: each at an arena index `free` gives back (else after the last) and its rows at the smallest free run that
 * holds them (else after the last row), taken from `free`. Returns that arena and the arena index of each mesh of `t`.
 */
export function placeInArena<B>(arena: MeshArena<B>, t: MeshArena<never>, free: ArenaFree): { arena: MeshArena<B>; indices: number[] } {
  const n = t.submeshCount.length;
  if (n === 0) return { arena, indices: [] };
  const meshes = arena.submeshCount.length, rows = arena.geometry.count;
  const indices: number[] = [], firsts: number[] = [];
  let nextMesh = meshes, nextRow = rows;
  free.meshes.sort((a, b) => b - a);
  for (let k = 0; k < n; k++) {
    const subs = t.submeshCount[k];
    indices.push(free.meshes.pop() ?? nextMesh++);
    const first = takeRows(free.rows, subs);
    firsts.push(first ?? nextRow);
    if (first === null) nextRow += subs;
  }
  // Copies of the scene's arrays, as long as what is appended needs.
  const tg = t.geometry, geometry = { ...arena.geometry, count: nextRow };
  const out = { ...arena, geometry };
  const resizeRow = <K extends RowTable>(key: K): void => {
    geometry[key] = copyTable(geometry[key], rows, nextRow);
  };
  const per = {} as Record<MeshTable, number>;
  const resizeMesh = <K extends MeshTable>(key: K): void => {
    const stride = per[key] = t[key].length / n;
    out[key] = copyTable(out[key], meshes * stride, nextMesh * stride);
  };
  for (const key of ROW_TABLES) resizeRow(key);
  for (const key of MESH_TABLES) resizeMesh(key);
  out.firstGeometry = copyTable(arena.firstGeometry, meshes, nextMesh);
  out.twinGeometry = copyTable(arena.twinGeometry, meshes, nextMesh);
  for (let k = 0; k < n; k++) {
    const a = indices[k], f = firsts[k], from = t.firstGeometry[k];
    for (const key of MESH_TABLES) out[key].set(t[key].subarray(k * per[key], (k + 1) * per[key]), a * per[key]);
    out.firstGeometry[a] = f;
    out.twinGeometry[a] = t.twinGeometry[k];
    for (let s = 0; s < t.submeshCount[k]; s++) {
      for (const key of ROW_TABLES) if (key !== 'mesh') geometry[key][f + s] = tg[key][from + s];
      geometry.mesh[f + s] = a;
    }
  }
  return { arena: out, indices };
}

/**
 * `arena` with arena mesh `a` replaced by mesh 0 of `t` (an arena of one mesh, rows already moved to its ranges), in
 * new arrays: the same index and the same rows (a replacement keeps the submesh count), its per-mesh entries and rows'
 * words those of the new mesh.
 */
export function replaceInArena<B>(arena: MeshArena<B>, t: MeshArena<never>, a: number): MeshArena<B> {
  const first = arena.firstGeometry[a], subs = arena.submeshCount[a];
  if (t.submeshCount[0] !== subs) throw new EngineError(`replaceInArena: mesh ${a} has ${subs} submeshes, the replacement ${t.submeshCount[0]}`);
  const tg = t.geometry, geometry: Mutable<GeometryTable> = { ...arena.geometry };
  const out: Mutable<MeshArena<B>> = { ...arena, geometry };
  const replaceRow = <K extends RowTable>(key: K): void => {
    const copy = geometry[key].slice() as GeometryTable[K];
    for (let s = 0; s < subs; s++) copy[first + s] = tg[key][t.firstGeometry[0] + s];
    geometry[key] = copy;
  };
  const replaceMesh = <K extends MeshTable>(key: K): void => {
    const per = t[key].length, copy = out[key].slice() as MeshArena<B>[K];
    copy.set(t[key].subarray(0, per), a * per);
    out[key] = copy;
  };
  for (const key of ROW_TABLES) if (key !== 'mesh') replaceRow(key);
  for (const key of MESH_TABLES) replaceMesh(key);
  return out;
}
