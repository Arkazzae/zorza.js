// The WebGL 2 side of scene edits (RFC 22), on the CPU modules the WebGPU applier shares (edit-apply.ts, edit-arena.ts,
// materials.ts, meshes.ts, dynamic-draws.ts). prepareGlEdit makes what a plan adds in a child scope of the scene's and
// changes nothing that draws; publishGlEdit installs it between frames and frees what the plan releases;
// discardGlEdit frees a prepared edit that will not publish. A field this backend does not apply yet is refused by
// name before any GPU work (GL_EDIT_FIELDS).
//
// What an editable scene keeps of its build lives here, by scene (glEdits), not on GlRenderScene: the descriptions as
// the published edits left them, materials by slot (SceneCore.materialSlot maps content indices to slots, as on
// WebGPU), meshes by content index (SceneCore.meshArena to arena indices), the free slots, texture sets and arena
// entries edits may take again, the free ranges of each vertex and index buffer, and the dynamic handle of each static.
//
// Textures go up as the build's do (gl/texture-upload.ts uploadGlTextureList). Materials take slots and texture sets as on
// WebGPU; past the set's count the set grows (max(64, 2N)): its tables widened at the new stride and its parameter
// table grown at the publish point, which the frame's dirty upload then writes whole (frames read the stride from the
// set's count). There are no bundles on WebGL 2, so nothing is recorded again. A material may name any hook the scene
// registered: prepare checks its textures against the units and its meshes against the hook, and compiles its programs;
// bindLiveHooks (hook-streams.ts) settles the shadow cache at publish. Meshes go into pages of their layout's vertex
// buffer and their format's index buffer (arena-pages.ts), as on WebGPU: page 0 is the build's buffer, a range no page
// holds opens a new one, nothing is moved, and an emptied page is released. A hook has a stream beside each page its
// meshes are in. The browser fills a new buffer with zeros, so pages are made and filled in slices of the edit's
// budget, each byte counted at what that costs the GPU's process. Statics are dynamic instances on WebGL 2 (gl/scene.ts): an
// added one is spawned at the publish point, a removed one despawned. A vertex update writes its changed runs at the
// publish point; a rectangle goes up with texSubImage2D and the texture's chain is made again (generateMipmap); a
// replaced texture has every texture set a live material draws with made again on it; a replaced mesh keeps its arena
// index and rows, its bytes in ranges of their own, and the records of its instances, statics included, are written
// again (edit-dynamic.ts refreshMeshRecords).

import { fail } from '../../core/assert.ts';
import { adoptScope, createMemory, release, releaseScope, type GlBuffer, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlBuffer } from '../../gpu/resources-gl.ts';
import type { EditPlan } from '../../scene-contract/edit-plan.ts';
import { allocateRange, clonePool, createArenaPool, freeRange, MIN_PAGE, poolBytes, refill, type ArenaFree, type ArenaPool, type ArenaRange } from '../arena-pages.ts';
import { createEditSlicer, frameYield } from '../edit-slice.ts';
import { resolveMaterial, resolveTexture, type ResolvedContent, type ResolvedMaterial, type ResolvedStatic, type ResolvedTexture } from '../content-defaults.ts';
import type { MeshDesc } from '../../scene-contract/content-types.ts';
import { fitGlStaticBounds } from './static-plan.ts';
import { leaveSceneLine, prepareInLine } from '../scene-line.ts';
import { type MeshNames, despawnDynamic, liveSlot, setDynamicScale, spawnStatics } from '../dynamic-draws.ts';
import { forgetMesh, markReplaced, refreshMeshRecords } from '../edit-dynamic.ts';
import { addedTextures, changesCuts, checkApplied, uploadedTextureBytes, writeMaterialSlots, type EditField } from '../edit-apply.ts';
import { freeArenaMesh, markHookRows, moveMeshRows, placeInArena, replaceInArena } from '../edit-arena.ts';
import { forwardVariantsFor, variantWord } from '../forward-variants.ts';
import type { Pairs, EditPairs } from '../material-pairs.ts';
import { checkImpostorEdit } from '../impostor-checks.ts';
import { checkHeldTextureEdit, checkViewTargetEdit, noteEditedTargets } from '../view-edits.ts';
import type { HookDef } from '../hook-core.ts';
import { bindLiveHooks, checkHookedPlacement, checkHookTextureBudget, editHooksOf, hookMeshProblem, writeHookVertices } from '../hook-streams.ts';
import type { FogSpace } from '../fog.ts';
import {
  buildResolvedMaterialTables, declaresOptional, declaresStates, EDITABLE_MATERIALS, FEATURE_GLASS, FEATURE_VOLUME_FADE, FEATURE_IMPOSTOR, materialFeatures, materialFeatures2,
  type MaterialSet, type MaterialTables,
} from '../materials.ts';
import { declaresLobes } from '../lobes.ts';
import { markAllParams, withCapacity, withRegions } from '../material-options.ts';
import { MATERIAL_FLOATS } from '../material-layout.ts';
import { buildMeshArena, INDEX_U32, LAYOUT_SKINNED, type MeshArena } from '../meshes.ts';
import { KEY_BIND_GROUP_BITS, KEY_GEOMETRY_BITS } from '../sort.ts';
import { staticAxes } from '../static-merge.ts';
import { strideOf } from '../vertex-layout.ts';
import { dropVariants, ensureVariant, finishVariants, loadVariantText, fragmentSamplers, optionsOf, startVariants, unsupportedFeatures, GL_VOLUME_FADE } from './programs.ts';
import { uploadGlTextureList } from './texture-upload.ts';
import { glGroupKeys, makeGlMaterialGroup, type GlMaterialGroup, type GlRenderScene, type GlSceneHost } from './scene.ts';
import { growGlTable, type GlTable } from './tables.ts';

/** The plan fields the WebGL 2 backend applies (RFC 22's table). */
export const GL_EDIT_FIELDS: readonly EditField[] = [
  'addTextures', 'replaceTextures', 'release.textures', 'writeTextures', 'addMaterials', 'release.materials', 'addMeshes', 'replaceMeshes',
  'release.meshes', 'updateMeshes', 'addStatics', 'removeStatics',
];

/** The most a new page holds beyond what is asked for. */
const MAX_PAGE = 4 * 1024 * 1024;
/** What a byte of a new page, or written into one, is counted as in a slice: 0.7 ms a megabyte (Chrome, ANGLE on GL). */
const MS_PER_BYTE = 0.7 / (1024 * 1024);

/** Where a mesh an edit placed lies: a range of a vertex page of its layout, and of an index page of its format. */
interface Placed {
  readonly vertex: ArenaRange;
  readonly index: ArenaRange;
}

/** What an editable WebGL 2 scene keeps of its build and its published edits. */
interface GlEdits {
  readonly host: GlSceneHost;
  readonly meshes: (MeshDesc | undefined)[];
  readonly materials: (ResolvedMaterial | undefined)[];
  readonly textures: (ResolvedTexture | undefined)[];
  readonly materialSlot: number[];
  readonly freeMaterialSlots: number[];
  readonly groupUsers: number[];
  readonly groupKeys: (string | undefined)[];
  readonly freeGroups: number[];
  readonly meshArena: number[];
  readonly meshNames: Map<string, number>;
  /** Where each mesh an edit added or replaced lies, by content index. */
  readonly meshRanges: (Placed | undefined)[];
  readonly arenaFree: ArenaFree;
  /** By layout, and by index format. */
  readonly vertexPools: ArenaPool[];
  readonly indexPools: ArenaPool[];
  /** The dynamic handle of each live static, by static index. */
  readonly staticHandles: Map<number, number>;
  readonly fogSpace: FogSpace | null;
  readonly glassFallback: boolean;
  readonly needsSecondary: boolean;
  /** The scene's hooks by name (SceneOptions.hooks), which its materials and those edits add may name. */
  readonly hooks: ReadonlyMap<string, HookDef>;
}

const sceneEdits = new WeakMap<GlRenderScene, GlEdits>();

/**
 * Keeps what an editable scene (SceneOptions.editable) needs for edits: called by the backend right after the build,
 * with the content it was built from and its hooks. Exposes SceneCore.materialSlot, meshArena, meshNames and editHooks
 * on the scene.
 */
