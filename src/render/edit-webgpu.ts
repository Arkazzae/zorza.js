// The WebGPU side of scene edits (RFC 22). prepareEdit makes, in a child scope of the scene's, what a plan adds, and
// changes nothing that draws; publishEdit installs it between frames and frees what the plan releases; discardEdit
// frees a prepared edit that will not publish. What this backend applies so far is WEBGPU_EDIT_FIELDS; prepareEdit
// refuses a plan with any other field, by name, before any GPU work (edit-apply.ts).
//
// Textures: an added texture is decoded and uploaded with its mips while frames go on (texture-upload.ts, as
// createScene does); nothing draws it until a material does, so publishing it only puts it at its index. A released
// texture is one nothing refers to any more (the edit ledger's guarantee): it is destroyed at the publish point, and
// its index stays empty (textureSize answers null).
//
// Materials: an editable scene's material set has room for more (renderer.ts EDITABLE_MATERIALS). An added material
// takes its slot within that room: prepare builds the tables of the scene's materials with it (CPU), refuses one that
// would change how the scene's other materials draw, makes a bind group only for a full key the set lacks (on the
// set's parameter buffer, with this edit's textures), and compiles the forward variants it can draw with inside the
// load mark. Publish writes its slot's blocks and entries (writeMaterialSlots) and appends the new groups; no block
// of another material moves and no bundle is recorded again. Growing the set past its room is not applied yet.

import { adoptScope, createBuffer, createMemory, release, releaseScope, type GpuMemory } from '../gpu/resources.ts';
import { allocateRange, freeRange, type ArenaPool, type ArenaRange } from './arena-pages.ts';
import type { MeshDesc } from './content-types.ts';
import { buildMeshArena, INDEX_U32, type GeometryTable, type MeshArena } from './meshes.ts';
import { KEY_GEOMETRY_BITS } from './sort.ts';
import { strideOf } from './vertex-layout.ts';
import type { EditPlan } from '../scene/edit-plan.ts';
import type { PreparedEdit } from './backend.ts';
import { addedTextures, checkApplied, uploadedTextureBytes, type EditField } from './edit-apply.ts';
import { fail } from '../core/assert.ts';
import { beginLoad, endLoad } from '../gpu/pipeline-cache.ts';
import { resolveMaterial, type ResolvedMaterial, type ResolvedTexture } from './content-defaults.ts';
import { ensureForwardVariants, materialLayoutFor } from './forward-pipelines.ts';
import { forwardVariantsFor } from './forward-variants.ts';
import { MATERIAL_FLOATS } from './material-layout.ts';
import {
  buildResolvedMaterialTables, FEATURE_GLASS, makeMaterialGroup, materialGroupKeys, materialHookGroup, materialSamplerState, writeMaterialSlots,
  type MaterialGroupContext, type MaterialTables,
} from './materials.ts';
import { fillShadowDepth } from './shadow-pipelines.ts';
import { padMeshBounds, type Renderer, type RenderScene } from './renderer.ts';
import { uploadTextures } from './texture-upload.ts';

/** The plan fields the WebGPU backend applies (RFC 22's table). */
export const WEBGPU_EDIT_FIELDS: readonly EditField[] = ['addTextures', 'release.textures', 'addMaterials', 'release.materials', 'addMeshes', 'release.meshes'];

export interface WebGpuPreparedEdit extends PreparedEdit {
  /** What the edit made: a child scope of the scene's, adopted by the scene's when the edit publishes. */
  readonly mem: GpuMemory;
  /** The added textures, at their content indices, with their descriptions. */
  readonly textures: readonly { readonly index: number; readonly texture: GPUTexture; readonly desc: ResolvedTexture }[];
  /** The added materials: their slots and the tables they were built in, and the groups of their new keys. */
  readonly materials: PreparedMaterials | null;
  /** The added meshes, written into the arena's pages, and the pools as they leave them. */
  readonly meshes: PreparedMeshes;
}

