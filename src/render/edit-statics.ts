// The statics slice of the WebGPU scene-edit applier (RFC 22, E3): static placements added and removed.
//
// Prepare finds the chunks the edit touches and plans each again alone (static-edits.ts). For each, it writes the
// merged meshes of its plan into the arena's pages (and any mesh a placement turns from merged to instanced that the
// build never uploaded), then records the chunk afresh with the build's own function, buildStaticWorld, on the chunk's
// statics alone: a world of one chunk with buffers, a bind group and bundles of its own (and its depth bundles). It
// records against the arena and the materials as the edit leaves them, so the statics of a level can name the meshes
// and materials the same edit adds. Publish puts each such chunk at its index in the scene's world (a chunk keeps its
// index for the scene's life, a new cell takes the next), grows the per-chunk arrays of the world, the scene and the
// shadow system when a cell is new, frees what the chunk had before, and marks every shadow view's static depth for
// redrawing. Untouched chunks keep their bundles and buffers.

import { DEFAULT_VISIBILITY } from '../scene-contract/views.ts';
import { runSliced, type EditSlicer } from './edit-slice.ts';
import { fail } from '../core/assert.ts';
import { release, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import type { ResolvedMaterial, ResolvedStatic } from './content-defaults.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import { prepareBundleBatches } from './forward-pass.ts';
import { despawnDynamic, spawnStatics } from './dynamic-draws.ts';
import { FRAME_VOLUME_FADE } from './forward-frame.ts';
import { FEATURE_GLASS, FEATURE_VOLUME_FADE, type MaterialSet } from './materials.ts';
import { checkHookedPlacement } from './hook-streams.ts';
import { buildMeshArena, type GeometryTable } from './meshes.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { createDrawList } from './draw-list.ts';
import { editStaticChunks, planChunkSteps, type StaticChunks } from './static-edits.ts';
import { CULL_HIERARCHY, staticAxes, useHierarchy } from './static-merge.ts';
import type { ChunkTree } from './cull-tree.ts';
import { buildStaticWorld, recordShadowBundles, type StaticWorld } from './static-world.ts';
import { freeArenaMesh, moveMeshRows, placeInArena, type PreparedMeshes } from './edit-arena.ts';
import { allocateRange, type ArenaRange } from './arena-pages.ts';
import { writePageStreams } from './edit-hook-streams.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Typed = Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array | Float64Array;

/**
 * Writes a mesh's vertices and indices into a vertex range and an index range of `state`'s pools, opening a page in
 * `mem` when none fits (listed in `state.opened`). The ranges are ones no frame draws from: the pools free a range a
 * frame may still draw only at the publish point (PreparedMeshes.held). Returns them.
 */
export function placeMeshBytes(
  r: Renderer, scene: RenderScene, state: Pick<PreparedMeshes, 'vertexPools' | 'indexPools' | 'opened' | 'vertexPages' | 'indexPages' | 'streams'>,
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
  if (state.streams !== null) writePageStreams(r.device, mem, state.streams, r.forward.hooks.list, m, layout, state.vertexPools[layout], vertex);
  return { vertex, index };
}

/** A merged mesh an edit wrote for a chunk: given back when the chunk is recorded again. */
interface ChunkMerged { readonly arena: number; readonly layout: number; readonly format: number; readonly vertex: ArenaRange; readonly index: ArenaRange }

export interface PreparedStatics {
  readonly chunks: StaticChunks;
  /** Per touched chunk: its world of one chunk (null: the edit leaves it empty), what it made, and its merged meshes. */
  readonly recorded: readonly { readonly chunk: number; readonly world: StaticWorld | null; readonly objects: OwnedGpuObject[]; readonly merged: ChunkMerged[] }[];
  /** Statics for the dynamic set, with their content indices; meshes as arena indices. */
  readonly spawn: readonly { readonly index: number; readonly desc: ResolvedStatic }[];
  /** Content indices of removed statics that the dynamic set draws. */
  readonly despawn: readonly number[];
  /** The hierarchy's class (cull-tree.ts), loaded when the edit takes a world without one past the count that wants it. */
  readonly Tree: typeof ChunkTree | null;
}



/** A static as the build resolves it (content-defaults.ts). */
const resolveStatic = (s: EditPlan['addStatics']['descs'][number]): ResolvedStatic =>
  ({ ...s, position: s.position ?? [0, 0, 0], rotation: s.rotation ?? [0, 0, 0, 1], scale: s.scale ?? 1 }) as ResolvedStatic;

/**
 * Plans and records the chunks `plan`'s statics touch, against the arena `meshes` leaves (whose state it goes on
 * extending: merged meshes and late uploads are written into its pools and joined onto its arena) and `materials`.
 * Null when the plan adds and removes no statics.
 */
export async function prepareStatics(
  r: Renderer, scene: RenderScene, plan: EditPlan, mem: GpuMemory, meshes: PreparedMeshes, materials: MaterialSet<GPUBuffer, GPUBindGroup>,
  contentOf: (slot: number) => number = (slot) => slot, slicer: EditSlicer | null = null,
  addedMaterials?: ReadonlyMap<number, ResolvedMaterial>,
): Promise<PreparedStatics | null> {
  const { first, descs } = plan.addStatics;
  scene.firstPerson?.layers.refuseAdded(descs);
  const edits = scene.edits ?? fail('scene edit: the scene keeps no build state (not created with SceneOptions.editable)');
  const st = edits.statics;
  // A replaced mesh's placements: merged ones bake its vertices, instanced ones copy its mesh info into their records.
  const replaced = new Set(plan.replaceMeshes.map((u) => u.index));
  const placesReplaced = replaced.size > 0 && st.chunks.statics.some((s) => s !== undefined && replaced.has(s.mesh));
  if (descs.length === 0 && plan.removeStatics.length === 0 && !placesReplaced) return null;
  // The content meshes as the edit leaves them, by content index.
  const content: MeshDesc[] = Array.from({ length: Math.max(edits.meshes.length, meshes.first + meshes.descs.length) },
    (_, i) => edits.meshes[i] ?? (i >= meshes.first && i < meshes.first + meshes.descs.length ? meshes.descs[i - meshes.first] : undefined)!);
  // A mesh this plan replaces is planned as the replacement (materials as slots).
  for (const u of plan.replaceMeshes) content[u.index] = u.desc;
  // The resident root is spawned at createScene. A previously ordinary chunk has no per-camera draw list.
  for (const { index, desc } of plan.replaceMeshes) {
    if ((desc.clusterLod || desc.clusterStream) && st.chunks.uses[index] > 0) {
      throw new RangeError('A static cluster replacement needs a streamed root at createScene or an instance placed with scene.add');
    }
  }
  // A mesh this plan updates is merged as the update leaves it (EditPlan.addStatics), with the submeshes it keeps.
  for (const u of plan.updateMeshes) if (content[u.index] !== undefined) content[u.index] = { ...u.desc, submeshes: content[u.index].submeshes };
  // Streaming can reuse a retired row. Use the same placement as the mesh upload and commit.
  const arenaOf = (c: number): number => (c >= meshes.first && c < meshes.first + meshes.descs.length
    ? meshes.indices[c - meshes.first] : edits.meshArena[c] ?? -1);
  const features = (s: ResolvedStatic, mesh: MeshDesc | undefined, mask: number): boolean =>
    mesh?.submeshes.some((sm, j) => (materials.featuresOf[s.materials?.[j] ?? sm.material] & mask) !== 0) === true;
  // As the build chooses (renderer.ts): a material that reads the scene's targets draws from the dynamic set.
  const readers = FEATURE_GLASS | (scene.volumes !== undefined ? FEATURE_VOLUME_FADE : 0);
  const needsDynamic = (s: ResolvedStatic): boolean => content[s.mesh]?.submeshes.some((sm, j) => {
    const hook = materials.hookOf?.[s.materials?.[j] ?? sm.material] ?? 0;
    const def = r.forward.hooks.list[hook];
    return !!(def?.sceneDepth || def?.shadowOpacity);
  }) === true;
  const spawns = (s: ResolvedStatic): boolean => features(s, content[s.mesh], readers) || needsDynamic(s);
  const added = descs.map((d, k) => {
    const s = resolveStatic(d), i = first + k;
    const why = content[s.mesh]?.clusterLod || content[s.mesh]?.clusterStream ? 'has a view-dependent cluster cut' : staticAxes(s.scale) !== null ? 'has a per-axis scale'
        : null;
    if (why !== null) fail(`scene edit: static ${i} ${why}, which an edit does not place yet; place it at createScene`);
    // The volume readers and their pipelines are chosen when the scene loads (volume-pass.ts gpuVolumeMode). Where
    // nothing can fade (no capture to fade over, display-space fog), or the scene declares such a material and fading
    // was left off, createScene draws it unfaded, and so does the edit.
    if (scene.volumes !== undefined && (scene.frameSet & FRAME_VOLUME_FADE) === 0 && !edits.glassFallback && edits.fogSpace !== 'srgb'
      && !scene.materials.featuresOf.some((word) => (word & FEATURE_VOLUME_FADE) !== 0) && features(s, content[s.mesh], FEATURE_VOLUME_FADE)) {
      fail(`scene edit: static ${i} has a volumeFade material, and the scene was made without one; give createScene a material with volumeFade: true`);
    }
    // A hooked material on a mesh its hook cannot draw, as createScene refuses it.
    const mesh = content[s.mesh];
    mesh?.submeshes.forEach((sm, j) => {
      const m = s.materials?.[j] ?? sm.material, hook = materials.hookOf?.[m] ?? 0;
      if (hook !== 0) checkHookedPlacement(mesh, r.forward.hooks.list[hook]!, `scene edit: static ${i}`, contentOf(m), materials.names[m], !!materials.secondaryOf?.[m]);
    });
    return s;
  });
  const despawn = plan.removeStatics.filter((i) => st.chunks.spawned.has(i));
  const spawn = added.flatMap((s, k) => (spawns(s) ? [{ index: first + k, desc: { ...s, mesh: arenaOf(s.mesh) } }] : []));
  // The publish point spawns them and must not fail; a removed one's slot is free only after the next frame.
  const set = scene.dynamic;
  if (spawn.length > set.maxSlots - set.count + set.freeCount) {
    fail(`scene edit: no instance slot for ${spawn.length} glass or volume-faded statics; raise SceneOptions.maxInstances`);
  }
  // A mesh the build merged everywhere was never uploaded.
  for (const { index, desc } of spawn) {
    if (meshes.arena.uploaded[desc.mesh] === 0) uploadLate(r, scene, meshes, mem, content, added[index - first].mesh, desc.mesh);
  }
  // Read from the set as the edit leaves it: a slot it gives a material, or one past a grown set's old room.
  const noCast = (m: number): boolean => st.noCast(materials, m);
  const { chunks, touched } = editStaticChunks(st.chunks, content, first, added, plan.removeStatics, st.chunkSize, noCast, replaced, spawns);
  // A mesh with attributes merges only in a scene with hooks, which alone reads them.
  const mergeable = (m: number, attributes?: MeshDesc['attributes']): boolean => (scene.edits!.hooks.size > 0 || !attributes?.length) && st.mergeable(materials, m, addedMaterials);
  const recorded: PreparedStatics['recorded'][number][] = [];
  const baked = (s: ResolvedStatic): boolean => staticAxes(s.scale) !== null && meshes.arena.twinGeometry[arenaOf(s.mesh)] < 0;
  for (const c of touched) {
    // Past the slice's budget the task yields, so a frame can run (edit-slice.ts). Nothing draws the chunk until the
    // edit publishes, so a frame between its steps draws the old one whole.
    await breathe(slicer);
    // The merged meshes this chunk had from an earlier edit: given back at the publish point. The chunk draws them in
    // every frame until then, frames this prepare's slices let run among them, so no write of this edit may land there.
    for (const old of st.chunkMerged[c] ?? []) {
      meshes.held.push({ vertex: true, pool: old.layout, range: old.vertex }, { vertex: false, pool: old.format, range: old.index });
    }
    const { indices, statics, plan: alone } = await runSliced(planChunkSteps(chunks, c, content, st.chunkSize, st.merge, mergeable, noCast, baked), slicer);
    if (statics.length === 0) { recorded.push({ chunk: c, world: null, objects: [], merged: [] }); continue; }
    for (const si of alone.instanced) if (baked(statics[si])) refuseBaked(indices[si], content[statics[si].mesh]);
    // An instanced placement of a mesh the build merged everywhere, and so never uploaded: its bytes go up now.
    for (const si of alone.instanced) {
      const a = arenaOf(statics[si].mesh);
      if (meshes.arena.uploaded[a] !== 0) continue;
      uploadLate(r, scene, meshes, mem, content, statics[si].mesh, a);
    }
    // The chunk's merged meshes, written into the pools and placed in the arena, at entries earlier ones gave back first.
    const merged: ChunkMerged[] = [];
    let mergedIndex: readonly number[] = [];
    if (alone.mergedMeshes.length > 0) {
      const t = buildMeshArena(alone.mergedMeshes, materials.count).tables;
      const at: { vertex: ArenaRange; index: ArenaRange }[] = [];
      for (const [k, m] of alone.mergedMeshes.entries()) {
        await breathe(slicer);
        const range = placeMeshBytes(r, scene, meshes, mem, m, t.meshLayout[k], t.geometry.indexFormat[t.firstGeometry[k]]);
        moveMeshRows(t, k, m, range);
        at.push(range);
      }
      const placed = placeInArena(meshes.arena, t, meshes.free);
      meshes.arena = placed.arena;
      mergedIndex = placed.indices;
      at.forEach((range, k) => merged.push({ arena: placed.indices[k], layout: t.meshLayout[k], format: t.geometry.indexFormat[t.firstGeometry[k]], ...range }));
    }
    await breathe(slicer);
    // The chunk alone, recorded with the build's function: buffers, a bind group and bundles of its own.
    const before = new Set(mem.owned.keys());
    // The morph tables name the build's meshes; a mesh added since has no targets.
    const morph = st.world.morph === null ? null : { ...st.world.morph, targets: padTargets(st.world.morph.targets, meshes.arena.submeshCount.length) };
    const world = buildStaticWorld({
      ...st.world, morph, mem, arena: meshes.arena, materials, plan: alone, mergedMeshBase: 0, mergedMeshIndex: mergedIndex,
      statics: statics.map((s) => ({ ...s, mesh: arenaOf(s.mesh) })),
      pages: { vertexPages: meshes.vertexPages, indexPages: meshes.indexPages },
      hookStreams: meshes.streams?.draw ?? st.world.hookStreams,
    });
    await breathe(slicer);
    if (scene.shadows.viewCount > 0) recordShadowBundles(world, r.device, r.shadowPipelines!.depth, scene.shadows.currentGroup!, materials.shadowBindGroups);
    recorded.push({ chunk: c, world, objects: [...mem.owned.keys()].filter((o) => !before.has(o)), merged });
  }
  // A scene built below the count chose the flat loop; publishStatics cannot wait for a module.
  const count = Math.max(scene.world.chunkCount, ...recorded.map((c) => c.chunk + 1));
  const Tree = scene.world.tree === null && useHierarchy(count, CULL_HIERARCHY.chunks) ? (await import('./cull-tree.ts')).ChunkTree : null;
  return { chunks, recorded, spawn, despawn, Tree };
}

/** Ends the slice here if it has run its budget. */
async function breathe(slicer: EditSlicer | null): Promise<void> {
  const due = slicer?.next();
  if (due !== undefined) await due;
}

/** A static merged with its scale per axis baked in that an edit would have to draw instanced, named with why. */
function refuseBaked(index: number, m: MeshDesc): never {
  const why = m.clusterLod || m.clusterStream ? 'has cluster LOD' : m.layout !== 'static' ? 'has a skinned layout' : m.morph !== undefined ? 'has morph targets'
    : m.secondaryUv !== undefined ? 'has a secondary UV set' : m.attributes?.length ? 'has vertex attributes that updates change (mutable)' : 'has a material that is not merged';
  fail(`scene edit: static ${index} (mesh '${m.name}') is merged with its scale per axis and cannot be drawn instanced, as it would be now: the mesh ${why}; give the scene the mesh stretch: true at createScene`);
}

/** `targets` (morph targets per arena mesh) with zeros up to `n` meshes. */
function padTargets<T extends ArrayLike<number>>(targets: T, n: number): T {
  if (targets.length >= n) return targets;
  const out = new (targets.constructor as new (n: number) => Typed)(n) as unknown as T & Typed;
  out.set(targets as unknown as ArrayLike<number>);
  return out;
}

/** Writes a build mesh the build merged everywhere (so never uploaded) into the pools, and moves its rows there. */
function uploadLate(r: Renderer, scene: RenderScene, meshes: PreparedMeshes, mem: GpuMemory, content: readonly MeshDesc[], c: number, a: number): void {
  const m = content[c], arena = meshes.arena, first = arena.firstGeometry[a], subs = arena.submeshCount[a];
  const layout = arena.meshLayout[a], format = arena.geometry.indexFormat[first];
  const at = placeMeshBytes(r, scene, meshes, mem, m, layout, format);
  // Its rows, as an arena of the one mesh would have them, moved to its ranges.
  const t = buildMeshArena([m], scene.materials.count).tables;
  moveMeshRows(t, 0, m, at);
  const g: Mutable<GeometryTable> = { ...arena.geometry }, twin = arena.twinGeometry[a];
  const columns = ['firstIndex', 'baseVertex', 'vertexSlot', 'indexSlot'] as const satisfies readonly (keyof GeometryTable)[];
  const moveColumn = <K extends typeof columns[number]>(key: K): void => {
    const copy = g[key].slice() as GeometryTable[K];
    for (let s = 0; s < subs; s++) {
      copy[first + s] = t.geometry[key][s];
      // Its stretch and mirror rows draw the same bytes.
      if (twin >= 0) copy[twin + s] = copy[twin + subs + s] = t.geometry[key][s];
    }
    g[key] = copy;
  };
  for (const key of columns) moveColumn(key);
  const uploaded = arena.uploaded.slice(), firstVertex = arena.firstVertex.slice();
  uploaded[a] = 1;
  firstVertex[a] = t.firstVertex[0];
  meshes.arena = { ...arena, geometry: g, uploaded, firstVertex };
  meshes.late.push({ arena: a, content: c, desc: m, ranges: at });
}

/** Puts the recorded chunks in the scene's world, grows what is sized by chunks, and frees what they replace. */
export function publishStatics(r: Renderer, scene: RenderScene, p: PreparedStatics): void {
  const edits = scene.edits!, st = edits.statics, w = scene.world as Mutable<StaticWorld>;
  const count = Math.max(w.chunkCount, ...p.recorded.map((c) => c.chunk + 1));
  if (count > w.chunkCount) growChunks(scene, count);
  let filler: GPURenderBundle | null = null;
  for (const { chunk: c, world, objects, merged } of p.recorded) {
    for (const o of st.chunkObjects[c] ?? []) release(scene.mem, o);
    // The merged meshes it had from an earlier edit: their arena entries are free for the edits after this one.
    for (const old of st.chunkMerged[c] ?? []) freeArenaMesh(scene.edits!.arenaFree, scene.arena, old.arena);
    st.chunkObjects[c] = objects;
    st.chunkMerged[c] = merged;
    st.chunkResources[c] = world?.resources;
    if (world === null) {
      w.chunkAabb.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c * 6);
      w.opaqueBundles[c] = null; w.blendBundles[c] = null; w.shadowBundles[c] = null;
      w.chunkDraws[c] = 0; w.shadowDraws[c] = 0; w.chunkCasts[c] = 0; w.chunkTriangles[c] = 0;
      if (w.chunkVisibility !== null) w.chunkVisibility[c] = DEFAULT_VISIBILITY;
      (w.casterLists as unknown as ReturnType<typeof createDrawList>[])[c] = createDrawList(0);
      (w.blendLists as unknown as ReturnType<typeof createDrawList>[])[c] = createDrawList(0);
      continue;
    }
    w.chunkAabb.set(world.chunkAabb.subarray(0, 6), c * 6);
    w.opaqueBundles[c] = world.opaqueBundles[0]; w.blendBundles[c] = world.blendBundles[0]; w.shadowBundles[c] = world.shadowBundles[0];
    w.chunkDraws[c] = world.chunkDraws[0]; w.shadowDraws[c] = world.shadowDraws[0]; w.chunkCasts[c] = world.chunkCasts[0];
    w.chunkTriangles[c] = world.chunkTriangles[0];
    // The chunk's visibility bits (its statics share them: staticCell keys cells by them), which a view's mask filters.
    const bits = world.chunkVisibility?.[0] ?? DEFAULT_VISIBILITY;
    if (w.chunkVisibility === null && bits !== DEFAULT_VISIBILITY) w.chunkVisibility = new Uint32Array(w.chunkCount).fill(DEFAULT_VISIBILITY);
    if (w.chunkVisibility !== null) w.chunkVisibility[c] = bits;
    (w.casterLists as unknown as ReturnType<typeof createDrawList>[])[c] = world.casterLists[0];
    (w.blendLists as unknown as ReturnType<typeof createDrawList>[])[c] = world.blendLists[0];
    filler ??= world.opaqueBundles[0]?.[0] ?? world.blendBundles[0]?.[0] ?? null;
    for (let k = 0; k < 3; k++) scene.chunkCenter[c * 3 + k] = (w.chunkAabb[c * 6 + k] + w.chunkAabb[c * 6 + 3 + k]) * 0.5;
  }
  // Totals and the scene's bounds, over the chunks now.
  let draws = 0, triangles = 0;
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let c = 0; c < count; c++) {
    draws += w.chunkDraws[c];
    triangles += w.chunkTriangles[c];
    if (w.chunkAabb[c * 6] > w.chunkAabb[c * 6 + 3]) continue;
    for (let k = 0; k < 3; k++) { b[k] = Math.min(b[k], w.chunkAabb[c * 6 + k]); b[3 + k] = Math.max(b[3 + k], w.chunkAabb[c * 6 + 3 + k]); }
  }
  w.totalDraws = draws;
  w.totalTriangles = triangles;
  if (b[0] <= b[3]) w.bounds.set(b);
  if (filler !== null) prepareBundleBatches(r.fpass, count, filler);
  if (w.tree !== null) w.tree.update(w.chunkAabb, count, p.recorded.map((c) => c.chunk));
  else if (p.Tree !== null) w.tree = new p.Tree(w.chunkAabb, count);
  for (const i of p.despawn) {
    despawnDynamic(scene.dynamic, st.handles.get(i)!);
    st.handles.delete(i);
  }
  if (p.spawn.length > 0) {
    const slots = spawnStatics(scene.dynamic, scene.arena, scene.materials, p.spawn.map((s) => s.desc), p.spawn.map((_, k) => k));
    slots.forEach((slot, k) => st.handles.set(p.spawn[k].index, scene.dynamic.handles[slot]));
  }
  // Every shadow view draws its static casters again at its next update.
  scene.shadows.staticValid.fill(0);
  st.chunks = p.chunks;
}