export function initGlEdits(
  scene: GlRenderScene, host: GlSceneHost, { content, hooks }: { readonly content: ResolvedContent; readonly hooks: ReadonlyMap<string, HookDef> }, glassFallback: boolean,
): void {
  const set = scene.materials, arena = scene.arena, groupUsers = new Array<number>(set.bindGroups.length).fill(0), groupKeys: string[] = [];
  for (let i = 0; i < content.materials.length; i++) {
    groupUsers[set.bindGroupOf[i]]++;
    groupKeys[set.bindGroupOf[i]] ??= glGroupKeys(content.materials[i], i, set as unknown as MaterialTables, hooks)[1];
  }
  // The statics went into the dynamic set first, one slot each, in their order (gl/scene.ts spawnStatics).
  const staticHandles = new Map<number, number>();
  let k = 0;
  for (let slot = 1; slot < scene.dynamic.count && k < content.statics.length; slot++) {
    if (scene.dynamic.staticSlot[slot] === 1) staticHandles.set(k++, scene.dynamic.handles[slot]);
  }
  const edits: GlEdits = {
    host, meshes: [...content.meshes], materials: [...content.materials], textures: [...content.textures],
    materialSlot: content.materials.map((_, i) => i), freeMaterialSlots: [], groupUsers, groupKeys, freeGroups: [],
    meshArena: content.meshes.map((_, i) => i), meshNames: new Map(), meshRanges: [], arenaFree: { meshes: [], rows: [] },
    // Page 0 of each pool is the build's buffer, all of it in use.
    vertexPools: [0, 1].map((l) => createArenaPool(arena.vertexBuffers[l]?.size ?? 0, strideOf(l === LAYOUT_SKINNED ? 'skinned' : 'static'))),
    indexPools: [0, 1].map((f) => createArenaPool(arena.indexBuffers[f]?.size ?? 0, 4)),
    staticHandles, fogSpace: scene.fog?.space ?? null, glassFallback, needsSecondary: content.meshes.some((m) => m.secondaryUv !== undefined), hooks,
  };
  sceneEdits.set(scene, edits);
  Object.assign(scene, {
    materialSlot: edits.materialSlot, meshArena: edits.meshArena, meshNames: edits.meshNames,
    editHooks: editHooksOf(hooks, edits.fogSpace, glassFallback, scene.fieldLayout),
  });
}

/** A rectangle to write to an editable texture's base level, and whether its mips are made again after. */
interface GlTextureWrite {
  readonly texture: GlTexture;
  readonly mipmaps: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/**
 * Writes the rectangles in order, then makes again the mips of each texture written (generateMipmap: WebGL 2 has no
 * region of a chain to draw, so the whole chain is made from the base level, as the build made it).
 */
function writeGlRectangles(gl: WebGL2RenderingContext, writes: readonly GlTextureWrite[]): void {
  if (writes.length === 0) return;
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  const mipped = new Set<GlTexture>();
  for (const w of writes) {
    gl.bindTexture(gl.TEXTURE_2D, w.texture.handle);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, w.x, w.y, w.width, w.height, gl.RGBA, gl.UNSIGNED_BYTE, w.data);
    if (w.mipmaps) mipped.add(w.texture);
  }
  for (const t of mipped) {
    gl.bindTexture(gl.TEXTURE_2D, t.handle);
    gl.generateMipmap(gl.TEXTURE_2D);
  }
  gl.bindTexture(gl.TEXTURE_2D, null);
}

/**
 * The changed runs of `plan`'s vertex updates, checked, and their bytes: the vertices, the secondary UVs, and for a
 * changed vertex attribute the run in the stream of each hook that reads it (every attribute of the hook for the
 * run's vertices, as edit-updates.ts writes it on WebGPU).
 */
function prepareGlUpdates(scene: GlRenderScene, edits: GlEdits, plan: EditPlan): { updates: GlPreparedEdit['updates']; bytes: number } {
  const updates: { slot: number; secondary: boolean; hook: number; offset: number; data: Uint8Array }[] = [], arena = scene.arena;
  for (const u of plan.updateMeshes) {
    const d = u.desc, where = `scene edit: updateMesh: mesh ${u.index} (${d.name})`;
    const a = edits.meshArena[u.index] ?? -1;
    if (a < 0) fail(`${where} is not in the scene`);
    if (arena.uploaded[a] === 0) fail(`${where} was merged into static geometry and never uploaded (set SceneOptions.keepMergedSources)`);
    const layout = arena.meshLayout[a], slot = arena.geometry.vertexSlot[arena.firstGeometry[a]], base = arena.firstVertex[a], stride = strideOf(d.layout);
    for (let k = 0; k < u.vertices.length; k += 2) {
      const f = u.vertices[k], n = u.vertices[k + 1];
      updates.push({ slot, secondary: false, hook: -1, offset: (base + f) * stride, data: d.vertices.subarray(f * stride, (f + n) * stride) });
    }
    if (u.secondaryUv.length > 0) {
      if (arena.vertexBuffers[2 + layout] == null || d.secondaryUv === undefined) fail(`${where}: its secondary UV set is not on the build's stream`);
      for (let k = 0; k < u.secondaryUv.length; k += 2) {
        const f = u.secondaryUv[k], n = u.secondaryUv[k + 1];
        updates.push({ slot, secondary: true, hook: -1, offset: (base + f) * 8, data: d.secondaryUv.subarray(f * 8, (f + n) * 8) });
      }
    }
    // The streams of the hooks that read a changed attribute.
    const changed = u.attributes.filter((x) => x.runs.length > 0);
    if (changed.length === 0) continue;
    const written = new Set<unknown>();
    scene.hookStreams.forEach(({ def, buffers }, h) => {
      if (!def.attributes.some((x) => changed.some((c) => c.name === x.name))) return;
      const stream = buffers[slot];
      // A hook the scene has no stream of reads nothing here; a mesh the hook cannot draw has no part of its stream.
      if (stream === null || stream === undefined || hookMeshProblem(d, def) !== null) return;
      // Hooks that read the same attributes share their stream, written once.
      if (written.has(stream)) return;
      written.add(stream);
      for (const c of changed) {
        if (!def.attributes.some((x) => x.name === c.name)) continue;
        for (let k = 0; k < c.runs.length; k += 2) {
          const first = c.runs[k], count = c.runs[k + 1], offset = (base + first) * def.attributeStride;
          const out = new Uint8Array(count * def.attributeStride);
          writeHookVertices(out, 0, def, d, first, count);
          updates.push({ slot, secondary: false, hook: h, offset, data: out });
        }
      }
    });
  }
  return { updates, bytes: updates.reduce((n, w) => n + w.data.byteLength, 0) };
}

/** A prepared WebGL 2 edit: what it made, in its own scope, and what publish installs. */
export interface GlPreparedEdit {
  /** The pairs the edit compiled for (SceneOptions.materialPairs), counted at its publish. */
  readonly pairs: EditPairs | null;
  readonly uploadBytes: number;
  readonly spawns: number;
  /** The slices the pages and the meshes went up in, and the longest (EditReport.slices, longestSliceMs). */
  readonly slices: number;
  readonly longestSliceMs: number;
  readonly mem: GpuMemory;
  /**
   * The changed runs of the vertex updates, by vertex slot: written at the publish point into that page's buffer,
   * the layout's secondary UV stream, or (`hook` ≥ 0) the stream of scene.hookStreams[hook].
   */
  readonly updates: readonly { readonly slot: number; readonly secondary: boolean; readonly hook: number; readonly offset: number; readonly data: Uint8Array }[];
  /** Rectangles written to live editable textures at the publish point, in the order staged (a texture this edit adds or replaces took its own in the prepare). */
  readonly writes: readonly GlTextureWrite[];
  /** With replaced textures: every texture set a live material draws with, made again on the textures as the edit leaves them. */
  readonly regroups: readonly { readonly index: number; readonly group: GlMaterialGroup }[];
  readonly textures: readonly { readonly index: number; readonly texture: GlTexture; readonly format: GPUTextureFormat; readonly desc: ResolvedTexture }[];
  readonly materials: GlPreparedMaterials | null;
  readonly meshes: GlPreparedMeshes | null;
  /** The statics to spawn, as the edit leaves the arena and the materials (meshes as arena indices, materials as slots). */
  readonly statics: readonly ResolvedStatic[];
}