interface PreparedMeshes {
  readonly first: number;
  readonly descs: readonly MeshDesc[];
  /** The arena tables of the added meshes alone (buildMeshArena), their rows moved to where their ranges are. */
  readonly tables: MeshArena<never> | null;
  readonly ranges: readonly { readonly vertex: ArenaRange; readonly index: ArenaRange }[];
  /** The pools with this edit's ranges taken and released ones given back; the scene's until the edit publishes. */
  readonly vertexPools: ArenaPool[];
  readonly indexPools: ArenaPool[];
  /** Pages this edit opened, by slot. */
  readonly opened: readonly { readonly vertex: boolean; readonly slot: number; readonly buffer: GPUBuffer }[];
  /** Pages the released meshes left empty, by slot. */
  readonly emptied: readonly { readonly vertex: boolean; readonly slot: number }[];
  /**
   * The arena as this edit leaves it: the scene's tables with the added meshes' joined on, and the page arrays with this
   * edit's pages opened and emptied ones gone. What the rest of the prepare reads (a static of an added mesh), and what
   * publish installs in the scene's arena and DrawResources.
   */
  readonly arena: MeshArena<GPUBuffer>;
  readonly vertexPages: readonly (GPUBuffer | null)[];
  readonly indexPages: readonly (GPUBuffer | null)[];
}

const clonePool = (p: ArenaPool): ArenaPool => ({
  unit: p.unit, pages: p.pages.map((page) => (page === null ? null : { size: page.size, used: page.used, free: page.free.map((f) => ({ ...f })) })),
});

/**
 * The meshes `plan` adds, each written into a vertex range and an index range of the arena's pages (arena-pages.ts),
 * and the ranges of the added meshes it releases given back. Writes go to ranges no frame draws from; a page a
 * range needs is made in `mem`.
 */
