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

import { fail } from '../core/assert.ts';
import { release, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import type { EditPlan } from '../scene/edit-plan.ts';
import { freeRange, type ArenaRange } from './arena-pages.ts';
import type { ResolvedStatic } from './content-defaults.ts';
import type { MeshDesc } from './content-types.ts';
import { prepareBundleBatches } from './forward-pass.ts';
import { FEATURE_GLASS, type MaterialSet } from './materials.ts';
import { hookMeshProblem } from './hook-streams.ts';
import { buildMeshArena, type GeometryTable, type MeshArena } from './meshes.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { createDrawList } from './draw-list.ts';
import { editStaticChunks, planChunk, type StaticChunks } from './static-edits.ts';
import { staticAxes } from './static-merge.ts';
import { buildStaticWorld, recordShadowBundles, type StaticWorld } from './static-world.ts';
import { moveMeshRows, placeMeshBytes, type PreparedMeshes } from './edit-arena.ts';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Typed = Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array | Float64Array;

/** A merged mesh an edit wrote for a chunk: given back when the chunk is recorded again. */
interface ChunkMerged { readonly arena: number; readonly layout: number; readonly format: number; readonly vertex: ArenaRange; readonly index: ArenaRange }

export interface PreparedStatics {
  readonly chunks: StaticChunks;
  /** Per touched chunk: its world of one chunk (null: the edit leaves it empty), what it made, and its merged meshes. */
  readonly recorded: readonly { readonly chunk: number; readonly world: StaticWorld | null; readonly objects: OwnedGpuObject[]; readonly merged: ChunkMerged[] }[];
}

const join = <T extends Typed>(a: T, b: T): T => {
  const out = new (a.constructor as new (n: number) => T)(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

/** `arena` with the arena of `t` (meshes of their own, rows already moved to their ranges) joined on, in new arrays. */
function joinArena(arena: MeshArena<GPUBuffer>, t: MeshArena<never>): MeshArena<GPUBuffer> {
  const g = arena.geometry, rows = g.count, base = arena.submeshCount.length, tg = t.geometry;
  const geometry = { ...g } as Mutable<GeometryTable>;
  const gr = geometry as unknown as Record<string, Typed>, tr = tg as unknown as Record<string, Typed>;
  for (const key of ['layout', 'indexFormat', 'firstIndex', 'indexCount', 'baseVertex', 'material', 'features', 'morph', 'vertexSlot', 'indexSlot']) {
    gr[key] = join(gr[key].subarray(0, rows) as Typed, tr[key].subarray(0, tg.count) as Typed);
  }
  geometry.mesh = join(g.mesh.subarray(0, rows), Uint32Array.from(tg.mesh.subarray(0, tg.count), (k) => base + k));
  geometry.count = rows + tg.count;
  const out = { ...arena, geometry } as Mutable<MeshArena<GPUBuffer>>;
  out.firstGeometry = join(arena.firstGeometry, t.firstGeometry.map((f) => f + rows));
  out.twinGeometry = join(arena.twinGeometry, t.twinGeometry);
  const or = out as unknown as Record<string, Typed>, ar = arena as unknown as Record<string, Typed>, at = t as unknown as Record<string, Typed>;
  for (const key of ['submeshCount', 'meshInfo', 'bounds', 'aabbs', 'firstVertex', 'uploaded', 'cullRadius', 'meshLayout']) or[key] = join(ar[key], at[key]);
  return out;
}

/** A static as the build resolves it (content-defaults.ts). */
const resolveStatic = (s: EditPlan['addStatics']['descs'][number]): ResolvedStatic =>
  ({ ...s, position: s.position ?? [0, 0, 0], rotation: s.rotation ?? [0, 0, 0, 1], scale: s.scale ?? 1 }) as ResolvedStatic;

/**
 * Plans and records the chunks `plan`'s statics touch, against the arena `meshes` leaves (whose state it goes on
 * extending: merged meshes and late uploads are written into its pools and joined onto its arena) and `materials`.
 * Null when the plan adds and removes no statics.
 */
export function prepareStatics(
  r: Renderer, scene: RenderScene, plan: EditPlan, mem: GpuMemory, meshes: PreparedMeshes, materials: MaterialSet<GPUBuffer, GPUBindGroup>,
  contentOf: (slot: number) => number = (slot) => slot,
): PreparedStatics | null {
  const { first, descs } = plan.addStatics;
  if (descs.length === 0 && plan.removeStatics.length === 0) return null;
  const edits = scene.edits ?? fail('scene edit: the scene keeps no build state (not created with SceneOptions.editable)');
  const st = edits.statics;
  // The content meshes as the edit leaves them, by content index.
  const content: MeshDesc[] = Array.from({ length: Math.max(edits.meshes.length, meshes.first + meshes.descs.length) },
    (_, i) => edits.meshes[i] ?? (i >= meshes.first && i < meshes.first + meshes.descs.length ? meshes.descs[i - meshes.first] : undefined)!);
  const arenaOf = (c: number): number => (c >= meshes.first && c < meshes.first + meshes.descs.length
    ? scene.arena.submeshCount.length + (c - meshes.first) : edits.meshArena[c] ?? -1);
  const added = descs.map((d, k) => {
    const s = resolveStatic(d), i = first + k;
    const why = d.merge === false ? 'asks not to be merged (merge: false)'
      : staticAxes(s.scale) !== null ? 'has a per-axis scale'
        : content[s.mesh]?.submeshes.some((sm, j) => (materials.featuresOf[s.materials?.[j] ?? sm.material] & FEATURE_GLASS) !== 0) ? 'has a glass material'
          : null;
    if (why !== null) fail(`scene edit: static ${i} ${why}, which an edit does not place yet; place it at createScene`);
    // A hooked material on a mesh without the vertex attributes its hook reads, as createScene refuses it.
    const mesh = content[s.mesh];
    mesh?.submeshes.forEach((sm, j) => {
      const m = s.materials?.[j] ?? sm.material, hook = materials.hookOf?.[m] ?? 0;
      const problem = hook === 0 ? null : hookMeshProblem(mesh, r.forward.hooks.list[hook]!);
      if (problem !== null) fail(`scene edit: static ${i}: material ${contentOf(m)} (${materials.names[m]}): ${problem}`);
    });
    return s;
  });
  for (const i of plan.removeStatics) {
    if (st.chunks.spawned.has(i)) fail(`scene edit: static ${i} is drawn as a dynamic instance (glass), which an edit does not remove yet`);
  }
  // Read from the set as the edit leaves it: a slot it gives a material, or one past a grown set's old room.
  const noCast = st.noCast === null ? null : (m: number): boolean => st.noCast!(materials, m);
  const { chunks, touched } = editStaticChunks(st.chunks, content, first, added, plan.removeStatics, st.chunkSize, noCast);
  const mergeable = (m: number): boolean => st.mergeable(materials, m);
  const recorded: PreparedStatics['recorded'][number][] = [];
  for (const c of touched) {
    // The merged meshes this chunk had from an earlier edit: given back.
    for (const old of st.chunkMerged[c] ?? []) {
      if (freeRange(meshes.vertexPools[old.layout], old.vertex)) meshes.emptied.push({ vertex: true, slot: old.vertex.page * 2 + old.layout });
      if (freeRange(meshes.indexPools[old.format], old.index)) meshes.emptied.push({ vertex: false, slot: old.index.page * 2 + old.format });
    }
    const { statics, plan: alone } = planChunk(chunks, c, content, st.chunkSize, st.merge, mergeable, noCast);
    if (statics.length === 0) { recorded.push({ chunk: c, world: null, objects: [], merged: [] }); continue; }
    // An instanced placement of a mesh the build merged everywhere, and so never uploaded: its bytes go up now.
    for (const si of alone.instanced) {
      const a = arenaOf(statics[si].mesh);
      if (meshes.arena.uploaded[a] !== 0) continue;
      uploadLate(r, scene, meshes, mem, content[statics[si].mesh], a);
    }
    // The chunk's merged meshes, written into the pools and joined onto the arena after its last mesh.
    const merged: ChunkMerged[] = [];
    const mergedBase = meshes.arena.submeshCount.length;
    if (alone.mergedMeshes.length > 0) {
      const t = buildMeshArena(alone.mergedMeshes, materials.count).tables;
      alone.mergedMeshes.forEach((m, k) => {
        const layout = t.meshLayout[k], format = t.geometry.indexFormat[t.firstGeometry[k]];
        const at = placeMeshBytes(r, scene, meshes, mem, m, layout, format);
        moveMeshRows(t, k, m, at);
        merged.push({ arena: mergedBase + k, layout, format, ...at });
      });
      meshes.arena = joinArena(meshes.arena, t);
    }
    // The chunk alone, recorded with the build's function: buffers, a bind group and bundles of its own.
    const before = new Set(mem.owned.keys());
    // The morph tables name the build's meshes; a mesh added since has no targets.
    const morph = st.world.morph === null ? null : { ...st.world.morph, targets: padTargets(st.world.morph.targets, meshes.arena.submeshCount.length) };
    const world = buildStaticWorld({
      ...st.world, morph, mem, arena: meshes.arena, materials, plan: alone, mergedMeshBase: mergedBase,
      statics: statics.map((s) => ({ ...s, mesh: arenaOf(s.mesh) })),
      pages: { vertexPages: meshes.vertexPages, indexPages: meshes.indexPages },
    });
    if (scene.shadows.viewCount > 0) recordShadowBundles(world, r.device, r.shadowPipelines!.depth, scene.shadows.currentGroup!, materials.shadowBindGroups);
    recorded.push({ chunk: c, world, objects: [...mem.owned.keys()].filter((o) => !before.has(o)), merged });
  }
  return { chunks, recorded };
}

/** `targets` (morph targets per arena mesh) with zeros up to `n` meshes. */
function padTargets<T extends ArrayLike<number>>(targets: T, n: number): T {
  if (targets.length >= n) return targets;
  const out = new (targets.constructor as new (n: number) => Typed)(n) as unknown as T & Typed;
  out.set(targets as unknown as ArrayLike<number>);
  return out;
}

/** Writes a build mesh the build merged everywhere (so never uploaded) into the pools, and moves its rows there. */
function uploadLate(r: Renderer, scene: RenderScene, meshes: PreparedMeshes, mem: GpuMemory, m: MeshDesc, a: number): void {
  const arena = meshes.arena, first = arena.firstGeometry[a], subs = arena.submeshCount[a];
  const layout = arena.meshLayout[a], format = arena.geometry.indexFormat[first];
  const at = placeMeshBytes(r, scene, meshes, mem, m, layout, format);
  // Its rows, as an arena of the one mesh would have them, moved to its ranges.
  const t = buildMeshArena([m], scene.materials.count).tables;
  moveMeshRows(t, 0, m, at);
  const g = { ...arena.geometry } as Mutable<GeometryTable>;
  for (const key of ['firstIndex', 'baseVertex', 'vertexSlot', 'indexSlot'] as const) {
    const copy = (g[key] as Typed).slice() as Typed;
    for (let s = 0; s < subs; s++) copy[first + s] = (t.geometry[key] as Typed)[s];
    (g as unknown as Record<string, Typed>)[key] = copy;
  }
  const uploaded = arena.uploaded.slice(), firstVertex = arena.firstVertex.slice();
  uploaded[a] = 1;
  firstVertex[a] = t.firstVertex[0];
  meshes.arena = { ...arena, geometry: g, uploaded, firstVertex };
}

/** Puts the recorded chunks in the scene's world, grows what is sized by chunks, and frees what they replace. */
export function publishStatics(r: Renderer, scene: RenderScene, p: PreparedStatics): void {
  const edits = scene.edits!, st = edits.statics, w = scene.world as Mutable<StaticWorld>;
  const count = Math.max(w.chunkCount, ...p.recorded.map((c) => c.chunk + 1));
  if (count > w.chunkCount) growChunks(scene, count);
  let filler: GPURenderBundle | null = null;
  for (const { chunk: c, world, objects, merged } of p.recorded) {
    for (const o of st.chunkObjects[c] ?? []) release(scene.mem, o);
    st.chunkObjects[c] = objects;
    st.chunkMerged[c] = merged;
    st.chunkResources[c] = world?.resources;
    if (world === null) {
      w.chunkAabb.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c * 6);
      w.opaqueBundles[c] = null; w.blendBundles[c] = null; w.shadowBundles[c] = null;
      w.chunkDraws[c] = 0; w.shadowDraws[c] = 0; w.chunkCasts[c] = 0; w.chunkTriangles[c] = 0;
      (w.casterLists as unknown as ReturnType<typeof createDrawList>[])[c] = createDrawList(0);
      (w.blendLists as unknown as ReturnType<typeof createDrawList>[])[c] = createDrawList(0);
      continue;
    }
    w.chunkAabb.set(world.chunkAabb.subarray(0, 6), c * 6);
    w.opaqueBundles[c] = world.opaqueBundles[0]; w.blendBundles[c] = world.blendBundles[0]; w.shadowBundles[c] = world.shadowBundles[0];
    w.chunkDraws[c] = world.chunkDraws[0]; w.shadowDraws[c] = world.shadowDraws[0]; w.chunkCasts[c] = world.chunkCasts[0];
    w.chunkTriangles[c] = world.chunkTriangles[0];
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