interface GlPreparedMaterials {
  readonly indices: readonly number[];
  readonly free: readonly number[];
  readonly freeGroups: readonly number[];
  readonly descs: readonly ResolvedMaterial[];
  readonly tables: MaterialTables;
  readonly n: number;
  /** The set's count after the edit: past the old one when it grows. */
  readonly count: number;
  /** Its parameter regions: more than the set's where the edit adds the first material of the states family. */
  readonly regions: number;
  readonly fullKeys: readonly string[];
  readonly groups: readonly { readonly fullKey: string; readonly index: number; readonly group: GlMaterialGroup }[];
}

interface GlNewStream {
  readonly slots: (GlBuffer | null)[];
  readonly slot: number;
  readonly buffer: GlBuffer;
}

interface GlPreparedMeshes {
  readonly first: number;
  readonly descs: readonly MeshDesc[];
  /** The meshes replaced: content and arena indices, descriptions (materials as slots) and new ranges. */
  readonly replaced: readonly { readonly index: number; readonly arena: number; readonly desc: MeshDesc; readonly ranges: Placed }[];
  readonly arena: MeshArena<GlBuffer>;
  /** A byte for each arena mesh, 1 for the replaced ones (edit-dynamic.ts markReplaced); null with none. */
  readonly replacedMarks: Uint8Array | null;
  readonly indices: readonly number[];
  readonly ranges: readonly Placed[];
  /** Copies of the scene's pools with this edit's ranges taken. */
  readonly vertexPools: ArenaPool[];
  readonly indexPools: ArenaPool[];
  /**
   * The ranges of the meshes it releases and replaces (by layout or format), freed at the publish point: until then the
   * draws read them, and an edit discarded after its prepare (aborted, or a release taken up) leaves them as they were.
   */
  readonly held: { readonly vertex: boolean; readonly pool: number; readonly range: ArenaRange }[];
  readonly free: ArenaFree;
  /** The pages this edit opened, by slot. */
  readonly opened: readonly { readonly vertex: boolean; readonly slot: number; readonly buffer: GlBuffer }[];
  /** Hook streams this edit made for pages (`slots[slot]` takes `buffer`), and the bytes written to streams. */
  readonly streams: readonly GlNewStream[];
  readonly streamBytes: number;
  readonly slices: number;
  readonly longestSliceMs: number;
}

const editsOf = (scene: GlRenderScene): GlEdits => sceneEdits.get(scene) ?? fail('scene edit: the scene keeps no build state (not created with SceneOptions.editable)');

/**
 * The load phase: uploads and compiles what `plan` adds. Rejects after freeing what it made. One load of a scene runs
 * at a time (scene-line.ts): an edit aborted while it prepares is discarded only when its prepare settles, and the queue
 * moves on at once, so the next prepare waits for it there; both write into free ranges of the same buffers. `taa`:
 * temporal antialiasing where it is on, whose velocity programs of the hooks the edit draws with link here too.
 */
export function prepareGlEdit(scene: GlRenderScene, plan: EditPlan, taa: GlEditMovers | null = null): Promise<GlPreparedEdit> {
  return prepareInLine(scene, () => prepareGlNow(scene, plan, taa));
}

/** What an edit needs of temporal antialiasing (gl/taa.ts GlTaa.forScene). */
interface GlEditMovers { forScene(scene: object): Promise<void> }

async function prepareGlNow(scene: GlRenderScene, plan: EditPlan, taa: GlEditMovers | null): Promise<GlPreparedEdit> {
  const { signal } = plan.cancellation;
  signal.throwIfAborted();
  checkApplied(plan, GL_EDIT_FIELDS, 'WebGL 2');
  const edits = editsOf(scene), host = edits.host;
  // An impostor it adds draws only on an impostor quad, as at createScene (impostor-checks.ts).
  checkImpostorEdit(plan, edits.meshes, edits.materials);
  // It keeps the scene's view targets as its build recorded them (view-edits.ts).
  checkViewTargetEdit(plan, new Set(scene.viewTargets.map((t) => t.index)));
  checkHeldTextureEdit(plan, scene.textures, edits.textures);
  const mem = createMemory(scene.mem);
  try {
    // The vertex updates' runs, checked first: one this backend cannot apply fails before any GPU work.
    const updates = prepareGlUpdates(scene, edits, plan);
    // The textures it adds and those it replaces, uploaded alike: a replacement is a new texture at its index.
    const fresh = addedTextures(plan);
    const added = {
      indices: [...fresh.indices, ...plan.replaceTextures.map((t) => t.index)],
      descs: [...fresh.descs, ...plan.replaceTextures.map((t) => resolveTexture(t.desc, t.index))],
    };
    const up = added.descs.length > 0 ? await uploadGlTextureList(host, mem, added.descs) : { textures: [], formats: [] };
    signal.throwIfAborted();
    let uploadBytes = updates.bytes;
    const textures = up.textures.map((texture, k) => {
      // Every level of a block-compressed texture, as its upload recorded them; the base level of any other.
      uploadBytes += uploadedTextureBytes(texture, up.formats[k], texture.width, texture.height);
      return { index: added.indices[k], texture, format: up.formats[k], desc: added.descs[k] };
    });
    // The rectangles written to editable textures: to one this edit adds or replaces, now; to a live one, at the publish point.
    const live: GlTextureWrite[] = [], early: GlTextureWrite[] = [];
    for (const w of plan.writeTextures) {
      const own = textures.find((t) => t.index === w.texture);
      const texture = own?.texture ?? scene.textures[w.texture], format = own?.format ?? scene.textureFormats[w.texture];
      const desc = own?.desc ?? edits.textures[w.texture], where = `scene edit: writeTextureRegion: texture ${w.texture} (${desc?.name ?? 'not in the scene'})`;
      if (texture === undefined) fail(`${where} is not in the scene`);
      if (format !== 'rgba8unorm' && format !== 'rgba8unorm-srgb') fail(`${where} is ${format}, not RGBA8; only an editable texture's RGBA8 texels take written rectangles`);
      if (w.x + w.width > texture.width || w.y + w.height > texture.height) {
        fail(`${where}: the rectangle ${w.width} × ${w.height} at (${w.x}, ${w.y}) does not lie inside its ${texture.width} × ${texture.height} texels`);
      }
      (own !== undefined ? early : live).push({ texture, mipmaps: desc?.mipmaps !== false, x: w.x, y: w.y, width: w.width, height: w.height, data: w.data });
      uploadBytes += w.data.byteLength;
    }
    writeGlRectangles(host.record.gl, early);
    const materials = await prepareGlMaterials(scene, edits, plan, textures);
    signal.throwIfAborted();
    // A replaced texture: every texture set a live material draws with, made again on the textures as the edit leaves them.
    const regroups: { index: number; group: GlMaterialGroup }[] = [];
    if (plan.replaceTextures.length > 0) {
      const all: (GlTexture | undefined)[] = [...scene.textures], formats: (GPUTextureFormat | undefined)[] = [...scene.textureFormats], descs = [...edits.textures];
      for (const t of textures) { all[t.index] = t.texture; formats[t.index] = t.format; descs[t.index] = t.desc; }
      const done = new Set<number>(), set = scene.materials;
      edits.materials.forEach((m, slot) => {
        const g = set.bindGroupOf[slot];
        if (m === undefined || done.has(g)) return;
        done.add(g);
        regroups.push({ index: g, group: makeGlMaterialGroup(host, m, set.featuresOf[slot], all, formats, descs, edits.hooks) });
      });
    }
    if (materials !== null) {
      const regions = materials.tables.data.length / (MATERIAL_FLOATS * materials.n);
      const whole = materials.count > scene.materials.count || materials.regions * materials.count * MATERIAL_FLOATS > scene.materials.data.length;
      uploadBytes += (whole ? materials.count : materials.indices.length) * regions * MATERIAL_FLOATS * 4;
    }
    const slot = slotOf(edits, plan, materials);
    const meshes = await prepareGlMeshes(scene, edits, plan, mem, materials, slot);
    signal.throwIfAborted();
    if ((edits.hooks.size > 0 && (materials !== null || meshes !== null)) || plan.addMaterials.descs.some(declaresStates)) {
      await taa?.forScene(scene);
      signal.throwIfAborted();
    }
    if (meshes !== null) for (const m of meshes.descs) uploadBytes += m.vertices.byteLength + m.indices.byteLength;
    const pairs = await preparePairs(scene, edits, plan, materials);
    const statics = prepareGlStatics(scene, edits, plan, materials, meshes, slot);
    if (meshes !== null) for (const p of meshes.replaced) uploadBytes += p.desc.vertices.byteLength + p.desc.indices.byteLength;
    uploadBytes += meshes?.streamBytes ?? 0;
    return {
      pairs, uploadBytes, mem, updates: updates.updates, writes: live, regroups, textures, materials, meshes, statics, spawns: statics.length,
      slices: meshes?.slices ?? 1, longestSliceMs: meshes?.longestSliceMs ?? 0,
    };
  } catch (e) {
    releaseScope(mem);
    throw e;
  }
}

