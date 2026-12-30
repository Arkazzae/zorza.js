// The WebGPU side of scene edits (RFC 22). prepareEdit makes, in a child scope of the scene's, what a plan adds, and
// changes nothing that draws; publishEdit installs it between frames and frees what the plan releases; discardEdit
// frees a prepared edit that will not publish. What this backend applies so far is WEBGPU_EDIT_FIELDS; prepareEdit
// refuses a plan with any other field, by name, before any GPU work (edit-apply.ts).
//
// Textures: an added texture is decoded and uploaded with its mips while frames go on (texture-upload.ts, as
// createScene does); nothing draws it until a material does, so publishing it only puts it at its index. A released
// texture is one nothing refers to any more (the edit ledger's guarantee): it is destroyed at the publish point, and
// its index stays empty (textureSize answers null). A replaced texture is uploaded as an added one is and put at its
// index at the publish point, the old one freed; every group a live material draws with is made again on the textures
// as the edit leaves them, under the same index, and every chunk recorded again (edit-grow.ts, as a growing set does).
//
// Materials: an editable scene's material set has room for more (renderer.ts EDITABLE_MATERIALS). An added material
// takes a slot within that room, one a released material gave back first (content indices are never reused, slots
// are: SceneCore.materialSlot maps one to the other, and every material index the renderer holds is a slot, so a plan's
// meshes and statics are translated once, here). Prepare builds the tables of the scene's materials with it (CPU),
// refuses one that would change how the scene's other materials draw, makes a bind group only for a full key the set
// lacks (on the set's parameter buffer, with this edit's textures; at the index of a group no live material uses, else
// after the last), and compiles the forward variants it can draw with inside the load mark. Publish writes its slot's
// blocks and entries (writeMaterialSlots) and puts the new groups at their indices; no block of another material moves
// and no bundle is recorded again. A released material's slot, and its group once no live material draws with it, are
// free for the edits after it. An edit whose live materials need more slots than the set has grows it (edit-grow.ts).
// A material may name any hook the scene registered (renderer.ts made room for them all: parameters, bounds, streams);
// its forward, shadow and motion variants compile in prepare, and bindLiveHooks (hook-streams.ts) settles at publish
// whether the shadow cache can stay.

export { initSceneEdits } from './edit-build.ts';

import type { MeshNames } from './dynamic-draws.ts';
import { createEditSlicer, frameYield } from './edit-slice.ts';
import { leaveSceneLine, prepareInLine } from './scene-line.ts';
import { adoptScope, createMemory, release, releaseScope, type GpuMemory } from '../gpu/resources.ts';
import { clonePool, copyArenaFree, freeRange, refill, type ArenaFree, type ArenaRange } from './arena-pages.ts';
import { buildMeshArena, type MeshArena } from './meshes.ts';
import { KEY_BIND_GROUP_BITS, KEY_GEOMETRY_BITS } from './sort.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { PreparedEdit } from './backend.ts';
import { addedTextures, changesCuts, checkApplied, uploadedTextureBytes, writeMaterialSlots, type EditField } from './edit-apply.ts';
import { fail } from '../core/assert.ts';
import { placeMeshBytes, prepareStatics, publishStatics, type PreparedStatics } from './edit-statics.ts';
import { freeArenaMesh, markHookRows, MESH_TABLES, moveMeshRows, placeInArena, replaceInArena, type PreparedMeshes } from './edit-arena.ts';
import { forgetMesh, markReplaced, refreshMeshRecords } from './edit-dynamic.ts';
import { prepareVertexUpdates, publishVertexUpdates, type VertexWrite } from './edit-updates.ts';
import { prepareTextureWrites, writeRectangles, type PreparedWrites } from './edit-writes.ts';
import { encodeChunksAgain, growMaterialGroups, grownCount, publishGrowth, widenedTables, type GrownMaterials, type RegrownChunk } from './edit-grow.ts';
import { beginLoad, endLoad } from '../gpu/pipeline-cache.ts';
import { resolveMaterial, resolveTexture, type ResolvedMaterial, type ResolvedTexture } from './content-defaults.ts';
import { CLEARCOAT_TEXTURES, FRAME_GROUP, MATERIAL_GROUP, SPECULAR_TEXTURES } from './bindings.ts';
import { FRAME_VOLUME_FADE } from './forward-frame.ts';
import { ensureForwardVariants, materialLayoutFor } from './forward-pipelines.ts';
import { forwardVariantsFor } from './forward-variants.ts';
import type { Pairs, Kinds } from './material-pairs.ts';
import { MATERIAL_FLOATS } from './material-layout.ts';
import {
  buildResolvedMaterialTables, declaresStates, FEATURE_GLASS, materialGroupKeys, materialHookGroup, materialHookTextures, materialSamplerState, optional,
  maskTextures, type MaterialSet, type MaterialTables,
} from './materials.ts';
import { makeMaterialGroup, type MaterialGroupContext } from './materials-webgpu.ts';
import { ensureShadowHook, fillShadowDepth } from './shadow-pipelines.ts';
import type { Renderer, RenderScene, SceneEdits } from './renderer.ts';
import { uploadTextures } from './texture-upload.ts';
import { bindLiveHooks, checkHookedPlacement, checkHookTextureBudget, gpuStockTextures } from './hook-streams.ts';
import type { HookDef } from './hook-core.ts';
import { prepareHookStreams, publishHookStreams, releasePageStreams } from './edit-hook-streams.ts';
import { checkImpostorEdit } from './impostor-checks.ts';
import { loadCoatText } from '../../shaders/forward.wgsl.ts';
import { declaresLobes, fitStateMaps, gpuTextures, loadGpuLobes, openGpuStates } from './lobes.ts';
import { declaresCoat } from './materials.ts';
import { checkHeldTextureEdit, checkViewTargetEdit, editedStaticTargets, noteEditedStatics, noteEditedTargets } from './view-edits.ts';

/** The plan fields the WebGPU backend applies (RFC 22's table). */
export const WEBGPU_EDIT_FIELDS: readonly EditField[] = [
  'addTextures', 'replaceTextures', 'release.textures', 'writeTextures', 'addMaterials', 'release.materials', 'addMeshes', 'replaceMeshes', 'release.meshes', 'updateMeshes',
  'addStatics', 'removeStatics',
];