async function prepareMeshes(
  r: Renderer, scene: RenderScene, plan: EditPlan, mem: GpuMemory, materials: PreparedMaterials | null,
): Promise<PreparedMeshes> {
  const edits = scene.edits;
  const { first, descs } = plan.addMeshes;
  const vertexPools = edits === null ? [] : edits.vertexPools.map(clonePool), indexPools = edits === null ? [] : edits.indexPools.map(clonePool);
  const opened: { vertex: boolean; slot: number; buffer: GPUBuffer }[] = [], emptied: { vertex: boolean; slot: number }[] = [];
  const ranges: { vertex: ArenaRange; index: ArenaRange }[] = [];
  if (edits === null) return { first, descs, tables: null, ranges, vertexPools, indexPools, opened, emptied, arena: scene.arena, vertexPages: [], indexPages: [] };
  for (const index of plan.release.meshes) {
    const at = edits.meshRanges[index];
    // A mesh of the build keeps its bytes in page 0, which never shrinks.
    if (at === undefined) continue;
    const layout = scene.arena.meshLayout[edits.meshArena[index]], format = scene.arena.geometry.indexFormat[scene.arena.firstGeometry[edits.meshArena[index]]];
    if (freeRange(vertexPools[layout], at.vertex)) emptied.push({ vertex: true, slot: at.vertex.page * 2 + layout });
    if (freeRange(indexPools[format], at.index)) emptied.push({ vertex: false, slot: at.index.page * 2 + format });
  }
  if (descs.length === 0) return { first, descs, tables: null, ranges, vertexPools, indexPools, opened, emptied, ...arenaAfter(scene, null, opened, emptied) };
  descs.forEach((m, k) => {
    const why = m.morph !== undefined ? 'has morph targets' : m.secondaryUv !== undefined ? 'has a secondary UV set'
      : (m.attributes?.length ?? 0) > 0 ? 'has vertex attributes of its own' : null;
    if (why !== null) fail(`scene edit: mesh ${first + k} (${m.name}) ${why}, which an edit does not add yet; add it at createScene`);
  });
  const tables = buildMeshArena(descs, scene.materials.count).tables;
  // The bounds the build padded every mesh by, for a vertex hook a spawn may put on it.
  padMeshBounds(tables, edits.boundsPad);
  // The forward variants the scene's materials, and this edit's, draw these meshes with: a mesh of a kind the scene
  // had none of (vertex colours, a skinned layout) needs ones the build did not compile. Load work, inside the mark.
  const all = Array.from({ length: Math.max(edits.materials.length, plan.addMaterials.first + plan.addMaterials.descs.length) },
    (_, i) => edits.materials[i] ?? resolveMaterial({}, i));
  materials?.descs.forEach((m, k) => { all[materials.indices[k]] = m; });
  const hookOf = scene.materials.hookOf?.subarray(0, all.length);
  const variants = forwardVariantsFor({ meshes: descs, materials: all }, r.forward, edits.fogSpace, undefined, edits.glassFallback, hookOf);
  beginLoad(r.cache);
  try {
    await ensureForwardVariants(r.forward, variants);
  } finally {
    endLoad(r.cache);
  }
  if (r.shadowPipelines !== null) fillShadowDepth(r.shadowPipelines);
  const rowsAfter = scene.arena.geometry.count + tables.geometry.count;
  if (rowsAfter > 1 << KEY_GEOMETRY_BITS) fail(`scene edit: ${rowsAfter} geometry rows, past the ${1 << KEY_GEOMETRY_BITS} a scene draws`);
  const g = tables.geometry;
  descs.forEach((m, k) => {
    const layout = tables.meshLayout[k], format = g.indexFormat[tables.firstGeometry[k]], stride = strideOf(m.layout);
    const isz = format === INDEX_U32 ? 4 : 2;
    const open = (vertex: boolean, layoutOrFormat: number) => (page: number, size: number): void => {
      const buffer = createBuffer(r.device, mem, `${vertex ? 'vertices' : 'indices'}.page${page}.${layoutOrFormat}`, size,
        (vertex ? GPUBufferUsage.VERTEX : GPUBufferUsage.INDEX) | GPUBufferUsage.COPY_DST);
      opened.push({ vertex, slot: page * 2 + layoutOrFormat, buffer });
    };
    const vertex = allocateRange(vertexPools[layout], m.vertices.byteLength, open(true, layout));
    const index = allocateRange(indexPools[format], m.indices.byteLength, open(false, format));
    ranges.push({ vertex, index });
    const pageBuffer = (isVertex: boolean, slot: number): GPUBuffer => {
      const own = opened.find((o) => o.vertex === isVertex && o.slot === slot)?.buffer;
      const page0 = isVertex ? scene.arena.vertexBuffers[slot] : scene.arena.indexBuffers[slot];
      const later = isVertex ? edits.vertexPages[slot] : edits.indexPages[slot];
      return (own ?? (slot < 2 ? page0 : later)) ?? fail(`scene edit: page slot ${slot} has no buffer`);
    };
    r.device.queue.writeBuffer(pageBuffer(true, vertex.page * 2 + layout), vertex.offset, m.vertices as Uint8Array<ArrayBuffer>);
    // Index writes are whole words: a uint16 mesh with an odd count is padded.
    const indices = m.indices.byteLength % 4 === 0 ? m.indices : Uint8Array.from({ length: index.size }, (_, i) => m.indices[i] ?? 0);
    r.device.queue.writeBuffer(pageBuffer(false, index.page * 2 + format), index.offset, indices as Uint8Array<ArrayBuffer>);
    // The rows of the mesh, moved from the arena of the added meshes alone to its ranges.
    const firstRow = tables.firstGeometry[k], baseFrom = tables.firstVertex[k], indexFrom = g.firstIndex[firstRow] - m.submeshes[0].firstIndex;
    for (let row = firstRow; row < firstRow + tables.submeshCount[k]; row++) {
      g.baseVertex[row] += vertex.offset / stride - baseFrom;
      g.firstIndex[row] += index.offset / isz - indexFrom;
      g.vertexSlot[row] = vertex.page * 2 + layout;
      g.indexSlot[row] = index.page * 2 + format;
    }
    tables.firstVertex[k] = vertex.offset / stride;
  });
  return { first, descs, tables, ranges, vertexPools, indexPools, opened, emptied, ...arenaAfter(scene, tables, opened, emptied) };
}