/** Content material index → slot as `plan` leaves the scene; fails naming `what` for one not in it. */
function slotOf(edits: GlEdits, plan: EditPlan, m: GlPreparedMaterials | null): (c: number, what: string) => number {
  const first = plan.addMaterials.first, added = m === null ? 0 : m.indices.length;
  return (c, what) => {
    const i = c >= first && c < first + added ? m!.indices[c - first] : (edits.materialSlot[c] ?? -1);
    return i >= 0 ? i : fail(`scene edit: ${what} names material ${c}, which is not in the scene`);
  };
}

/** The hook of slot `i` as `m` leaves it: a slot no live material holds has none, whatever a released one had there. */
function hookOfSlot(scene: GlRenderScene, edits: GlEdits, m: GlPreparedMaterials | null, i: number): number {
  if (m !== null && m.indices.includes(i)) return m.tables.hookOf[i];
  return edits.materials[i] !== undefined ? scene.materials.hookOf![i] : 0;
}

/** Refuses the material at slot `i` (`c` in the content) on a mesh its hook cannot draw, as createScene does. */
function checkGlHooked(scene: GlRenderScene, edits: GlEdits, m: GlPreparedMaterials | null, mesh: MeshDesc, i: number, c: number, where: string): void {
  const hook = hookOfSlot(scene, edits, m, i);
  const t = m !== null && m.indices.includes(i) ? m.tables : scene.materials;
  if (hook !== 0) checkHookedPlacement(mesh, edits.host.programs.hooks.list[hook]!, where, c, t.names[i], !!t.secondaryOf?.[i]);
}

async function prepareGlMaterials(
  scene: GlRenderScene, edits: GlEdits, plan: EditPlan,
  added: readonly { readonly index: number; readonly texture: GlTexture; readonly format: GPUTextureFormat; readonly desc: ResolvedTexture }[],
): Promise<GlPreparedMaterials | null> {
  const { first, descs } = plan.addMaterials;
  if (descs.length === 0) return null;
  const set = scene.materials, host = edits.host, { low } = host.programs;
  const textureCount = Math.max(scene.textures.length, ...added.map((t) => t.index + 1));
  // As edit-webgpu.ts: the states' code and texts with the first material of the process that needs them.
  const states = descs.some(declaresStates);
  if (states) {
    const { openGlStates } = await import('./lobes.ts');
    await openGlStates();
    plan.cancellation.signal.throwIfAborted();
  }
  if (declaresLobes({ materials: descs })) {
    await (await import('./lobes.ts')).loadGlLobes();
    plan.cancellation.signal.throwIfAborted();
  }
  let resolved = descs.map((d, k) => resolveMaterial(d, first + k));
  // On a context with a smaller fragment stage than WebGL 2 promises they give up maps as the build's do. What decals
  // and probes take of the stage is not there for them.
  const held = scene.extensionTextures?.count ?? 0;
  if (low !== undefined && (low.tight || resolved.some((m) => m.hook !== undefined || declaresStates(m)))) {
    const { checkGlHookUnits, fitGlMaterials } = await import('./unit-fit.ts');
    plan.cancellation.signal.throwIfAborted();
    const setup = { fog: edits.fogSpace, glassFallback: edits.glassFallback, custom: scene.environment.ggx, mode: scene.forwardMode };
    const hookOf = (m: ResolvedMaterial): HookDef | null => (m.hook === undefined ? null : edits.hooks.get(m.hook) ?? null);
    resolved = fitGlMaterials({ ...low, fragment: low.fragment - held }, host.record, 'scene edit', resolved, first, textureCount, setup, hookOf);
    checkGlHookUnits(low, resolved, first, setup, hookOf);
  }
  if (low?.tight !== true && states) {
    const { fitGlStates } = await import('./lobes.ts');
    plan.cancellation.signal.throwIfAborted();
    resolved = fitGlStates(resolved, first, 'scene edit', host.record, edits.fogSpace, edits.glassFallback, scene.environment.ggx,
      (scene.forwardMode & GL_VOLUME_FADE) !== 0, host.record.gl, held);
  }
  if (low?.tight !== true && resolved.some(declaresOptional)) {
    // With the 16 units WebGL 2 promises a lobe material still takes what is left of them, as at createScene.
    const { fitGlLobes } = await import('./lobes.ts');
    plan.cancellation.signal.throwIfAborted();
    resolved = fitGlLobes(resolved, textureCount, edits.fogSpace, edits.glassFallback, scene.environment.ggx, scene.volumes !== undefined,
      host.record.gl, first, held);
  }
  for (const [k, m] of resolved.entries()) {
    const problem = unsupportedFeatures(materialFeatures(m, edits.fogSpace, edits.glassFallback), materialFeatures2(m));
    if (problem !== null) fail(`scene edit: material ${first + k} (${m.name}) needs ${problem}, which the WebGL 2 renderer does not draw yet`);
  }
  // Their slots: the lowest a released material gave back, then past the last slot in use.
  const free = [...edits.freeMaterialSlots].sort((a, b) => b - a);
  let next = edits.materials.length;
  const slots = resolved.map(() => free.pop() ?? next++);
  const n = Math.max(edits.materials.length, next);
  const count = n > set.count ? Math.max(EDITABLE_MATERIALS, 2 * set.count, n) : set.count;
  const all = Array.from({ length: n }, (_, i) => edits.materials[i] ?? resolveMaterial({}, i));
  resolved.forEach((m, k) => { all[slots[k]] = m; });
  const tables = buildResolvedMaterialTables(all, textureCount, edits.fogSpace, edits.glassFallback, edits.needsSecondary, edits.hooks);
  // As edit-webgpu.ts: a set without the regions an added material needs grows, the others stay in place.
  const regions = Math.max(set.data.length / (MATERIAL_FLOATS * set.count), tables.data.length / (MATERIAL_FLOATS * n));
  for (const [k, m] of resolved.entries()) {
    if ((tables.featuresOf[slots[k]] & FEATURE_GLASS) !== 0) fail(`scene edit: material ${first + k} (${m.name}) is glass, whose per-material state an edit does not extend yet; add it at createScene`);
  }
  for (let i = 0; i < edits.materials.length; i++) {
    if (edits.materials[i] === undefined) continue;
    if (tables.featuresOf[i] !== set.featuresOf[i] || tables.features2Of[i] !== set.features2Of[i] || tables.alphaOf[i] !== set.alphaOf[i]) {
      fail(`scene edit: adding materials ${first} to ${first + descs.length - 1} would change how material ${i} (${set.names[i]}) draws; add them at createScene`);
    }
  }
  // The programs the added materials draw with on the live meshes, compiled as load work (programs.ts).
  // Released meshes leave holes. Look up twins by arena slot before compacting the live meshes.
  const live = [...edits.meshes.keys()].filter(i => edits.meshes[i] !== undefined);
  const meshes = live.map(i => edits.meshes[i]!);
  const twins = live.map(i => scene.arena.twinGeometry[edits.meshArena[i]] >= 0 ? 1 : 0);
  // In a scene a temporal view re-keyed, the added materials showing a view target take the engine's hook too.
  if (scene.unjitter !== undefined) (await import('../view-unjitter.ts')).unjitterAdded(tables, slots, resolved, scene.viewTargets, scene.unjitter);
  const hookOf = slots.map(i => tables.hookOf[i]), gl = host.record.gl;
  scene.extensionTextures?.check(tables, slots, first);
  // The scene's mode is settled: its volumes and irradiance grid sample beside the hook's textures too.
  checkHookTextureBudget(resolved, hookOf, host.programs.hooks.list, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number,
    m => fragmentSamplers(optionsOf(materialFeatures(m, edits.fogSpace, edits.glassFallback), 0, 0, scene.environment.ggx, scene.forwardMode, materialFeatures2(m))), first);
  // Under SceneOptions.materialPairs only the pairs the edit asks for compile (preparePairs).
  const variants = scene.dynamic.pairs !== null ? [] : [...forwardVariantsFor({ meshes, materials: resolved }, host, edits.fogSpace, twins, edits.glassFallback, hookOf)];
  await compileVariants(scene, host, plan.cancellation.signal, variants, `scene edit: materials ${first} to ${first + descs.length - 1}`);
  plan.cancellation.signal.throwIfAborted();
  // Texture sets for full keys the set lacks, at free indices first.
  const textures: (GlTexture | undefined)[] = [...scene.textures], formats: (GPUTextureFormat | undefined)[] = [...scene.textureFormats];
  const textureDescs = [...edits.textures];
  for (const t of added) { textures[t.index] = t.texture; formats[t.index] = t.format; textureDescs[t.index] = t.desc; }
  const keys = set.keys ?? fail('scene edit: the material set keeps no keys');
  const freeGroups = [...edits.freeGroups].sort((a, b) => b - a);
  let nextGroup = set.bindGroups.length;
  const fresh = new Set<string>(), fullKeys: string[] = [], groups: { fullKey: string; index: number; group: GlMaterialGroup }[] = [];
  for (const [k, m] of resolved.entries()) {
    const i = slots[k], [, fullKey] = glGroupKeys(m, i, tables, edits.hooks);
    fullKeys.push(fullKey);
    if (keys.has(fullKey) || fresh.has(fullKey)) continue;
    fresh.add(fullKey);
    groups.push({ fullKey, index: freeGroups.pop() ?? nextGroup++, group: makeGlMaterialGroup(host, m, tables.featuresOf[i], textures, formats, textureDescs, edits.hooks) });
  }
  // What holds texture units (decals, reflection probes) moves off what these bind, or the edit is refused unchanged.
  scene.moveUnits?.(`scene edit: materials ${first} to ${first + descs.length - 1}`, groups.map((g) => g.group), slots.map((i) => tables.hookOf[i]));
  if (nextGroup > 1 << KEY_BIND_GROUP_BITS) fail(`scene edit: the live materials would need more than the ${1 << KEY_BIND_GROUP_BITS} texture sets a scene draws`);
  return { indices: slots, free, freeGroups, descs: resolved, tables, n, count, regions, fullKeys, groups };
}