export interface WebGpuPreparedEdit extends PreparedEdit {
  /** The pairs the edit compiled for (SceneOptions.materialPairs), counted at its publish. */
  readonly pairs: Kinds | null;
  /** What the edit made: a child scope of the scene's, adopted by the scene's when the edit publishes. */
  readonly mem: GpuMemory;
  /** The added and replaced textures, at their content indices, with their descriptions. */
  readonly textures: readonly { readonly index: number; readonly texture: GPUTexture; readonly desc: ResolvedTexture }[];
  /** The added materials: their slots and the tables they were built in, and the groups of their new keys. */
  readonly materials: PreparedMaterials | null;
  /** The added meshes, written into the arena's pages, and the pools as they leave them. */
  readonly meshes: PreparedMeshes;
  /** The chunks the statics touch, recorded again (edit-statics.ts), or null. */
  readonly statics: PreparedStatics | null;
  /** The view targets' visibility bits the added statics give (view-edits.ts), or null. */
  readonly targetBits: Uint32Array | null;
  /** When the materials grow, every other chunk's bundles recorded again with their groups (edit-grow.ts). */
  readonly regrown: readonly RegrownChunk[];
  /** The writes of the plan's vertex updates (edit-updates.ts), made at the publish point. */
  readonly updates: readonly VertexWrite[];
  /** The rectangles written to live editable textures at the publish point, and the mip texels they refresh (edit-writes.ts). */
  readonly writes: PreparedWrites;
}

/**
 * The meshes `plan` adds, each written into a vertex range and an index range of the arena's pages (arena-pages.ts),
 * and the ranges of the added meshes it releases or replaces held for the publish point. Writes go to ranges no frame
 * draws from; a page a range needs is made in `mem`.
 */
async function prepareMeshes(
  r: Renderer, scene: RenderScene, plan: EditPlan, mem: GpuMemory, materials: PreparedMaterials | null, contentOf: (slot: number) => number,
): Promise<PreparedMeshes> {
  const edits = scene.edits;
  const { first, descs } = plan.addMeshes;
  const vertexPools = edits === null ? [] : edits.vertexPools.map(clonePool), indexPools = edits === null ? [] : edits.indexPools.map(clonePool);
  const opened: { vertex: boolean; slot: number; buffer: GPUBuffer }[] = [], held: PreparedMeshes['held'][number][] = [];
  const ranges: { vertex: ArenaRange; index: ArenaRange }[] = [];
  const streams = prepareHookStreams(scene.dynamicResources.hookStreams), late: PreparedMeshes['late'] = [];
  if (edits === null) {
    return {
      first, descs, tables: null, ranges, vertexPools, indexPools, opened, held, arena: scene.arena, vertexPages: [], indexPages: [], indices: [],
      free: { meshes: [], rows: [] }, replaced: [], replacedMarks: null, streams, late,
    };
  }
  const free = copyArenaFree(edits.arenaFree);
  for (const index of plan.release.meshes) {
    const at = edits.meshRanges[index];
    // A mesh of the build keeps its bytes in page 0, which never shrinks, unless an edit uploaded it (uploadLate).
    if (at === undefined) continue;
    const layout = scene.arena.meshLayout[edits.meshArena[index]], format = scene.arena.geometry.indexFormat[scene.arena.firstGeometry[edits.meshArena[index]]];
    // Statics this edit removes may still draw it until it publishes.
    held.push({ vertex: true, pool: layout, range: at.vertex }, { vertex: false, pool: format, range: at.index });
  }
  const pages = { vertexPools, indexPools, opened, vertexPages: [...edits.vertexPages], indexPages: [...edits.indexPages], streams };
  // Replacements: the new bytes in ranges of their own, and the same arena index and rows rewritten (a replacement
  // keeps the submesh count); the ranges of a mesh an edit placed are given back at the publish point (the frames before
  // it draw the old mesh from them), a build mesh's stay in page 0.
  const drawn = scene.arena;
  let base = drawn;
  const replaced: { index: number; arena: number; desc: MeshDesc; ranges: { vertex: ArenaRange; index: ArenaRange } }[] = [];
  const count = materials?.grown?.count ?? scene.materials.count;
  for (const { index, desc } of plan.replaceMeshes) {
    const a = edits.meshArena[index] ?? -1, where = `scene edit: replaceMesh: mesh ${index} (${desc.name})`;
    if (a < 0) fail(`${where} is not in the scene`);
    const why = desc.morph !== undefined || edits.meshes[index]?.morph !== undefined ? 'has morph targets'
      : desc.secondaryUv !== undefined ? 'has a secondary UV set'
        : base.twinGeometry[a] >= 0 && !(edits.meshes[index]?.clusterStream && desc.clusterStream) ? 'has stretch twins (SceneOptions.stretch)' : null;
    if (why !== null) fail(`${where} ${why}, which an edit does not replace yet; give the scene the mesh at createScene`);
    for (const sm of desc.submeshes) {
      const tables = materials !== null && sm.material < materials.n ? materials.tables : scene.materials;
      const hook = tables.hookOf?.[sm.material] ?? 0;
      if (hook !== 0) checkHookedPlacement(desc, r.forward.hooks.list[hook]!, where, contentOf(sm.material), tables.names[sm.material], !!tables.secondaryOf?.[sm.material]);
    }
    const old = edits.meshRanges[index];
    if (old !== undefined) {
      const layout = base.meshLayout[a], format = base.geometry.indexFormat[base.firstGeometry[a]];
      held.push({ vertex: true, pool: layout, range: old.vertex }, { vertex: false, pool: format, range: old.index });
    }
    const t = buildMeshArena([desc], count).tables;
    const at = placeMeshBytes(r, scene, pages, mem, desc, t.meshLayout[0], t.geometry.indexFormat[t.firstGeometry[0]]);
    moveMeshRows(t, 0, desc, at);
    // The first replacement copies the tables; the later ones write into those copies, which only this prepare holds.
    base = replaceInArena(base, t, a, base !== drawn);
    replaced.push({ index, arena: a, desc, ranges: at });
  }
  // Replacements keep their arena index, so the meshes the scene has now are all the marks need.
  const replacedMarks = markReplaced(replaced, drawn.submeshCount.length);
  if (descs.length === 0) return { first, descs, tables: null, ranges, vertexPools, indexPools, opened, held, free, replaced, replacedMarks, streams, late, ...arenaAfter(scene, base, null, opened, free) };
  descs.forEach((m, k) => {
    const why = m.morph !== undefined ? 'has morph targets' : m.secondaryUv !== undefined ? 'has a secondary UV set' : null;
    if (why !== null) fail(`scene edit: mesh ${first + k} (${m.name}) ${why}, which an edit does not add yet; add it at createScene`);
    // A submesh with a hooked material: the mesh needs what its hook reads, as at createScene.
    for (const sm of m.submeshes) {
      const t = materials !== null && sm.material < materials.n ? materials.tables : scene.materials;
      const hook = t.hookOf?.[sm.material] ?? 0;
      if (hook !== 0) checkHookedPlacement(m, r.forward.hooks.list[hook]!, `scene edit: mesh ${first + k} (${m.name})`, contentOf(sm.material), t.names[sm.material], !!t.secondaryOf?.[sm.material]);
    }
  });
  // Their submeshes name slots of the set as the edit leaves it, grown or not.
  const tables = buildMeshArena(descs, count).tables;
  // The forward variants the scene's materials, and this edit's, draw these meshes with: a mesh of a kind the scene
  // had none of (vertex colours, a skinned layout) needs ones the build did not compile. Load work, inside the mark.
  // Under SceneOptions.materialPairs only the pairs the edit asks for compile, after this (prepareNow).
  const slots = slotMaterials(scene, edits, materials);
  const variants = scene.dynamic.pairs !== null ? []
    : forwardVariantsFor({ meshes: descs, materials: slots.all }, r.forward, edits.fogSpace, undefined, edits.glassFallback, slots.hookOf);
  beginLoad(r.cache);
  try {
    await ensureForwardVariants(r.forward, variants, scene.frameSet);
    plan.cancellation.signal.throwIfAborted();
  } finally {
    endLoad(r.cache);
  }
  if (r.shadowPipelines !== null) fillShadowDepth(r.shadowPipelines);
  descs.forEach((m, k) => {
    const at = placeMeshBytes(r, scene, pages, mem, m, tables.meshLayout[k], tables.geometry.indexFormat[tables.firstGeometry[k]]);
    ranges.push(at);
    moveMeshRows(tables, k, m, at);
  });
  const after = arenaAfter(scene, base, tables, opened, free);
  // The sort keys hold a row in KEY_GEOMETRY_BITS: rows released meshes gave back are taken first.
  const rows = after.arena.geometry.count;
  if (rows > 1 << KEY_GEOMETRY_BITS) fail(`scene edit: ${rows} geometry rows, past the ${1 << KEY_GEOMETRY_BITS} a scene draws`);
  return { first, descs, tables, ranges, vertexPools, indexPools, opened, held, free, replaced, replacedMarks, streams, late, ...after };
}