/** The scene's arena with `t` (the added meshes' tables, moved to their ranges) joined on, and its page arrays after. */
function arenaAfter(
  scene: RenderScene, t: MeshArena<never> | null, opened: PreparedMeshes['opened'], emptied: PreparedMeshes['emptied'],
): Pick<PreparedMeshes, 'arena' | 'vertexPages' | 'indexPages'> {
  const edits = scene.edits!, vertexPages = [...edits.vertexPages], indexPages = [...edits.indexPages];
  for (const o of opened) (o.vertex ? vertexPages : indexPages)[o.slot] = o.buffer;
  for (const e of emptied) (e.vertex ? vertexPages : indexPages)[e.slot] = null;
  const live = scene.arena;
  if (t === null) return { arena: live, vertexPages, indexPages };
  const g = live.geometry, rows = g.count, base = live.submeshCount.length, tg = t.geometry;
  const geometry = { ...g } as Mutable<GeometryTable>;
  const gr = geometry as unknown as Record<string, Typed>, tr = tg as unknown as Record<string, Typed>;
  for (const key of ['layout', 'indexFormat', 'firstIndex', 'indexCount', 'baseVertex', 'material', 'features', 'morph', 'vertexSlot', 'indexSlot']) {
    gr[key] = joined(gr[key].subarray(0, rows) as Typed, tr[key].subarray(0, tg.count) as Typed);
  }
  geometry.mesh = joined(g.mesh.subarray(0, rows), Uint32Array.from(tg.mesh.subarray(0, tg.count), (k) => base + k));
  geometry.count = rows + tg.count;
  const arena = { ...live, geometry } as Mutable<MeshArena<GPUBuffer>>;
  arena.firstGeometry = joined(live.firstGeometry, t.firstGeometry.map((f) => f + rows));
  arena.twinGeometry = joined(live.twinGeometry, t.twinGeometry);
  const ar = arena as unknown as Record<string, Typed>, lr = live as unknown as Record<string, Typed>, at = t as unknown as Record<string, Typed>;
  for (const key of ARENA_MESH_TABLES) ar[key] = joined(lr[key], at[key]);
  return { arena, vertexPages, indexPages };
}

/** The arena's per-mesh tables an edit joins on (besides firstGeometry and twinGeometry). */
const ARENA_MESH_TABLES = ['submeshCount', 'meshInfo', 'bounds', 'aabbs', 'firstVertex', 'uploaded', 'cullRadius', 'meshLayout'] as const;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Typed = Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array;