/**
 * Every material slot and its hook as the edit leaves them, as on WebGPU (edit-webgpu.ts): a hooked material's words
 * get its custom programs, the engine's unjitter hook's among them (view-unjitter.ts).
 */
function slotMaterials(scene: GlRenderScene, edits: GlEdits, materials: GlPreparedMaterials | null) {
  const all = Array.from({ length: materials?.n ?? edits.materials.length }, (_, i) => edits.materials[i] ?? resolveMaterial({}, i));
  materials?.descs.forEach((m, k) => { all[materials.indices[k]] = m; });
  return { all, hookOf: Uint8Array.from(all, (_, i) => hookOfSlot(scene, edits, materials, i)) };
}

/** SceneOptions.materialPairs: compiles the programs the pairs `plan` asks for need, and returns them for the publish. */
async function preparePairs(scene: GlRenderScene, edits: GlEdits, plan: EditPlan, materials: GlPreparedMaterials | null): Promise<EditPairs | null> {
  const pairs = scene.dynamic.pairs as Pairs | null;
  if (pairs === null) return null;
  const { first } = plan.addMeshes, firstMaterial = plan.addMaterials.first, host = edits.host;
  const meshAt = (i: number): MeshDesc => plan.addMeshes.descs[i - first] ?? edits.meshes[i]!;
  const asked = pairs.ofEdit(plan, meshAt, (i) => (scene.arena.twinGeometry[edits.meshArena[i] ?? -1] ?? -1) >= 0,
    (c) => materials?.indices[c - firstMaterial] ?? edits.materialSlot[c]!);
  const { all, hookOf } = slotMaterials(scene, edits, materials);
  await compileVariants(scene, host, plan.cancellation.signal,
    [...forwardVariantsFor({ meshes: [], materials: all }, host, edits.fogSpace, undefined, edits.glassFallback, hookOf, undefined, asked)], 'scene edit: materialPairs');
  plan.cancellation.signal.throwIfAborted();
  return asked;
}

/** Compiles `variants` the scene's table lacks, as load work; a failure drops what it started. */
async function compileVariants(scene: GlRenderScene, host: GlSceneHost, signal: AbortSignal, variants: readonly number[], where: string): Promise<void> {
  const ggx = scene.environment.ggx, table = scene.variants;
  const missing = variants.filter((v) => table[v] === undefined);
  if (missing.length === 0) return;
  // An impostor's text loads with the first one an edit adds, as at createScene (gl/scene.ts, GlPrograms.impostorText).
  if (missing.some((v) => (variantWord(host.features, v) & FEATURE_IMPOSTOR) !== 0)) {
    host.programs.impostorText ??= (await import('../../../shaders/gl/impostor-draw.glsl.ts')).impostorForwardGlsl;
    signal.throwIfAborted();
  }
  await loadVariantText(host.features, missing, ggx);
  signal.throwIfAborted();
  const batch = startVariants(host.programs, host.features, missing, where, ggx, scene.roughGlass !== null, scene.forwardMode);
  try {
    await finishVariants(host.programs, batch, host.mem, signal);
    signal.throwIfAborted();
    for (const v of missing) ensureVariant(host.programs, host.features, v, where, ggx, scene.forwardMode);
    batch.othersDone = true;
  } catch (e) {
    dropVariants(host.programs, batch);
    throw e;
  }
}