/** Grows every array the world, the scene and its shadow system size by chunks to `count` chunks. */
function growChunks(scene: RenderScene, count: number): void {
  const w = scene.world as Mutable<StaticWorld>, n = w.chunkCount;
  const grow = <T extends Typed>(a: T, per: number, fill = 0): T => {
    const out = new (a.constructor as new (n: number) => T)(count * per);
    out.fill(fill);
    out.set(a.subarray(0, n * per) as unknown as ArrayLike<number>);
    return out;
  };
  const aabb = grow(w.chunkAabb, 6);
  for (let c = n; c < count; c++) aabb.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c * 6);
  w.chunkAabb = aabb;
  w.chunkDraws = grow(w.chunkDraws, 1); w.shadowDraws = grow(w.shadowDraws, 1); w.chunkCasts = grow(w.chunkCasts, 1);
  w.chunkTriangles = grow(w.chunkTriangles, 1);
  if (w.chunkVisibility !== null) w.chunkVisibility = grow(w.chunkVisibility, 1, DEFAULT_VISIBILITY);
  for (let c = n; c < count; c++) {
    w.opaqueBundles.push(null); w.blendBundles.push(null); w.shadowBundles.push(null);
    (w.casterLists as unknown as ReturnType<typeof createDrawList>[]).push(createDrawList(0));
    (w.blendLists as unknown as ReturnType<typeof createDrawList>[]).push(createDrawList(0));
  }
  w.chunkCount = count;
  const s = scene as Mutable<RenderScene>;
  s.vis = { visible: new Int32Array(count), visibleCount: 0, blend: new Int32Array(count), blendCount: 0 };
  s.chunkCenter = grow(scene.chunkCenter, 3);
  s.blendDistance = new Float32Array(count);
  const sys = scene.shadows;
  sys.chunkList = new Int32Array(sys.viewCount * count);
  sys.chunkScratch = new Int32Array(count);
}