/**
 * `base` (the scene's arena with this edit's replacements) with `t` (the added meshes' tables, moved to their ranges)
 * placed in it, at entries `free` gives back first (placeInArena), and the page arrays after. No page empties during
 * a prepare (its ranges are held until the publish point), so a page this edit opens takes a slot no live page holds.
 */
function arenaAfter(
  scene: RenderScene, base: MeshArena<GPUBuffer>, t: MeshArena<never> | null, opened: PreparedMeshes['opened'], free: ArenaFree,
): Pick<PreparedMeshes, 'arena' | 'vertexPages' | 'indexPages' | 'indices'> {
  const edits = scene.edits!, vertexPages = [...edits.vertexPages], indexPages = [...edits.indexPages];
  for (const o of opened) (o.vertex ? vertexPages : indexPages)[o.slot] = o.buffer;
  if (t === null) return { arena: base, vertexPages, indexPages, indices: [] };
  return { ...placeInArena(base, t, free), vertexPages, indexPages };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function publishMeshTable<K extends typeof MESH_TABLES[number]>(
  arena: Mutable<MeshArena<GPUBuffer>>, prepared: MeshArena<GPUBuffer>, key: K,
): void {
  arena[key] = prepared[key];
}

/** Appends the prepared meshes to the scene's arena, in place, and hands every DrawResources the page buffers. */
function publishMeshes(scene: RenderScene, m: PreparedMeshes, hooks: readonly (HookDef | null)[]): void {
  const edits = scene.edits;
  if (edits === null) return;
  edits.vertexPools.splice(0, edits.vertexPools.length, ...m.vertexPools);
  edits.indexPools.splice(0, edits.indexPools.length, ...m.indexPools);
  // The page arrays as the prepare left them, in the arrays every DrawResources holds.
  edits.vertexPages.splice(0, edits.vertexPages.length, ...m.vertexPages);
  edits.indexPages.splice(0, edits.indexPages.length, ...m.indexPages);
  publishHookStreams(scene.dynamicResources.hookStreams, m.streams);
  // The ranges it gave back, free from now on: the frames before this point drew from them, the frames after draw what
  // replaces them. A page they leave empty goes; the last submitted frame may still read it, which WebGPU allows.
  for (const h of m.held) {
    if (!freeRange((h.vertex ? edits.vertexPools : edits.indexPools)[h.pool], h.range)) continue;
    const pages = h.vertex ? edits.vertexPages : edits.indexPages, slot = h.range.page * 2 + h.pool;
    release(scene.mem, pages[slot] ?? null);
    pages[slot] = null;
    if (h.vertex) releasePageStreams(scene.mem, scene.dynamicResources.hookStreams, slot);
  }
  const t = m.tables, a = scene.arena as Mutable<MeshArena<GPUBuffer>>, base = a.submeshCount.length;
  refill(edits.arenaFree.meshes, m.free.meshes);
  refill(edits.arenaFree.rows, m.free.rows);
  if (m.arena !== scene.arena) {
    // The prepared arena's arrays (added meshes, a statics edit's merged meshes and late uploads), installed in place:
    // everything that holds the arena or its geometry table reads them.
    Object.assign(a.geometry, m.arena.geometry);
    a.firstGeometry = m.arena.firstGeometry;
    a.twinGeometry = m.arena.twinGeometry;
    for (const key of MESH_TABLES) publishMeshTable(a, m.arena, key);
  }
  if (t !== null) {
    m.descs.forEach((desc, k) => {
      const content = m.first + k, at = m.indices[k];
      edits.meshArena[content] = at;
      // An index a released mesh had: no released instance slot keeps what it held of that mesh.
      if (at < base) forgetMesh(scene.dynamic, at);
      edits.meshes[content] = desc;
      edits.meshRanges[content] = m.ranges[k];
      if (!edits.meshNames.has(desc.name)) edits.meshNames.set(desc.name, content);
      // For a refusal that names the mesh (checkUniformMeshScale).
      ((a.names as MeshNames).added ??= new Map()).set(at, desc.name);
      markHookRows(a, hooks, at, desc);
    });
  }
  for (const l of m.late) {
    // Given back when the mesh is released or replaced, as an added mesh's ranges are.
    edits.meshRanges[l.content] = { ...l.ranges, build: true };
    markHookRows(a, hooks, l.arena, l.desc);
  }
  // A replaced mesh: its description and ranges as the edit leaves them, and what every live instance of it holds of
  // the mesh written again.
  for (const p of m.replaced) {
    edits.meshes[p.index] = p.desc;
    edits.meshRanges[p.index] = p.ranges;
    // A mesh the build merged away has its rows' marks only from here.
    markHookRows(a, hooks, p.arena, p.desc);
  }
  if (m.replacedMarks !== null) refreshMeshRecords(scene.dynamic, a, scene.materials, m.replacedMarks);
  if (m.replaced.length > 0) scene.shadows.staticValid.fill(0);
  // Every DrawResources of the scene draws from the same page arrays.
  const holders = [scene.dynamicResources, scene.world.resources, ...scene.shadows.resources] as { vertexPages?: unknown; indexPages?: unknown }[];
  for (const h of holders) { h.vertexPages = edits.vertexPages; h.indexPages = edits.indexPages; }
}

export interface PreparedMaterials {
  /** Per added material, its slot, and the slots and groups free after the edit took them. */
  readonly indices: readonly number[];
  readonly free: readonly number[];
  readonly freeGroups: readonly number[];
  /** The set grown for them, or null when they fit its room. */
  readonly grown: GrownMaterials | null;
  readonly descs: readonly ResolvedMaterial[];
  /** The tables of every material slot up to the last one added, this edit's included, and their count. */
  readonly tables: MaterialTables;
  readonly n: number;
  /** Per added material, its full key. */
  readonly fullKeys: readonly string[];
  /** Groups made for full keys the set lacked, and the indices they take. */
  readonly groups: readonly { readonly fullKey: string; readonly key: string; readonly index: number; readonly group: GPUBindGroup; readonly plain: GPUBindGroup }[];
}

/**
 * The scene's material set as `m` leaves it, for what the rest of the prepare records (a static of an added material):
 * a copy with the added slots written and the new groups appended at the indices publish gives them. Publish writes the
 * same slots into the scene's set, whose parameter blocks frames go on writing meanwhile.
 */
export function materialsAfter(set: MaterialSet<GPUBuffer, GPUBindGroup>, m: PreparedMaterials | null): MaterialSet<GPUBuffer, GPUBindGroup> {
  if (m === null) return set;
  const grown = m.grown;
  const bindGroups = [...(grown?.bindGroups ?? set.bindGroups)], shadowBindGroups = [...(grown?.shadowBindGroups ?? set.shadowBindGroups)];
  for (const g of m.groups) {
    bindGroups[g.index] = g.group;
    shadowBindGroups[g.index] = g.plain;
  }
  // Its tables: copies, at the grown stride when the set grows.
  const tables = grown !== null ? widenedTables(set, grown.count, grown.regions) : {
    data: set.data.slice(), featuresOf: set.featuresOf.slice(), features2Of: set.features2Of.slice(), bindGroupOf: set.bindGroupOf.slice(), alphaOf: set.alphaOf.slice(),
    doubleSidedOf: set.doubleSidedOf.slice(), uvFold: set.uvFold.slice(), uv: set.uv.slice(), uvBakeOf: set.uvBakeOf.slice(), names: [...set.names],
    animatedOf: set.animatedOf.slice(), unseen: set.unseen.slice(), unseenIdentity: set.unseenIdentity.slice(),
    ...(set.hookOf !== undefined ? { hookOf: set.hookOf.slice() } : {}), ...(set.noCastOf !== undefined ? { noCastOf: set.noCastOf.slice() } : {}),
    ...(set.secondaryOf !== undefined ? { secondaryOf: set.secondaryOf.slice() } : {}), ...(set.hookParamsOf !== undefined ? { hookParamsOf: [...set.hookParamsOf] } : {}),
  };
  const view: MaterialSet<GPUBuffer, GPUBindGroup> = {
    ...set, ...tables, ...(grown !== null ? { params: grown.params, plainGroups: grown.plainGroups } : {}),
    bindGroups, shadowBindGroups, keys: new Map(set.keys), dirtyFirst: 0, dirtyEnd: 0, dirtyMarks: undefined,
  };
  for (const g of m.groups) view.keys!.set(g.fullKey, g.index);
  writeMaterialSlots(view, m.tables, m.n, m.indices);
  m.indices.forEach((i, k) => { view.bindGroupOf[i] = view.keys!.get(m.fullKeys[k])!; });
  return view;
}

/** The scene's materials with the plan's added ones, as tables over every slot (CPU), and the groups their new keys need. */
async function prepareMaterials(
  r: Renderer, scene: RenderScene, plan: EditPlan, mem: GpuMemory,
  added: readonly { readonly index: number; readonly texture: GPUTexture; readonly desc: ResolvedTexture }[],
): Promise<PreparedMaterials | null> {
  const { first, descs } = plan.addMaterials;
  // A replaced texture needs the groups that bind it made again, which this does with or without materials to add.
  if (descs.length === 0 && plan.replaceTextures.length === 0) return null;
  const edits = scene.edits ?? fail('scene edit: the scene keeps no build state (not created with SceneOptions.editable)');
  const set = scene.materials;
  // A lobe material takes what a stage has left of textures, as at createScene.
  // The first material of the process with a map or a state of the states family: its code and texts, as a build loads them.
  const states = descs.some(declaresStates);
  if (states) {
    await openGpuStates();
    plan.cancellation.signal.throwIfAborted();
  }
  // The texts of the first lobe and the first coat too.
  if (declaresLobes({ materials: descs })) await loadGpuLobes();
  if (descs.some(declaresCoat)) await loadCoatText();
  plan.cancellation.signal.throwIfAborted();
  const given = descs.map((d, k) => resolveMaterial(d, first + k));
  const textureCount = Math.max(scene.textures.length, ...added.map((t) => t.index + 1));
  // What a stage has left beside what decals and probes add, for the fits.
  const room = (r.device.limits.maxSampledTexturesPerShaderStage ?? 16) - (scene.extensionTextures?.count ?? 0);
  // The states give up occlusion and bump first, then the lobes their maps.
  let resolved = states
    ? fitStateMaps(given, m => gpuTextures(m, edits.fogSpace, edits.glassFallback, scene.volumes !== undefined), room, first) : given;
  resolved = optional.m?.fitGpu?.(resolved, textureCount, edits.fogSpace, edits.glassFallback, scene.volumes !== undefined, room, first) ?? resolved;
  // Their slots: the lowest a released material gave back, then past the last slot in use.
  const free = [...edits.freeMaterialSlots].sort((a, b) => b - a);
  let next = edits.materials.length;
  const slots = resolved.map(() => free.pop() ?? next++);
  const n = Math.max(edits.materials.length, next);
  // Every slot up to the last: the scene's materials, this edit's, and the default for a slot no live material holds.
  const all = Array.from({ length: n }, (_, i) => edits.materials[i] ?? resolveMaterial({}, i));
  resolved.forEach((m, k) => { all[slots[k]] = m; });
  const textures: (GPUTexture | undefined)[] = [...scene.textures];
  for (const { index, texture } of added) textures[index] = texture;
  const textureDescs: (ResolvedTexture | undefined)[] = [...edits.textures];
  for (const { index, desc } of added) textureDescs[index] = desc;
  const tables = buildResolvedMaterialTables(all, textures.length, edits.fogSpace, edits.glassFallback, edits.needsSecondary, edits.hooks);
  // The others draw as they did: their words and classes stay, and so do the scene's parameter regions. A set without the
  // regions an added material needs grows (each starts at a multiple of the count, so none moves), and one with more
  // keeps them: the scene's last hooked, specular or placed material may have been released.
  const setRegions = set.data.length / (MATERIAL_FLOATS * set.count);
  const regions = Math.max(setRegions, tables.data.length / (MATERIAL_FLOATS * n));
  for (const [k, m] of resolved.entries()) {
    if ((tables.featuresOf[slots[k]] & FEATURE_GLASS) !== 0) fail(`scene edit: material ${first + k} (${m.name}) is glass, whose per-material state an edit does not extend yet; add it at createScene`);
  }
  for (let i = 0; i < edits.materials.length; i++) {
    if (edits.materials[i] === undefined) continue;
    if (tables.featuresOf[i] !== set.featuresOf[i] || tables.features2Of[i] !== set.features2Of[i] || tables.alphaOf[i] !== set.alphaOf[i]) {
      fail(`scene edit: adding materials ${first} to ${first + descs.length - 1} would change how material ${i} (${set.names[i]}) draws; add them at createScene`);
    }
  }
  // The forward variants the added materials can draw with on the live meshes (a released one leaves a hole), with the
  // stretch twins the build marked on its own, compiled as load work.
  const liveMeshes = [...edits.meshes.keys()].filter((i) => edits.meshes[i] !== undefined);
  const meshes = liveMeshes.map((i) => edits.meshes[i]!), twins = liveMeshes.map((i) => edits.twins[i] ?? 0);
  // A hook none of the scene's materials named until now compiles here too, its casters' depth pipelines among them.
  // In a scene a temporal view re-keyed, the added materials showing a view target take the engine's hook too.
  if (scene.unjitter !== undefined) (await import('./view-unjitter.ts')).unjitterAdded(tables, slots, resolved, scene.viewTargets, scene.unjitter);
  const hookOf = slots.map((i) => tables.hookOf[i]), hooks = r.forward.hooks.list;
  scene.extensionTextures?.check(tables, slots, first);
  checkHookTextureBudget(resolved, hookOf, hooks, r.device.limits.maxSampledTexturesPerShaderStage ?? 16,
    gpuStockTextures(FRAME_GROUP, MATERIAL_GROUP, SPECULAR_TEXTURES, CLEARCOAT_TEXTURES, edits.fogSpace, edits.glassFallback, (scene.frameSet & FRAME_VOLUME_FADE) !== 0), first);
  const variants = scene.dynamic.pairs !== null ? []
    : forwardVariantsFor({ meshes, materials: resolved }, r.forward, edits.fogSpace, twins, edits.glassFallback, hookOf);
  const sp = scene.shadows.viewCount > 0 ? r.shadowPipelines : null, stretched = twins.some((t) => t !== 0);
  beginLoad(r.cache);
  try {
    const jobs: (Promise<unknown> | undefined)[] = [ensureForwardVariants(r.forward, variants, scene.frameSet)];
    if (sp !== null) for (const id of new Set(hookOf)) if (id !== 0 && hooks[id]!.castShadows) jobs.push(ensureShadowHook(sp, hooks[id]!, stretched));
    // A vertex hook's movers, and those of a render state the page had not met.
    // An upscaler makes its mark pass for the first reactive material here, not at the frame that draws it.
    const marked = plan.addMaterials.descs.some((d) => d.reactive);
    if (marked || states || hookOf.some((id) => id !== 0 && hooks[id]!.vertex)) jobs.push(r.post.taa?.forScene(scene, marked));
    await Promise.all(jobs);
    plan.cancellation.signal.throwIfAborted();
  } finally {
    endLoad(r.cache);
  }
  if (r.shadowPipelines !== null) fillShadowDepth(r.shadowPipelines);
  const base: Omit<MaterialGroupContext, 'params'> = {
    device: r.device, layout: r.forward.materialLayout, defaults: r.defaults, textures, textureDescs,
    featureLayout: (f) => materialLayoutFor(r.forward, f),
  };
  // Past the set's room: a grown one, every group its live materials draw with made again on its buffer.
  const live = edits.materials.flatMap((m, s) => (m === undefined ? [] : [s]));
  const grown = n > set.count || regions > setRegions || plan.replaceTextures.length > 0
    ? growMaterialGroups(r, scene, mem, n > set.count ? grownCount(set.count, n) : set.count, regions, tables, live, base) : null;
  const ctx: MaterialGroupContext = { ...base, params: grown?.params ?? set.params };
  const keys = set.keys ?? fail('scene edit: the material set keeps no keys');
  const plain = grown?.plainGroups ?? new Map(set.plainGroups ?? []);
  const fresh = new Set<string>(), fullKeys: string[] = [], groups: { fullKey: string; key: string; index: number; group: GPUBindGroup; plain: GPUBindGroup }[] = [];
  // Their indices: the lowest group no live material uses, then past the last.
  const freeGroups = [...edits.freeGroups].sort((a, b) => b - a);
  let nextGroup = set.bindGroups.length;
  for (const [k, m] of resolved.entries()) {
    const i = slots[k];
    const hookGroup = materialHookGroup(m, edits.hooks), hookTextures = materialHookTextures(m, edits.hooks);
    const [key, fullKey] = materialGroupKeys(m, i, tables, materialSamplerState(m), hookGroup, hookTextures);
    fullKeys.push(fullKey);
    if (keys.has(fullKey) || fresh.has(fullKey)) continue;
    fresh.add(fullKey);
    const index = freeGroups.pop() ?? nextGroup++;
    const made = makeMaterialGroup(ctx, m, i, tables.featuresOf[i], key, plain, index, hookGroup, hookTextures);
    groups.push({ fullKey, key, index, group: made.group, plain: made.plain });
  }
  // The sort keys hold a group's index in KEY_BIND_GROUP_BITS.
  if (nextGroup > 1 << KEY_BIND_GROUP_BITS) fail(`scene edit: the live materials would need more than the ${1 << KEY_BIND_GROUP_BITS} texture sets a scene draws`);
  return { indices: slots, free, freeGroups, grown, descs: resolved, tables, n, fullKeys, groups };
}

/**
 * Every material slot and its hook as the edit leaves them. A slot this edit gives a material has that one's hook, not
 * the one a released material had there, and a slot no live material holds has none. The others keep the set's, which
 * names the engine's unjitter hook for a material the scene's descriptions give none (view-unjitter.ts).
 */
function slotMaterials(scene: RenderScene, edits: SceneEdits, materials: PreparedMaterials | null) {
  const all = Array.from({ length: materials?.n ?? edits.materials.length }, (_, i) => edits.materials[i] ?? resolveMaterial({}, i));
  materials?.descs.forEach((m, k) => { all[materials.indices[k]] = m; });
  const hooks = scene.materials.hookOf;
  const hookOf = hooks === undefined ? undefined
    : Uint8Array.from(all, (_, i) => (materials?.indices.includes(i) ? materials.tables.hookOf[i] : edits.materials[i] !== undefined ? hooks[i] : 0));
  return { all, hookOf };
}

/** SceneOptions.materialPairs: compiles the programs the pairs `plan` asks for need, and returns them for the publish. */
async function preparePairs(r: Renderer, scene: RenderScene, plan: EditPlan, materials: PreparedMaterials | null): Promise<Kinds | null> {
  const pairs = scene.dynamic.pairs as Pairs | null, edits = scene.edits;
  if (pairs === null || edits === null) return null;
  pairs.ids = edits;
  const { first } = plan.addMeshes, firstMaterial = plan.addMaterials.first;
  const meshAt = (i: number): MeshDesc => plan.addMeshes.descs[i - first] ?? edits.meshes[i]!;
  const asked = pairs.ofEdit(plan, meshAt, (i) => !!edits.twins[i],
    (c) => materials?.indices[c - firstMaterial] ?? edits.materialSlot[c]!);
  const { all, hookOf } = slotMaterials(scene, edits, materials);
  const variants = forwardVariantsFor({ meshes: [], materials: all }, r.forward, edits.fogSpace, undefined, edits.glassFallback, hookOf, undefined, asked);
  beginLoad(r.cache);
  try {
    await ensureForwardVariants(r.forward, variants, scene.frameSet);
    plan.cancellation.signal.throwIfAborted();
  } finally {
    endLoad(r.cache);
  }
  // A new word needs its casters' depth pipelines, as on the other paths that compile.
  if (r.shadowPipelines !== null) fillShadowDepth(r.shadowPipelines);
  return asked;
}

/** The meshes by content index as `plan` (materials in slots) leaves them. */
function plannedMeshes(edits: SceneEdits, plan: EditPlan): (MeshDesc | undefined)[] {
  const out: (MeshDesc | undefined)[] = [...edits.meshes];
  plan.addMeshes.descs.forEach((d, k) => { out[plan.addMeshes.first + k] = d; });
  return out;
}

/**
 * `plan` with the material indices of its meshes' submeshes and its statics' overrides turned into slots: the scene's
 * (SceneEdits.materialSlot) and those `m` gives the materials it adds. The rest of the prepare reads slots only.
 */
function inSlots(plan: EditPlan, edits: SceneEdits, m: PreparedMaterials | null): EditPlan {
  const first = plan.addMaterials.first, added = m === null ? 0 : m.indices.length;
  const slot = (c: number, what: string): number => {
    const i = c >= first && c < first + added ? m!.indices[c - first] : (edits.materialSlot[c] ?? -1);
    return i >= 0 ? i : fail(`scene edit: ${what} names material ${c}, which is not in the scene`);
  };
  const meshes = plan.addMeshes.descs.map((d, k) => {
    const at = d.submeshes.map((sm) => slot(sm.material, `mesh ${plan.addMeshes.first + k}`));
    return at.every((i, j) => i === d.submeshes[j].material) ? d : { ...d, submeshes: d.submeshes.map((sm, j) => ({ ...sm, material: at[j] })) };
  });
  const replaceMeshes = plan.replaceMeshes.map((u) => ({
    index: u.index, desc: { ...u.desc, submeshes: u.desc.submeshes.map((sm) => ({ ...sm, material: slot(sm.material, `mesh ${u.index}`) })) },
  }));
  const statics = plan.addStatics.descs.map((d, k) => (d.materials === undefined ? d
    : { ...d, materials: d.materials.map((c) => slot(c, `static ${plan.addStatics.first + k}`)) }));
  return { ...plan, addMeshes: { ...plan.addMeshes, descs: meshes }, replaceMeshes, addStatics: { ...plan.addStatics, descs: statics } };
}

/** The content index of the material at slot `slot` as `plan` leaves the scene, for messages. */
function contentMaterial(scene: RenderScene, plan: EditPlan, m: PreparedMaterials | null): (slot: number) => number {
  return (slot) => {
    const k = m === null ? -1 : m.indices.indexOf(slot);
    return k >= 0 ? plan.addMaterials.first + k : (scene.edits?.materialSlot.indexOf(slot) ?? slot);
  };
}

/**
 * The load phase: uploads what `plan` adds. Rejects after freeing what it made. One load of a scene runs at a time
 * (scene-line.ts): an edit aborted while it prepares is discarded only when its prepare settles, and the queue moves on
 * at once, so the next prepare waits for it there. Both write into ranges the scene's pools hold free, and the one still
 * running could otherwise write into a range the next one took, and published by then.
 */
export function prepareSceneEdit(r: Renderer, scene: RenderScene, plan: EditPlan): Promise<WebGpuPreparedEdit> {
  return prepareInLine(scene, () => prepareNow(r, scene, plan));
}

async function prepareNow(r: Renderer, scene: RenderScene, plan: EditPlan): Promise<WebGpuPreparedEdit> {
  const { signal } = plan.cancellation;
  signal.throwIfAborted();
  checkApplied(plan, WEBGPU_EDIT_FIELDS, 'WebGPU');
  // An impostor it adds draws only on an impostor quad, as at createScene (impostor-checks.ts).
  if (scene.edits != null) {
    checkImpostorEdit(plan, scene.edits.meshes, scene.edits.materials);
    // It keeps the scene's view targets as its build recorded them (view-edits.ts).
    checkViewTargetEdit(plan, new Set(scene.viewTargets.map((t) => t.index)));
    checkHeldTextureEdit(plan, scene.textures, scene.edits.textures);
  }
  const mem = createMemory(scene.mem);
  try {
    // The vertex updates' writes, found first: an update this backend cannot apply fails before any GPU work.
    const updates = prepareVertexUpdates(r, scene, plan);
    // The textures it adds and those it replaces, uploaded alike: a replacement is a new texture at its index.
    const fresh = addedTextures(plan);
    const added = {
      indices: [...fresh.indices, ...plan.replaceTextures.map((t) => t.index)],
      descs: [...fresh.descs, ...plan.replaceTextures.map((t) => resolveTexture(t.desc, t.index))],
    };
    const made = added.descs.length > 0 ? await uploadTextures(r.device, mem, r.mips, added.descs, r.knobs.textureMaxSize) : [];
    signal.throwIfAborted();
    let uploadBytes = updates.bytes;
    for (const t of made) uploadBytes += uploadedTextureBytes(t, t.format, t.width, t.height);
    const textures = made.map((texture, k) => ({ index: added.indices[k], texture, desc: added.descs[k] }));
    // The rectangles written to editable textures: to one this edit adds, now; to a live one, at the publish point.
    const writes = prepareTextureWrites(r, scene, plan, textures);
    uploadBytes += writes.bytes;
    const materials = await prepareMaterials(r, scene, plan, mem, textures);
    signal.throwIfAborted();
    // The added materials' blocks, or the whole grown buffer, which the next frame's upload writes (uploadMaterialParams).
    if (materials !== null) {
      const grownBuffer = materials.grown !== null && materials.grown.params !== scene.materials.params;
      uploadBytes += grownBuffer ? materials.grown!.params.size : materials.indices.length * (materials.tables.data.length / materials.n) * 4;
    }
    const slotted = scene.edits === null ? plan : inSlots(plan, scene.edits, materials);
    const contentOf = contentMaterial(scene, plan, materials);
    const meshes = await prepareMeshes(r, scene, slotted, mem, materials, contentOf);
    signal.throwIfAborted();
    const pairs = await preparePairs(r, scene, plan, materials);
    // The CPU work from here in slices of plan.budgetMs between frames (edit-slice.ts): statics planned and recorded
    // chunk by chunk, chunks recorded again. Its first slice starts now, after the loading above (textures decoded and
    // uploaded, pipelines compiled, added meshes written), which awaits the GPU and the network and is not timed: a
    // slice is what the prepare ran without yielding, and EditReport.longestSliceMs says so.
    const slicer = createEditSlicer(plan.budgetMs, undefined, frameYield(plan.nextFrame, signal, plan.noLoop), signal);
    for (const m of [...meshes.descs, ...meshes.replaced.map((p) => p.desc)]) uploadBytes += m.vertices.byteLength + m.indices.byteLength;
    const written = new Set(mem.owned.keys());
    const view = materialsAfter(scene.materials, materials);
    const addedMaterials = new Map(materials?.indices.map((slot, k) => [slot, materials.descs[k]]));
    const statics = await prepareStatics(r, scene, slotted, mem, meshes, view, contentOf, slicer, addedMaterials);
    signal.throwIfAborted();
    // What the statics wrote: the buffers of the chunks they recorded again (made with their contents) and the bytes of
    // the meshes they put in the pools.
    if (statics !== null) {
      // Pages and their hook streams are room: what went into them is counted by the meshes' bytes.
      for (const [o, entry] of mem.owned) if (!written.has(o) && !meshes.opened.some((p) => p.buffer === o) && !meshes.streams?.made.has(o)) uploadBytes += entry.bytes;
      for (const c of statics.recorded) for (const m of c.merged) uploadBytes += m.vertex.size + m.index.size;
    }
    // A grown set's groups are new objects: every chunk the statics did not record is recorded again with them.
    const regrown = materials === null || materials.grown === null ? [] : await encodeChunksAgain(r, scene, view, meshes, new Set(statics?.recorded.map((c) => c.chunk) ?? []), slicer);
    slicer.end();
    uploadBytes += meshes.streams?.bytes ?? 0;
    const targetBits = scene.edits === null ? null : editedStaticTargets(scene.dynamic, scene.viewTargets, slotted.addStatics.descs,
      plannedMeshes(scene.edits, slotted), addedMaterials);
    return { pairs, targetBits, uploadBytes, mem, textures, materials, meshes, statics, regrown, updates: updates.writes, writes, slices: slicer.slices, longestSliceMs: slicer.longestMs, spawns: statics?.spawn.length ?? 0 };
  } catch (e) {
    releaseScope(mem);
    throw e;
  }
}

/** Installs a prepared edit between frames. Synchronous; does not fail. */
export function publishSceneEdit(r: Renderer, scene: RenderScene, prepared: WebGpuPreparedEdit, plan: EditPlan): void {
  adoptScope(scene.mem, prepared.mem);
  leaveSceneLine(prepared);
  const edits = scene.edits;
  for (const { index, texture, desc } of prepared.textures) {
    // A replaced texture: the groups made again bind the new one; the last submitted frame may still sample the old,
    // which WebGPU frees once that work completes.
    const old = scene.textures[index];
    if (old !== undefined && old !== texture) release(scene.mem, old);
    scene.textures[index] = texture;
    if (edits !== null) edits.textures[index] = desc;
  }
  writeRectangles(r, prepared.writes.live);
  if (changesCuts(plan, scene.materials)) scene.shadows.staticValid.fill(0);
  for (const index of plan.release.textures) {
    const texture = scene.textures[index];
    if (texture === undefined) continue;
    // The last submitted frame may still sample it: WebGPU frees it once that work completes.
    release(scene.mem, texture);
    delete scene.textures[index];
    if (edits !== null) delete edits.textures[index];
  }
  const m = prepared.materials;
  // Before the statics are spawned: their pairs are checked against it.
  if (prepared.pairs !== null && edits !== null) {
    (scene.dynamic.pairs as Pairs).commit(prepared.pairs, [...(m?.indices ?? []), ...plan.release.materials.map((c) => edits.materialSlot[c]!)], plan);
  }
  if (m !== null) {
    if (m.grown !== null) publishGrowth(scene, m.grown, prepared.regrown);
    const set = scene.materials, keys = set.keys!;
    // The groups at their indices, in the arrays every DrawResources of the scene binds from.
    for (const g of m.groups) {
      keys.set(g.fullKey, g.index);
      set.bindGroups[g.index] = g.group;
      set.shadowBindGroups[g.index] = g.plain;
      set.plainGroups?.set(g.key, g.plain);
      if (edits !== null) {
        edits.groupUsers[g.index] = 0;
        edits.groupKeys[g.index] = g.fullKey;
        edits.groupPlainKeys[g.index] = g.key;
      }
    }
    writeMaterialSlots(set, m.tables, m.n, m.indices);
    noteEditedTargets(scene.dynamic, scene.viewTargets, m.indices, m.descs, m.n);
    m.indices.forEach((i, k) => {
      const g = keys.get(m.fullKeys[k])!;
      set.bindGroupOf[i] = g;
      if (edits !== null) {
        edits.materials[i] = m.descs[k];
        edits.materialSlot[plan.addMaterials.first + k] = i;
        edits.groupUsers[g]++;
      }
    });
    if (edits !== null) {
      refill(edits.freeMaterialSlots, m.free);
      refill(edits.freeGroups, m.freeGroups);
    }
  }
  if (prepared.targetBits !== null) noteEditedStatics(scene.dynamic, prepared.targetBits);
  // A released material is one nothing draws with any more: its content index leaves the scene and its slot is free for
  // the edits after this one (its blocks stay until one writes it), and so is its group once no live material draws
  // with it (the group stays at its index, unbound, until an edit puts another there).
  if (edits !== null) {
    const set = scene.materials;
    for (const index of plan.release.materials) {
      const slot = edits.materialSlot[index] ?? -1;
      if (slot < 0) continue;
      edits.materialSlot[index] = -1;
      delete edits.materials[slot];
      if (scene.dynamic.targetMaterials !== null) scene.dynamic.targetMaterials[slot] = 0;
      edits.freeMaterialSlots.push(slot);
      const g = set.bindGroupOf[slot];
      if (--edits.groupUsers[g] > 0) continue;
      const fullKey = edits.groupKeys[g], key = edits.groupPlainKeys[g];
      if (fullKey !== undefined) set.keys?.delete(fullKey);
      if (key !== undefined) set.plainGroups?.delete(key);
      edits.groupKeys[g] = undefined;
      edits.groupPlainKeys[g] = undefined;
      edits.freeGroups.push(g);
    }
    // The first caster a vertex hook moves, or the last one gone, changes how the shadow views draw.
    if (m !== null || plan.release.materials.length > 0) {
      set.maskTextures = maskTextures(edits.materials, set.alphaOf);
      bindLiveHooks(set, scene.shadows, edits.materials, edits.hooks, scene.fieldLayout?.vec4s ?? 0);
    }
  }
  publishMeshes(scene, prepared.meshes, r.forward.hooks.list);
  publishVertexUpdates(r, scene, prepared.updates, plan);
  if (prepared.statics !== null) publishStatics(r, scene, prepared.statics);
  // A released mesh is one nothing draws or spawns any more: its content index leaves the scene, and the arena index and
  // rows of one an edit added are free for the edits after this one (the build's stay).
  if (edits !== null) {
    for (const index of plan.release.meshes) {
      const a = edits.meshArena[index];
      if (a >= 0) scene.arena.uploaded[a] = 0;
      if (a >= 0 && edits.meshRanges[index] !== undefined && !edits.meshRanges[index].build) freeArenaMesh(edits.arenaFree, scene.arena, a);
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
  leaveSceneLine(prepared);
}