async function prepareGlMeshes(
  scene: GlRenderScene, edits: GlEdits, plan: EditPlan, mem: GpuMemory, materials: GlPreparedMaterials | null,
  slot: (c: number, what: string) => number,
): Promise<GlPreparedMeshes | null> {
  const { first } = plan.addMeshes;
  if (plan.addMeshes.descs.length === 0 && plan.release.meshes.length === 0 && plan.replaceMeshes.length === 0) return null;
  const host = edits.host, gl = host.record.gl, arena = scene.arena;
  const vertexPools = edits.vertexPools.map(clonePool), indexPools = edits.indexPools.map(clonePool);
  const free: ArenaFree = { meshes: [...edits.arenaFree.meshes], rows: edits.arenaFree.rows.map((r) => ({ ...r })) };
  // The released and replaced meshes an edit placed give their ranges back at the publish point (a mesh of the build
  // keeps its bytes). Not here: a range freed now could take this edit's bytes, written below, while draws still read
  // the old mesh there, and an edit discarded after its prepare would leave them so.
  const held: GlPreparedMeshes['held'][number][] = [];
  const giveBack = (index: number): void => {
    const at = edits.meshRanges[index], a = edits.meshArena[index];
    if (at === undefined || a < 0) return;
    held.push({ vertex: true, pool: arena.meshLayout[a], range: at.vertex },
      { vertex: false, pool: arena.geometry.indexFormat[arena.firstGeometry[a]], range: at.index });
  };
  for (const index of plan.release.meshes) giveBack(index);
  // Submeshes' materials as slots; what an edit cannot add or replace yet, refused by name.
  const toSlots = (d: MeshDesc, what: string): MeshDesc => ({ ...d, submeshes: d.submeshes.map((sm) => ({ ...sm, material: slot(sm.material, what) })) });
  const check = (m: MeshDesc, where: string, twin: boolean): void => {
    const why = m.morph !== undefined ? 'has morph targets' : m.secondaryUv !== undefined ? 'has a secondary UV set'
      : twin ? 'has stretch twins (SceneOptions.stretch)' : null;
    if (why !== null) fail(`${where} ${why}, which an edit does not place yet on WebGL 2; give the scene the mesh at createScene`);
  };
  const checkHooks = (given: MeshDesc, d: MeshDesc, where: string): void => {
    d.submeshes.forEach((sm, j) => checkGlHooked(scene, edits, materials, d, sm.material, given.submeshes[j].material, where));
  };
  const descs = plan.addMeshes.descs.map((d, k) => toSlots(d, `mesh ${first + k}`));
  descs.forEach((m, k) => {
    const where = `scene edit: mesh ${first + k} (${m.name})`;
    check(m, where, false);
    checkHooks(plan.addMeshes.descs[k], m, where);
  });
  const replacing = plan.replaceMeshes.map(({ index, desc }) => {
    const a = edits.meshArena[index] ?? -1, where = `scene edit: replaceMesh: mesh ${index} (${desc.name})`;
    if (a < 0) fail(`${where} is not in the scene`);
    const d = toSlots(desc, `mesh ${index}`);
    const streamed = edits.meshes[index]?.clusterStream && d.clusterStream;
    check(d, where, (arena.twinGeometry[a] >= 0 && !streamed) || edits.meshes[index]?.morph !== undefined);
    checkHooks(desc, d, where);
    giveBack(index);
    return { index, arena: a, desc: d };
  });
  const count = materials?.count ?? scene.materials.count;
  const tables = descs.length > 0 ? buildMeshArena(descs, count).tables : null;
  const own = replacing.map(p => buildMeshArena([p.desc], count).tables);
  if (tables !== null && scene.dynamic.pairs === null) {
    // The programs the scene's materials, and this edit's, draw the added meshes with (a kind the scene had none of).
    const { all, hookOf } = slotMaterials(scene, edits, materials);
    await compileVariants(scene, host, plan.cancellation.signal, [...forwardVariantsFor({ meshes: descs, materials: all }, host, edits.fogSpace, undefined, edits.glassFallback, hookOf)],
      `scene edit: meshes ${first} to ${first + descs.length - 1}`);
  }
  plan.cancellation.signal.throwIfAborted();
  // Ranges for every mesh the edit places, replacements first, and the pages the free ranges do not hold them in.
  const wanted: { vertex: boolean; slot: number; size: number; label: string }[] = [];
  const take = (pool: ArenaPool, vertex: boolean, k: number, bytes: number): ArenaRange => allocateRange(pool, bytes, (page, size) => {
    const kind = vertex ? (k === LAYOUT_SKINNED ? 'vertices.skinned' : 'vertices.static') : k === INDEX_U32 ? 'indices.u32' : 'indices.u16';
    wanted.push({ vertex, slot: page * 2 + k, size, label: `${kind} page${page}` });
  }, Math.min(Math.max(poolBytes(pool).used / 4, MIN_PAGE), MAX_PAGE));
  const place = (m: MeshDesc, layout: number, format: number) => ({
    vertex: take(vertexPools[layout], true, layout, m.vertices.byteLength), index: take(indexPools[format], false, format, m.indices.byteLength), layout, format,
  });
  const replacedRanges = replacing.map((p, k) => place(p.desc, own[k].meshLayout[0], own[k].geometry.indexFormat[own[k].firstGeometry[0]]));
  const ranges = descs.map((m, k) => place(m, tables!.meshLayout[k], tables!.geometry.indexFormat[tables!.firstGeometry[k]]));
  // Made and filled a slice at a time: frames drawn between two read none of it.
  let made = 0;
  const slicer = createEditSlicer(plan.budgetMs, () => performance.now() + made * MS_PER_BYTE,
    frameYield(plan.nextFrame, plan.cancellation.signal, plan.noLoop), plan.cancellation.signal);
  const turn = async (bytes: number): Promise<void> => {
    const due = slicer.next();
    if (due !== undefined) await due;
    made += bytes;
    // Unbound from any vertex array before an element buffer is bound: a frame may have left one.
    gl.bindVertexArray(null);
  };
  const opened: { vertex: boolean; slot: number; buffer: GlBuffer }[] = [];
  for (const p of wanted) {
    await turn(p.size);
    opened.push({ vertex: p.vertex, slot: p.slot, buffer: createGlBuffer(host.record, mem, p.label, p.size, p.vertex ? gl.ARRAY_BUFFER : gl.ELEMENT_ARRAY_BUFFER) });
  }
  // The scene's pages and this edit's. Page 0 is all in use: no range of an edit's lies there.
  const pageAt = (vertex: boolean, slot: number): GlBuffer => opened.find((o) => o.vertex === vertex && o.slot === slot)?.buffer
    ?? (vertex ? scene.vertexPages : scene.arena.indexBuffers)[slot]!;
  const streams: GlNewStream[] = [];
  let streamBytes = 0;
  const write = async (m: MeshDesc, r: ReturnType<typeof place>, t: MeshArena<never>, k: number): Promise<void> => {
    await turn(m.vertices.byteLength + m.indices.byteLength);
    gl.bindBuffer(gl.ARRAY_BUFFER, pageAt(true, r.vertex.page * 2 + r.layout).handle);
    gl.bufferSubData(gl.ARRAY_BUFFER, r.vertex.offset, m.vertices);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, pageAt(false, r.index.page * 2 + r.format).handle);
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, r.index.offset, m.indices);
    moveMeshRows(t, k, m, r);
    streamBytes += writeGlStreams(scene, host, mem, vertexPools[r.layout], m, r, streams);
  };
  // A replacement keeps its arena index and rows (replaceInArena); the added meshes go at free entries first.
  let base: MeshArena<GlBuffer> = arena;
  for (const [k, p] of replacing.entries()) {
    await write(p.desc, replacedRanges[k], own[k], 0);
    // Copies at the first replacement, then writes into them: nothing else holds them before this returns.
    base = replaceInArena(base, own[k], p.arena, base !== arena);
  }
  for (const [k, m] of descs.entries()) await write(m, ranges[k], tables!, k);
  slicer.end();
  const placed = tables !== null ? placeInArena(base, tables, free) : { arena: base, indices: [] };
  const after = placed.arena;
  if (after.geometry.count > 1 << KEY_GEOMETRY_BITS) fail(`scene edit: ${after.geometry.count} geometry rows, past the ${1 << KEY_GEOMETRY_BITS} a scene draws`);
  return {
    first, descs, arena: after, replacedMarks: markReplaced(replacing, arena.submeshCount.length), indices: placed.indices, ranges: ranges.map((r) => ({ vertex: r.vertex, index: r.index })),
    replaced: replacing.map((p, k) => ({ ...p, ranges: { vertex: replacedRanges[k].vertex, index: replacedRanges[k].index } })),
    vertexPools, indexPools, held, free, opened, streams, streamBytes, slices: slicer.slices, longestSliceMs: slicer.longestMs,
  };
}

/**
 * Writes what each hook reads of a placed mesh into the stream beside its vertex page, at the base vertex it was placed
 * at, and returns the bytes written. A page without a stream has one made here, as long as the page, and noted in
 * `streams`, which publish puts beside the pages.
 */
function writeGlStreams(
  scene: GlRenderScene, host: GlSceneHost, mem: GpuMemory, pool: ArenaPool, mesh: MeshDesc,
  { layout, vertex }: { readonly layout: number; readonly vertex: ArenaRange }, streams: GlNewStream[],
): number {
  const gl = host.record.gl, slot = vertex.page * 2 + layout, done = new Set<unknown>();
  let written = 0;
  for (const { def, buffers } of scene.hookStreams) {
    // Hooks that read the same attributes share their streams.
    if (done.has(buffers) || hookMeshProblem(mesh, def) !== null) continue;
    done.add(buffers);
    const stride = strideOf(mesh.layout);
    let buffer = buffers[slot] ?? streams.find((s) => s.slots === buffers && s.slot === slot)?.buffer;
    if (buffer === undefined) {
      const size = pool.pages[vertex.page]!.size / stride * def.attributeStride;
      buffer = createGlBuffer(host.record, mem, `hook ${def.name} stream page${vertex.page}.${layout}`, size, gl.ARRAY_BUFFER);
      streams.push({ slots: buffers as (GlBuffer | null)[], slot, buffer });
    }
    const bytes = new Uint8Array(mesh.vertexCount * def.attributeStride);
    writeHookVertices(bytes, 0, def, mesh, 0, mesh.vertexCount);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer.handle);
    gl.bufferSubData(gl.ARRAY_BUFFER, vertex.offset / stride * def.attributeStride, bytes);
    written += bytes.byteLength;
  }
  return written;
}