/** `a` and then `b`, in a new array of `a`'s kind. */
function joined<T extends Typed>(a: T, b: T): T {
  const out = new (a.constructor as new (n: number) => T)(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** Appends the prepared meshes to the scene's arena, in place, and hands every DrawResources the page buffers. */
function publishMeshes(scene: RenderScene, m: PreparedMeshes): void {
  const edits = scene.edits;
  if (edits === null) return;
  edits.vertexPools.splice(0, edits.vertexPools.length, ...m.vertexPools);
  edits.indexPools.splice(0, edits.indexPools.length, ...m.indexPools);
  for (const e of m.emptied) release(scene.mem, (e.vertex ? edits.vertexPages : edits.indexPages)[e.slot] ?? null);
  // The page arrays as the prepare left them, in the arrays every DrawResources holds.
  edits.vertexPages.splice(0, edits.vertexPages.length, ...m.vertexPages);
  edits.indexPages.splice(0, edits.indexPages.length, ...m.indexPages);
  const t = m.tables;
  if (t !== null) {
    // The prepared arena's arrays, installed in place: everything that holds the arena or its geometry table reads them.
    const a = scene.arena as Mutable<MeshArena<GPUBuffer>>, base = a.submeshCount.length;
    Object.assign(a.geometry, m.arena.geometry);
    a.firstGeometry = m.arena.firstGeometry;
    a.twinGeometry = m.arena.twinGeometry;
    const ar = a as unknown as Record<string, Typed>, vr = m.arena as unknown as Record<string, Typed>;
    for (const key of ARENA_MESH_TABLES) ar[key] = vr[key];
    m.descs.forEach((desc, k) => {
      const content = m.first + k;
      edits.meshArena[content] = base + k;
      edits.meshes[content] = desc;
      edits.meshRanges[content] = m.ranges[k];
      if (!edits.meshNames.has(desc.name)) edits.meshNames.set(desc.name, content);
    });
  }
  // Every DrawResources of the scene draws from the same page arrays.
  const holders = [scene.dynamicResources, scene.world.resources, ...scene.shadows.resources] as { vertexPages?: unknown; indexPages?: unknown }[];
  for (const h of holders) { h.vertexPages = edits.vertexPages; h.indexPages = edits.indexPages; }
}

interface PreparedMaterials {
  readonly indices: readonly number[];
  readonly descs: readonly ResolvedMaterial[];
  /** The tables of every material slot up to the last one added, this edit's included, and their count. */
  readonly tables: MaterialTables;
  readonly n: number;
  /** Per added material, its full key. */
  readonly fullKeys: readonly string[];
  /** Groups made for full keys the set lacked, in the order they take their indices. */
  readonly groups: readonly { readonly fullKey: string; readonly key: string; readonly group: GPUBindGroup; readonly plain: GPUBindGroup }[];
}

/** The scene's materials with the plan's added ones, as tables over every slot (CPU), and the groups their new keys need. */
async function prepareMaterials(
  r: Renderer, scene: RenderScene, plan: EditPlan,
  added: readonly { readonly index: number; readonly texture: GPUTexture; readonly desc: ResolvedTexture }[],
): Promise<PreparedMaterials | null> {
  const { first, descs } = plan.addMaterials;
  if (descs.length === 0) return null;
  const edits = scene.edits ?? fail('scene edit: the scene keeps no build state (not created with SceneOptions.editable)');
  const set = scene.materials;
  const resolved = descs.map((d, k) => resolveMaterial(d, first + k));
  const n = Math.max(edits.materials.length, first + descs.length);
  if (n > set.count) fail(`scene edit: the scene's materials are full (${set.count}); growing their table is not applied yet`);
  // Every slot up to the last: the scene's materials, this edit's, and the default for a slot no live material holds.
  const all = Array.from({ length: n }, (_, i) => edits.materials[i] ?? resolveMaterial({}, i));
  resolved.forEach((m, k) => { all[first + k] = m; });
  const textures: (GPUTexture | undefined)[] = [...scene.textures];
  for (const { index, texture } of added) textures[index] = texture;
  const textureDescs: (ResolvedTexture | undefined)[] = [...edits.textures];
  for (const { index, desc } of added) textureDescs[index] = desc;
  const tables = buildResolvedMaterialTables(all, textures.length, edits.fogSpace, edits.glassFallback, edits.needsSecondary, edits.hooks);
  // The others draw as they did: their words, classes and the scene's parameter regions stay.
  const regions = tables.data.length / (MATERIAL_FLOATS * n), setRegions = set.data.length / (MATERIAL_FLOATS * set.count);
  const separateShadow = set.shadowBindGroups !== set.bindGroups;
  for (const [k, m] of resolved.entries()) {
    const i = first + k, why = (tables.featuresOf[i] & FEATURE_GLASS) !== 0 ? 'is glass, whose per-material state an edit does not extend yet'
      : tables.hookOf[i] !== 0 ? 'names a hook'
        : regions !== setRegions || tables.specular !== separateShadow ? 'needs parameter regions or shadow groups the scene was built without' : null;
    if (why !== null) fail(`scene edit: material ${i} (${m.name}) ${why}; add it at createScene`);
  }
  for (let i = 0; i < edits.materials.length; i++) {
    if (edits.materials[i] === undefined) continue;
    if (tables.featuresOf[i] !== set.featuresOf[i] || tables.alphaOf[i] !== set.alphaOf[i]) {
      fail(`scene edit: adding materials ${first} to ${first + descs.length - 1} would change how material ${i} (${set.names[i]}) draws; add them at createScene`);
    }
  }
  // The forward variants the added materials can draw with, compiled as load work.
  // By mesh index, as the twins are (meshes are not released by edits yet, so there are no holes).
  const meshes = edits.meshes.map((m, i) => m ?? fail(`scene edit: mesh ${i} was released, which this backend does not apply yet`));
  const variants = forwardVariantsFor({ meshes, materials: resolved }, r.forward, edits.fogSpace, edits.twins, edits.glassFallback);
  beginLoad(r.cache);
  try {
    await ensureForwardVariants(r.forward, variants);
  } finally {
    endLoad(r.cache);
  }
  if (r.shadowPipelines !== null) fillShadowDepth(r.shadowPipelines);
  const ctx: MaterialGroupContext = {
    device: r.device, layout: r.forward.materialLayout, defaults: r.defaults, params: set.params, textures, textureDescs,
    featureLayout: (f) => materialLayoutFor(r.forward, f),
  };
  const keys = set.keys ?? fail('scene edit: the material set keeps no keys');
  const plain = new Map(set.plainGroups ?? []);
  const fresh = new Set<string>(), fullKeys: string[] = [], groups: { fullKey: string; key: string; group: GPUBindGroup; plain: GPUBindGroup }[] = [];
  for (const [k, m] of resolved.entries()) {
    const i = first + k;
    const hookGroup = materialHookGroup(m, edits.hooks);
    const [key, fullKey] = materialGroupKeys(m, i, tables, materialSamplerState(m), hookGroup);
    fullKeys.push(fullKey);
    if (keys.has(fullKey) || fresh.has(fullKey)) continue;
    fresh.add(fullKey);
    const made = makeMaterialGroup(ctx, m, i, tables.featuresOf[i], key, plain, set.bindGroups.length + groups.length, hookGroup);
    groups.push({ fullKey, key, group: made.group, plain: made.plain });
  }
  return { indices: resolved.map((_, k) => first + k), descs: resolved, tables, n, fullKeys, groups };
}

/** The load phase: uploads what `plan` adds. Rejects after freeing what it made. */
export async function prepareSceneEdit(r: Renderer, scene: RenderScene, plan: EditPlan): Promise<WebGpuPreparedEdit> {
  checkApplied(plan, WEBGPU_EDIT_FIELDS, 'WebGPU');
  const mem = createMemory(scene.mem);
  try {
    const added = addedTextures(plan);
    const made = added.descs.length > 0 ? await uploadTextures(r.device, mem, r.mips, added.descs, r.knobs.textureMaxSize) : [];
    let uploadBytes = 0;
    for (const t of made) uploadBytes += uploadedTextureBytes(t.format, t.width, t.height, t.mipLevelCount);
    const textures = made.map((texture, k) => ({ index: added.indices[k], texture, desc: added.descs[k] }));
    const materials = await prepareMaterials(r, scene, plan, textures);
    // The added materials' blocks, which the next frame's upload writes (uploadMaterialParams).
    if (materials !== null) uploadBytes += materials.indices.length * (materials.tables.data.length / materials.n) * 4;
    const meshes = await prepareMeshes(r, scene, plan, mem, materials);
    for (const m of meshes.descs) uploadBytes += m.vertices.byteLength + m.indices.byteLength;
    return { uploadBytes, mem, textures, materials, meshes };
  } catch (e) {
    releaseScope(mem);
    throw e;
  }
}

/** Installs a prepared edit between frames. Synchronous; does not fail. */
export function publishSceneEdit(scene: RenderScene, prepared: WebGpuPreparedEdit, plan: EditPlan): void {
  adoptScope(scene.mem, prepared.mem);
  const edits = scene.edits;
  for (const { index, texture, desc } of prepared.textures) {
    scene.textures[index] = texture;
    if (edits !== null) edits.textures[index] = desc;
  }
  for (const index of plan.release.textures) {
    const texture = scene.textures[index];
    if (texture === undefined) continue;
    // The last submitted frame may still sample it: WebGPU frees it once that work completes.
    release(scene.mem, texture);
    delete scene.textures[index];
    if (edits !== null) delete edits.textures[index];
  }
  const m = prepared.materials;
  if (m !== null) {
    const set = scene.materials, keys = set.keys!, separateShadow = set.shadowBindGroups !== set.bindGroups;
    for (const g of m.groups) {
      keys.set(g.fullKey, set.bindGroups.length);
      set.bindGroups.push(g.group);
      if (separateShadow) set.shadowBindGroups.push(g.plain);
      set.plainGroups?.set(g.key, g.plain);
    }
    writeMaterialSlots(set, m.tables, m.n, m.indices);
    m.indices.forEach((i, k) => {
      set.bindGroupOf[i] = keys.get(m.fullKeys[k])!;
      if (edits !== null) edits.materials[i] = m.descs[k];
    });
  }
  // A released material is one nothing draws with any more: its slot stays, unused (never reused: indices are not).
  if (edits !== null) for (const index of plan.release.materials) delete edits.materials[index];
  publishMeshes(scene, prepared.meshes);
  // A released mesh is one nothing draws or spawns any more: its rows stay, its content index leaves the scene.
  if (edits !== null) {
    for (const index of plan.release.meshes) {
      const a = edits.meshArena[index];
      if (a >= 0) scene.arena.uploaded[a] = 0;
      edits.meshArena[index] = -1;
      delete edits.meshes[index];
      delete edits.meshRanges[index];
      for (const [name, i] of edits.meshNames) if (i === index) edits.meshNames.delete(name);
    }
  }
}

/** Frees a prepared edit that will not publish; safe after the scene was released. */
export function discardSceneEdit(prepared: WebGpuPreparedEdit): void {
  releaseScope(prepared.mem);
}