/** The content index of the material at slot `s` as `plan` leaves the scene, for messages. */
function contentAt(edits: GlEdits, plan: EditPlan, m: GlPreparedMaterials | null, s: number): number {
  const k = m === null ? -1 : m.indices.indexOf(s);
  return k >= 0 ? plan.addMaterials.first + k : edits.materialSlot.indexOf(s);
}

/** The statics `plan` adds, checked, with their meshes as arena indices and their materials as slots. */
function prepareGlStatics(
  scene: GlRenderScene, edits: GlEdits, plan: EditPlan, materials: GlPreparedMaterials | null, meshes: GlPreparedMeshes | null,
  slot: (c: number, what: string) => number,
): ResolvedStatic[] {
  const { first, descs } = plan.addStatics;
  scene.firstPerson?.layers.refuseAdded(descs);
  return descs.map((d, k) => {
    const i = first + k, where = `scene edit: static ${i}`;
    const added = meshes !== null && d.mesh >= meshes.first && d.mesh < meshes.first + meshes.descs.length;
    const a = added ? meshes!.indices[d.mesh - meshes!.first] : (edits.meshArena[d.mesh] ?? -1);
    if (a < 0) fail(`${where} names mesh ${d.mesh}, which is not in the scene`);
    if (d.scale !== undefined && staticAxes(d.scale) !== null) fail(`${where} has a per-axis scale, which an edit does not place yet on WebGL 2; place it at createScene`);
    if (d.lightmap !== undefined && scene.lightmaps === null) fail(`${where} names a lightmap the scene has none of`);
    // A hooked material on a mesh its hook cannot draw: refused here, as the spawn at the publish point must not fail.
    const mesh = added ? meshes!.descs[d.mesh - meshes!.first] : meshes?.replaced.find((p) => p.index === d.mesh)?.desc ?? edits.meshes[d.mesh]!;
    mesh.submeshes.forEach((sm, j) => {
      const c = d.materials?.[j], s = c === undefined ? sm.material : slot(c, where);
      checkGlHooked(scene, edits, materials, mesh, s, c ?? contentAt(edits, plan, materials, s), where);
      // The volume readers and their programs are chosen when the scene loads (volume-pass.ts glVolumeMode). Where
      // nothing can fade (no capture to fade over, display-space fog), or the scene declares such a material and fading
      // was left off, createScene draws it unfaded, and so does the edit.
      if (scene.volumes !== undefined && (scene.forwardMode & GL_VOLUME_FADE) === 0 && !edits.glassFallback && edits.fogSpace !== 'srgb'
        && !scene.materials.featuresOf.some((word) => (word & FEATURE_VOLUME_FADE) !== 0)
        && ((materials?.tables.featuresOf ?? scene.materials.featuresOf)[s] & FEATURE_VOLUME_FADE) !== 0) {
        fail(`${where} has a volumeFade material, and the scene was made without one; give createScene a material with volumeFade: true`);
      }
    });
    return {
      ...d, mesh: a, position: d.position ?? [0, 0, 0], rotation: d.rotation ?? [0, 0, 0, 1], scale: d.scale ?? 1,
      ...(d.materials !== undefined ? { materials: d.materials.map((c) => slot(c, where)) } : {}),
    } as ResolvedStatic;
  });
}

/** Installs a prepared edit between frames. Synchronous; does not fail. */
export function publishGlEdit(scene: GlRenderScene, prepared: GlPreparedEdit, plan: EditPlan): void {
  const edits = editsOf(scene), gl = edits.host.record.gl;
  adoptScope(scene.mem, prepared.mem);
  leaveSceneLine(prepared);
  for (const { index, texture, format, desc } of prepared.textures) {
    // A replaced texture: the texture sets made again bind the new one (below), and the old one goes.
    const old = scene.textures[index];
    if (old !== undefined && old !== texture) release(scene.mem, old);
    scene.textures[index] = texture;
    scene.textureFormats[index] = format;
    edits.textures[index] = desc;
  }
  for (const { index, group } of prepared.regroups) {
    scene.materials.bindGroups[index] = group;
    if (scene.materials.shadowBindGroups !== scene.materials.bindGroups) scene.materials.shadowBindGroups[index] = group;
  }
  writeGlRectangles(gl, prepared.writes);
  const m = prepared.materials;
  // Before the statics are spawned: their pairs are checked against it.
  if (prepared.pairs !== null) {
    (scene.dynamic.pairs as Pairs).commit(prepared.pairs, [...(m?.indices ?? []), ...plan.release.materials.map((c) => edits.materialSlot[c]!)], plan);
  }
  if (m !== null) publishGlMaterials(scene, edits, m, plan);
  const meshes = prepared.meshes, clusters = scene.dynamic.centred?.clusters;
  // A static of a cluster mesh stays at its origin (static-centre.ts).
  meshes?.descs.forEach((d, k) => { if (d.clusterLod || d.clusterStream) clusters?.add(meshes.indices[k]!); });
  meshes?.replaced.forEach((p) => { if (p.desc.clusterLod || p.desc.clusterStream) clusters?.add(p.arena); });
  if (meshes !== null) publishGlMeshes(scene, edits, meshes, gl);
  // The vertex updates, into the buffers of their meshes' pages.
  for (const u of prepared.updates) {
    const buffer = u.hook >= 0 ? scene.hookStreams[u.hook].buffers[u.slot]!
      : u.secondary ? scene.arena.vertexBuffers[2 + u.slot]! : scene.vertexPages[u.slot]!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer.handle);
    gl.bufferSubData(gl.ARRAY_BUFFER, u.offset, u.data);
  }
  for (const u of plan.updateMeshes) edits.meshes[u.index] = { ...u.desc, submeshes: edits.meshes[u.index]!.submeshes };
  // Casters drawn from vertices, materials or textures that changed: every shadow view draws its casters again.
  if (plan.updateMeshes.length > 0 || (meshes !== null && meshes.replaced.length > 0)
    || prepared.textures.length > 0 || prepared.regroups.length > 0 || m !== null
    || changesCuts(plan, edits.materials, scene.materials.alphaOf)) scene.shadows.staticValid.fill(0);
  // Casters came, went or changed: each shadow view asks again whether its static cache pays (shadow-cache.ts).
  if (prepared.statics.length > 0 || plan.removeStatics.length > 0 || plan.updateMeshes.length > 0 || meshes !== null || m !== null) scene.shadows.cache?.decided.fill(-1);
  // The statics: removed ones despawned, added ones spawned, each a dynamic instance as the build's are.
  for (const i of plan.removeStatics) {
    const h = edits.staticHandles.get(i);
    if (h === undefined) continue;
    // A spawn of the mesh that takes the slot keeps its items (itemsMatch), and one of a mesh SceneOptions.stretch
    // does not list would keep a mirror's: they go back to the stretch rows, which draw it at ratios 1. The slot is
    // released before the next draw (flushRemovals), so nothing draws it unmirrored.
    const slot = liveSlot(scene.dynamic, h), st = scene.dynamic.st;
    if (st !== null && slot >= 0 && st.mirrored[slot] !== 0) setDynamicScale(scene.dynamic, slot, 1, 1, 1);
    scene.dynamic.centred?.release(scene.dynamic, scene.arena, slot);
    despawnDynamic(scene.dynamic, h);
    edits.staticHandles.delete(i);
  }
  if (prepared.statics.length > 0) {
    const slots = spawnStatics(scene.dynamic, scene.arena, scene.materials, prepared.statics, prepared.statics.map((_, k) => k));
    slots.forEach((s, k) => edits.staticHandles.set(plan.addStatics.first + k, scene.dynamic.handles[s]));
    scene.dynamic.centred?.place(scene.dynamic, scene.arena, scene.materials, slots);
  }
  if (scene.shadows.viewCount > 0 && (prepared.statics.length > 0 || plan.removeStatics.length > 0 || (meshes !== null && meshes.replaced.length > 0))) {
    fitGlStaticBounds(scene.shadows.bounds, scene.dynamic, scene.arena, scene.materials);
    scene.shadows.staticValid.fill(0);
  }
  // Released: textures (nothing refers to them), materials (their slots and unused texture sets free for the edits
  // after this one) and meshes (their content index gone; an added one's arena entry and ranges free).
  for (const index of plan.release.textures) {
    const t = scene.textures[index];
    if (t === undefined) continue;
    release(scene.mem, t);
    delete scene.textures[index];
    delete scene.textureFormats[index];
    delete edits.textures[index];
  }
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
    const key = edits.groupKeys[g];
    if (key !== undefined) set.keys?.delete(key);
    edits.groupKeys[g] = undefined;
    edits.freeGroups.push(g);
  }
  // The first caster a vertex hook moves, or the last one gone, changes how the shadow views draw.
  if (m !== null || plan.release.materials.length > 0) bindLiveHooks(set, scene.shadows, edits.materials, edits.hooks, scene.fieldLayout?.vec4s ?? 0);
  for (const index of plan.release.meshes) {
    const a = edits.meshArena[index];
    if (a >= 0) {
      scene.arena.uploaded[a] = 0;
      if (edits.meshRanges[index] !== undefined) freeArenaMesh(edits.arenaFree, scene.arena, a);
    }
    edits.meshArena[index] = -1;
    delete edits.meshes[index];
    delete edits.meshRanges[index];
    for (const [name, i] of edits.meshNames) if (i === index) edits.meshNames.delete(name);
  }
}

function publishGlMaterials(scene: GlRenderScene, edits: GlEdits, m: GlPreparedMaterials, plan: EditPlan): void {
  const set = scene.materials as { -readonly [K in keyof MaterialSet<GlTable, GlMaterialGroup>]: MaterialSet<GlTable, GlMaterialGroup>[K] };
  // Past the count: the tables widened at the new stride from what frames left in them, the parameter table grown;
  // the frame's dirty upload writes it whole, and the frames read the stride from the count.
  if (m.count > set.count || m.regions * m.count * MATERIAL_FLOATS > set.data.length) {
    const t = withRegions(withCapacity(set as unknown as MaterialTables, set.count, m.count), m.count, m.regions);
    const bindGroupOf = new Uint16Array(m.count);
    bindGroupOf.set(set.bindGroupOf);
    Object.assign(set, {
      data: t.data, featuresOf: t.featuresOf, features2Of: t.features2Of, alphaOf: t.alphaOf, doubleSidedOf: t.doubleSidedOf, uvFold: t.uvFold, uv: t.uv, uvBakeOf: t.uvBakeOf,
      names: t.names, animatedOf: t.animatedOf, unseen: t.unseen, unseenIdentity: t.unseenIdentity, hookOf: t.hookOf, noCastOf: t.noCastOf,
      ...(set.secondaryOf !== undefined ? { secondaryOf: t.secondaryOf } : {}), ...(set.hookParamsOf !== undefined ? { hookParamsOf: t.hookParamsOf } : {}),
      bindGroupOf, count: m.count,
    });
    growGlTable(edits.host.record, scene.mem, set.params, t.data.length / 4, edits.host.maxTableRows);
    markAllParams(set);
  }
  const keys = set.keys!;
  for (const g of m.groups) {
    keys.set(g.fullKey, g.index);
    set.bindGroups[g.index] = g.group;
    if (set.shadowBindGroups !== set.bindGroups) set.shadowBindGroups[g.index] = g.group;
    edits.groupUsers[g.index] = 0;
    edits.groupKeys[g.index] = g.fullKey;
  }
  writeMaterialSlots(set, m.tables, m.n, m.indices);
  noteEditedTargets(scene.dynamic, scene.viewTargets, m.indices, m.descs, m.n);
  m.indices.forEach((i, k) => {
    const g = keys.get(m.fullKeys[k])!;
    set.bindGroupOf[i] = g;
    edits.materials[i] = m.descs[k];
    edits.materialSlot[plan.addMaterials.first + k] = i;
    edits.groupUsers[g]++;
  });
  refill(edits.freeMaterialSlots, m.free);
  refill(edits.freeGroups, m.freeGroups);
}

function publishGlMeshes(scene: GlRenderScene, edits: GlEdits, m: GlPreparedMeshes, gl: WebGL2RenderingContext): void {
  edits.vertexPools.splice(0, 2, ...m.vertexPools);
  edits.indexPools.splice(0, 2, ...m.indexPools);
  // Index pages go beside the build's two index buffers, by slot.
  const indexPages = scene.arena.indexBuffers as (GlBuffer | null)[];
  for (const o of m.opened) (o.vertex ? scene.vertexPages : indexPages)[o.slot] = o.buffer;
  for (const s of m.streams) s.slots[s.slot] = s.buffer;
  // The ranges it gave back, free from now on: no draw after this point reads them. A page they leave empty goes, with
  // the streams beside it.
  let released = false;
  for (const h of m.held) {
    if (!freeRange((h.vertex ? edits.vertexPools : edits.indexPools)[h.pool], h.range)) continue;
    const pages = h.vertex ? scene.vertexPages : indexPages, slot = h.range.page * 2 + h.pool;
    release(scene.mem, pages[slot] ?? null);
    pages[slot] = null;
    released = true;
    if (!h.vertex) continue;
    for (const { buffers } of scene.hookStreams) {
      release(scene.mem, buffers[slot] ?? null);
      (buffers as (GlBuffer | null)[])[slot] = null;
    }
  }
  refill(edits.arenaFree.meshes, m.free.meshes);
  refill(edits.arenaFree.rows, m.free.rows);
  const a = scene.arena as { -readonly [K in keyof MeshArena<GlBuffer>]: MeshArena<GlBuffer>[K] }, base = a.submeshCount.length;
  if (m.arena !== scene.arena) Object.assign(a, m.arena, { geometry: Object.assign(a.geometry, m.arena.geometry) });
  // The vertex arrays point at pages by slot, and a later page may take a released one's: all are dropped, and the
  // next draws make them again.
  if (released) {
    for (const vao of scene.vaos) if (vao !== null) gl.deleteVertexArray(vao);
    scene.vaos.fill(null);
  }
  // A replaced mesh: its description and ranges, and what every live instance of it holds of the mesh written again
  // (statics included: they are the dynamic set's instances on WebGL 2).
  for (const p of m.replaced) {
    edits.meshes[p.index] = p.desc;
    edits.meshRanges[p.index] = p.ranges;
    markHookRows(a, edits.host.programs.hooks.list, p.arena, p.desc);
  }
  if (m.replacedMarks !== null) {
    refreshMeshRecords(scene.dynamic, a, scene.materials, m.replacedMarks);
    scene.dynamic.centred?.refresh(scene.dynamic, a, scene.materials, m.replacedMarks);
  }
  m.descs.forEach((desc, k) => {
    const content = m.first + k, at = m.indices[k];
    edits.meshArena[content] = at;
    if (at < base) forgetMesh(scene.dynamic, at);
    edits.meshes[content] = desc;
    edits.meshRanges[content] = m.ranges[k];
    if (!edits.meshNames.has(desc.name)) edits.meshNames.set(desc.name, content);
    // For a refusal that names the mesh (checkUniformMeshScale).
    ((a.names as MeshNames).added ??= new Map()).set(at, desc.name);
    markHookRows(a, edits.host.programs.hooks.list, at, desc);
  });
}

/** Frees a prepared edit that will not publish; safe after the scene was released. */
export function discardGlEdit(prepared: GlPreparedEdit): void {
  releaseScope(prepared.mem);
  leaveSceneLine(prepared);
}
