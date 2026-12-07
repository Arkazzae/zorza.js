// Static world: static placements are grouped into spatial chunks (a uniform
// 3D grid). Each chunk owns its records, its AABB and its own render bundles
// (opaque + mask, and blend), recorded once at scene build. Each frame the
// renderer culls chunk AABBs against the frustum in one loop over typed
// arrays and executes only the visible chunks' bundles. Nothing assumes a
// camera; draw order inside a chunk is by GPU state.
//
// Shadows: each chunk also records one depth bundle of its opaque and mask
// casters (recordShadowBundles). It binds the shadow system's "current view"
// uniform, which an encoder copy fills before each shadow pass, so one bundle
// per chunk serves every light. Statics with castShadows: false are put in
// chunks of their own and get no depth bundle.
//
// Per-axis scale: an instanced static placed with three scales (or a negative
// one) gets a transform slot whose word 3 is its largest |scale|, its ratios in a
// stretch region behind the slots (the transform buffer is then N × 48 B, as in
// the dynamic set), and its items draw with the stretch twin rows of its mesh, or
// the mirror rows when an odd number of scales is negative. Its chunk box is the
// mesh box through the per-axis TRS, corner by corner. Merged statics bake the
// scale into their vertices (static-merge.ts).
//
// Statics that read group 3 (a material with FEATURE_GLASS on any submesh: the
// engine's glass, ARCHITECTURE §20) are neither bundled nor merged: group 3 is
// rebuilt on resize and a bundle would bake it. planStatics leaves them out of
// the chunks (StaticPlan.spawned) and the scene build spawns them into the
// dynamic set (spawnStatics), whose per-frame path draws them.

import * as mat34 from '../core/math/mat34.ts';
import * as aabb from '../core/math/aabb.ts';
import { fail } from '../core/assert.ts';
import { createBufferWithData, type GpuMemory } from '../gpu/resources.ts';
import type { MeshDesc } from './content-types.ts';
import type { ResolvedStatic } from './content-defaults.ts';
import { createDrawList, encodeDraws, pushDraw, type DrawList, type DrawResources, type HookDrawStreams } from './draw-list.ts';
import { writeGivenFields, type InstanceFieldLayout } from './instance-fields.ts';
import { BASE_VARIANTS, DEPTH_FORMAT, featureIndexOf, variantOf, type ForwardPipelines } from './forward-pipelines.ts';
import { wordIndexOf } from './forward-variants.ts';
import {
  ALL_CHANNELS, INSTANCE_FLAG_ATLAS_SHIFT, INSTANCE_FLAG_LIGHTMAP, INSTANCE_FLOATS, I_FLAGS, I_JOINT_OFFSET, I_LIGHT_MASK, I_MATERIAL,
  I_POS_SCALE, I_TRANSFORM, I_USER, STRETCH_FLOATS, TRANSFORM_FLOATS, foldUv, writeInstanceFloats, writeScale, writeTransform,
} from './instance-layout.ts';
import { ALPHA_BLEND, FEATURE_FOG, FEATURE_LOW, type MaterialSet } from './materials.ts';
import { MESH_FLOATS, type MeshArena } from './meshes.ts';
import { checkMorphWeights, createStaticMorphBlocks, type MorphMeshes } from './morph.ts';
import { mergeStatics, staticAxes, staticUniform, type MergedStatic } from './static-merge.ts';
import { DEFAULT_VISIBILITY } from '../scene/views.ts';

export interface StaticWorld {
  readonly chunkCount: number;
  /** Per chunk: world AABB (min xyz, max xyz). */
  readonly chunkAabb: Float32Array;
  /** Per chunk: single-element bundle arrays (preallocated for executeBundles), or null when empty. */
  readonly opaqueBundles: (GPURenderBundle[] | null)[];
  readonly blendBundles: (GPURenderBundle[] | null)[];
  /** Per chunk: draw calls inside its bundles (opaque + blend) and triangles. */
  readonly chunkDraws: Uint32Array;
  /** Per chunk: opaque + mask draw list (state order), replayed by the depth bundles. */
  readonly casterLists: readonly DrawList[];
  /** Per chunk: the blended draw list its blend bundle holds (a scene edit that grows the materials records it again). */
  readonly blendLists: readonly DrawList[];
  /** Per chunk: 1 when its statics cast shadows. */
  readonly chunkCasts: Uint8Array;
  /**
   * Per chunk: its statics' visibility bits (they share them: staticCell), or null when every static has the default
   * (DEFAULT_VISIBILITY). A camera view draws a chunk when they overlap its mask. Shadows ignore them.
   */
  readonly chunkVisibility: Uint32Array | null;
  /** Per chunk: depth bundle (single-element array) or null; filled by recordShadowBundles. */
  readonly shadowBundles: (GPURenderBundle[] | null)[];
  /** Per chunk: draw calls in its depth bundle. */
  readonly shadowDraws: Uint32Array;
  /** Union of the chunk bounds. */
  readonly bounds: Float32Array;
  readonly chunkTriangles: Float64Array;
  readonly totalDraws: number;
  readonly totalTriangles: number;
  readonly records: number;
  readonly mergedStatics: number;
  readonly bindGroup: GPUBindGroup;
  /** What the chunk bundles were recorded with. */
  readonly resources: DrawResources;
}

/** Load-time planning, pure: chunk assignment and merge (tested in Node). */
export interface StaticPlan {
  chunkCount: number;
  /** Per static: its chunk, or −1 for one in `spawned`. */
  chunkOfStatic: Int32Array;
  /** Per chunk: 1 when its statics cast shadows. */
  chunkCasts: Uint8Array;
  /** Per chunk: its statics' visibility bits (StaticInstanceDesc.visibility), or null when every static has the default. */
  chunkVisibility: Uint32Array | null;
  instanced: number[];
  merged: MergedStatic[];
  mergedMeshes: MeshDesc[];
  /** Statics that read group 3 (staticReadsTargets), in content order: in no chunk, spawned into the dynamic set (spawnStatics). */
  spawned: number[];
}

/**
 * Whether static `s` draws, on any submesh, a material for which `readsTargets` holds (one that reads group 3: the
 * engine's glass, materials.ts FEATURE_GLASS). Such a static is spawned into the dynamic set at scene build instead of
 * being bundled or merged (ARCHITECTURE §20, Group 3 and bundles). `readsTargets` must answer false for an index out of
 * range, which the static world reports.
 */
export function staticReadsTargets(meshes: readonly MeshDesc[], s: ResolvedStatic, readsTargets: (material: number) => boolean): boolean {
  const subs = meshes[s.mesh].submeshes;
  for (let k = 0; k < subs.length; k++) if (readsTargets(s.materials?.[k] ?? subs[k].material)) return true;
  return false;
}

/**
 * The cell of a static's chunk: the cell of `chunkSize` that its box's centre is in, with `,n` for a static that casts
 * no shadow (castShadows false, or a material whose hook casts none), which goes in a chunk of its own. A scene edit
 * finds an added static's chunk by it. The last three arguments are scratch.
 */
export function staticCell(
  meshes: readonly MeshDesc[], s: ResolvedStatic, chunkSize: number, noCastMaterial: ((material: number) => boolean) | null,
  m34 = mat34.create(), box = aabb.create(), local = aabb.create(),
): string {
  const m = meshes[s.mesh];
  aabb.set(local, m.aabbMin[0], m.aabbMin[1], m.aabbMin[2], m.aabbMax[0], m.aabbMax[1], m.aabbMax[2]);
  const axes = staticAxes(s.scale);
  if (axes === null) mat34.writeTRS(m34, 0, s.position[0], s.position[1], s.position[2], s.rotation[0], s.rotation[1], s.rotation[2], s.rotation[3], staticUniform(s.scale));
  else mat34.writeTRS3(m34, 0, s.position[0], s.position[1], s.position[2], s.rotation[0], s.rotation[1], s.rotation[2], s.rotation[3], axes[0], axes[1], axes[2]);
  aabb.transformMat34(box, local, m34);
  // A static with a material whose hook casts no shadow (HookDesc.castShadows) goes in a chunk without shadows, whole.
  const noCast = s.castShadows === false || (noCastMaterial !== null && staticReadsTargets(meshes, s, noCastMaterial));
  // Statics with visibility bits other than the default share chunks only with statics of the same bits, so a camera's
  // mask picks whole chunks and merging, which stays inside a chunk, keeps the bits apart.
  const bits = s.visibility === undefined ? DEFAULT_VISIBILITY : s.visibility >>> 0;
  return `${Math.floor((box[0] + box[3]) * 0.5 / chunkSize)},${Math.floor((box[1] + box[4]) * 0.5 / chunkSize)},${Math.floor((box[2] + box[5]) * 0.5 / chunkSize)}${bits !== DEFAULT_VISIBILITY ? `,v${bits}` : ''}${noCast ? ',n' : ''}`;
}

/**
 * Chunks and merging of the statics. `readsTargets` (per material; default none) picks the statics spawned into the
 * dynamic set instead (staticReadsTargets): they get no chunk and are neither merged nor instanced here, and the
 * others are planned exactly as without them, merging counting only their own placements.
 */
export function planStatics(
  meshes: readonly MeshDesc[], statics: readonly ResolvedStatic[], chunkSize: number, merge: boolean,
  mergeableMaterial: (material: number) => boolean, readsTargets: ((material: number) => boolean) | null = null,
  noCastMaterial: ((material: number) => boolean) | null = null, uses: ArrayLike<number> | null = null,
): StaticPlan {
  const chunkOfStatic = new Int32Array(statics.length);
  const cells = new Map<string, number>();
  const casts: number[] = [];
  const visibility: number[] = [];
  let anyVisibility = false;
  const spawned: number[] = [];
  const m34 = mat34.create(), box = aabb.create(), local = aabb.create();
  for (let i = 0; i < statics.length; i++) {
    const s = statics[i];
    if (readsTargets !== null && staticReadsTargets(meshes, s, readsTargets)) { chunkOfStatic[i] = -1; spawned.push(i); continue; }
    const key = staticCell(meshes, s, chunkSize, noCastMaterial, m34, box, local);
    const noCast = key.endsWith(',n');
    let c = cells.get(key);
    if (c === undefined) {
      c = cells.size; cells.set(key, c); casts.push(noCast ? 0 : 1);
      const bits = s.visibility === undefined ? DEFAULT_VISIBILITY : s.visibility >>> 0;
      visibility.push(bits);
      if (bits !== DEFAULT_VISIBILITY) anyVisibility = true;
    }
    chunkOfStatic[i] = c;
  }
  // The statics left: all of them unless some are spawned, then merged as a list of their own and numbered back.
  const kept = spawned.length === 0 ? null : statics.flatMap((_, i) => (chunkOfStatic[i] < 0 ? [] : [i]));
  const own = kept === null ? statics : kept.map(i => statics[i]);
  const back = (j: number): number => (kept === null ? j : kept[j]);
  const result = merge
    ? mergeStatics({ meshes, statics: own, mergeableMaterial, chunkOf: j => chunkOfStatic[back(j)], ...(uses !== null ? { uses } : {}) })
    : { instanced: own.map((_, j) => j), meshes: [], merged: [] };
  const instanced = kept === null ? result.instanced : result.instanced.map(back);
  const merged = kept === null ? result.merged : result.merged.map(m => ({ ...m, sources: m.sources.map(back) }));
  const chunkCasts = new Uint8Array(Math.max(1, cells.size));
  chunkCasts.set(casts);
  const chunkVisibility = anyVisibility ? Uint32Array.from({ length: Math.max(1, cells.size) }, (_, c) => visibility[c] ?? DEFAULT_VISIBILITY) : null;
  return { chunkCount: Math.max(1, cells.size), chunkOfStatic, chunkCasts, chunkVisibility, instanced, merged, mergedMeshes: result.meshes, spawned };
}

interface Item {
  chunk: number;
  geometry: number;
  material: number;
  variant: number;
  /** Where the variant sorts inside its chunk (drawOrder). */
  order: number;
  bindGroup: number;
  blend: boolean;
  transform: number;
  mesh: number;
  tint: Float32Array;
  /** The placement's user values (StaticInstanceDesc.user), or null for 0, 0, 0. */
  user: ArrayLike<number> | null;
  lightmap: { atlas: number; scale: ArrayLike<number>; offset: ArrayLike<number> } | null;
  lightMask: number;
  /** Header vec4 of the instance's morph block (morph.ts), 0 for a mesh without targets. */
  morph: number;
  /** 1 when its transform slot has ratios (a per-axis scale): the chunk box takes them. */
  stretched: number;
}

/**
 * Where a variant's draws go inside a chunk: its number, except that a fog word (materials.ts FEATURE_FOG) sorts where
 * the same word without fog would. Variant numbers of words above bit 11 follow the order scene builds met them, not
 * the word, so a scene with fog would otherwise draw its statics in another order than the same scene without fog,
 * with other overdraw: on the viewer's `stress` at 3840×2160 that cost 0.2–0.4 ms of 4.3, as much as the fog
 * (ARCHITECTURE §17). A scene without fog sorts by the variant number, as it always did, and so does a fog word with
 * other bits above bit 11 (morph targets, a stretch or mirror twin row), whose word without fog is numbered by build
 * order too.
 */
export function drawOrder(forward: ForwardPipelines, variant: number): number {
  const word = forward.features.words[(variant / BASE_VARIANTS) | 0];
  if ((word & FEATURE_FOG) === 0) return variant;
  const fogless = word & ~FEATURE_FOG;
  return (fogless & ~FEATURE_LOW) === 0 ? fogless * BASE_VARIANTS + (variant % BASE_VARIANTS) : variant;
}

export interface StaticWorldInput {
  device: GPUDevice;
  mem: GpuMemory;
  forward: ForwardPipelines;
  /** The scene's frame set's forward pipelines (forward-pipelines.ts pipelinesFor); default the engine's set 0. */
  pipelines?: GPURenderPipeline[];
  colorFormat: GPUTextureFormat;
  arena: MeshArena<GPUBuffer>;
  materials: MaterialSet<GPUBuffer, GPUBindGroup>;
  frameBindGroup: GPUBindGroup;
  /** Identity joints for static skinned meshes (never reallocated, so bundles stay valid). */
  jointBuffer: GPUBuffer;
  statics: readonly ResolvedStatic[];
  plan: StaticPlan;
  /** Arena mesh index of merged mesh 0. */
  mergedMeshBase: number;
  /** The arena index of each merged mesh, when they are not at mergedMeshBase + k (a scene edit places them at free entries). */
  mergedMeshIndex?: readonly number[];
  /** The scene's morph target deltas and the morph variants' group 2 (null without morph targets). */
  morph: MorphMeshes | null;
  morphLayout: GPUBindGroupLayout | null;
  /** The streams of hooks that read mesh vertex attributes (hook-streams.ts), which the bundles bind. */
  hookStreams?: HookDrawStreams;
  /** The scene's instance fields (SceneOptions.instanceFields), whose blocks follow the slots in the transform buffer. */
  fields?: InstanceFieldLayout | null;
  /** An editable scene's arena pages past page 0 (DrawResources.vertexPages, indexPages), for rows a scene edit placed there. */
  pages?: { readonly vertexPages: readonly (GPUBuffer | null)[]; readonly indexPages: readonly (GPUBuffer | null)[] };
}

const ONE2 = [1, 1];
const ZERO2 = [0, 0];

export function buildStaticWorld(input: StaticWorldInput): StaticWorld {
  const { device, mem, forward, arena, materials, plan } = input;
  const items: Item[] = [];
  // Transform slot 0 is the identity, used by merged (world-space) meshes.
  const instancedCount = plan.instanced.length;
  // A stretched instanced static gives the set a stretch region: (instanced + 1) × 48 B, the slots, then their ratios.
  const stretchedAny = plan.instanced.some(si => staticAxes(input.statics[si].scale) !== null);
  const slots = instancedCount + 1;
  // Instance fields (SceneOptions.instanceFields; instance-fields.ts) take the place behind the slots instead: a block a slot.
  const fieldLayout = input.fields ?? null;
  if (stretchedAny && fieldLayout !== null) fail('instanceFields: not yet in a scene with per-axis instance scale (a static placed with one)');
  const behind = stretchedAny ? STRETCH_FLOATS : fieldLayout !== null ? fieldLayout.floats : 0;
  const data = new Float32Array(slots * (TRANSFORM_FLOATS + behind));
  const transforms = behind > 0 ? data.subarray(0, slots * TRANSFORM_FLOATS) : data;
  const ratios = stretchedAny ? data.subarray(slots * TRANSFORM_FLOATS) : null;
  const fieldValues = fieldLayout !== null ? data.subarray(slots * TRANSFORM_FLOATS) : null;
  if (fieldValues !== null) for (let h = 0; h < slots; h++) fieldValues.set(fieldLayout!.defaults, h * fieldLayout!.floats);
  if (ratios !== null) for (let h = 0; h < slots; h++) { ratios[h * 4] = 1; ratios[h * 4 + 1] = 1; ratios[h * 4 + 2] = 1; }
  writeTransform(transforms, 0, 0, 0, 0, 0, 0, 0, 1, 1);
  let nextSlot = 1;
  // twin: −1 the mesh's own rows, 0 its stretch twin rows, 1 its mirror rows.
  const add = (chunk: number, mesh: number, transform: number, tint: ArrayLike<number> | undefined, user: ArrayLike<number> | null,
    lightmap: Item['lightmap'], lightMask: number, overrides: readonly number[] | undefined, morph: number, twin = -1): void => {
    if (twin >= 0 && arena.twinGeometry[mesh] < 0) fail(`static mesh ${mesh}: placed with a per-axis scale but the scene gave it no stretch rows`);
    const first = twin < 0 ? arena.firstGeometry[mesh] : arena.twinGeometry[mesh] + twin * arena.submeshCount[mesh];
    for (let s = 0; s < arena.submeshCount[mesh]; s++) {
      const geometry = first + s;
      const material = overrides?.[s] ?? arena.geometry.material[geometry];
      if (!(material >= 0 && material < materials.alphaOf.length)) fail(`static mesh ${mesh}: material ${material} out of range`);
      const alpha = materials.alphaOf[material];
      // The feature word's index, given when the scene's variants were numbered (forward-variants.ts forwardVariantsFor);
      // a hooked material's a custom one, which geometry a hook cannot take yet has none of.
      const word = materials.featuresOf[material] | arena.geometry.features[geometry];
      const hook = materials.hookOf !== undefined ? materials.hookOf[material] : 0;
      const index = hook !== 0 ? wordIndexOf(forward.features, word, hook) : featureIndexOf(forward.features, word);
      if (index < 0) fail(`static mesh ${mesh}: material ${material} (${materials.names[material]}) has a hook, which cannot draw this mesh yet (morph targets, per-axis scale or a secondary UV set)`);
      const variant = variantOf(index, arena.geometry.layout[geometry], alpha, materials.doubleSidedOf[material]);
      items.push({
        chunk, geometry, material, transform, mesh, lightmap, lightMask: lightMask >>> 0, morph, stretched: twin >= 0 ? 1 : 0,
        variant, order: drawOrder(forward, variant),
        bindGroup: materials.bindGroupOf[material], blend: alpha === ALPHA_BLEND,
        tint: Float32Array.from(tint ?? [1, 1, 1, 1]), user,
      });
    }
  };
  // Morph targets: one block per instanced static of a mesh with targets, written once from its weights.
  const mm = input.morph;
  const morphOf = new Int32Array(input.statics.length).fill(-1);
  const morphMeshes: number[] = [], morphWeights: (ArrayLike<number> | undefined)[] = [];
  for (const si of plan.instanced) {
    const s = input.statics[si];
    if (mm === null || mm.targets[s.mesh] === 0) {
      if (s.morphWeights !== undefined) fail(`static ${si}: morph weights given for mesh ${s.mesh}, which has no morph targets`);
      continue;
    }
    checkMorphWeights(mm, s.mesh, s.morphWeights, `static ${si}`);
    morphOf[si] = morphMeshes.length;
    morphMeshes.push(s.mesh);
    morphWeights.push(s.morphWeights);
  }
  const morphBlocks = mm !== null && morphMeshes.length > 0 ? createStaticMorphBlocks(device, mem, mm, morphMeshes, morphWeights) : null;
  for (const si of plan.instanced) {
    const s = input.statics[si];
    if (s.lightmap && !(s.lightmap.atlas >= 0 && s.lightmap.atlas < 256)) fail(`static ${si}: lightmap atlas out of range`);
    const slot = nextSlot++;
    if (fieldValues !== null) writeGivenFields(fieldLayout!, fieldValues, slot * fieldLayout!.floats, s.fields, `static ${si}`);
    else if (s.fields !== undefined) fail(`static ${si}: fields given, but the scene declares no instance fields (SceneOptions.instanceFields)`);
    const axes = staticAxes(s.scale);
    writeTransform(transforms, slot, s.position[0], s.position[1], s.position[2], s.rotation[0], s.rotation[1], s.rotation[2], s.rotation[3], axes === null ? staticUniform(s.scale) : 1);
    // A per-axis scale: word 3 the largest |scale|, the ratios behind the slots; a mirror draws with the mirror rows.
    const twin = axes === null ? -1 : writeScale(transforms, ratios!, slot, axes[0], axes[1], axes[2]);
    const morph = morphOf[si] >= 0 ? morphBlocks!.header[morphOf[si]] : 0;
    add(plan.chunkOfStatic[si], s.mesh, slot, s.tint, s.user ?? null, s.lightmap ?? null, s.lightMask ?? ALL_CHANNELS, s.materials, morph, twin);
  }
  for (const m of plan.merged) {
    // uv1 of merged meshes already holds atlas coordinates: identity placement, atlas kept for the flag.
    const lightmap = m.atlas >= 0 ? { atlas: m.atlas, scale: ONE2, offset: ZERO2 } : null;
    add(m.chunk, input.mergedMeshIndex?.[m.mesh] ?? input.mergedMeshBase + m.mesh, 0, m.tint, null, lightmap, m.lightMask, [m.material], 0);
  }

  // Chunk-major order; inside a chunk, solid by state then blend by state.
  items.sort((a, b) => a.chunk - b.chunk || Number(a.blend) - Number(b.blend)
    || a.order - b.order || a.bindGroup - b.bindGroup || a.geometry - b.geometry);
  const n = Math.max(1, items.length);
  const f = new Float32Array(n * INSTANCE_FLOATS);
  const u = new Uint32Array(f.buffer);
  const order = new Uint32Array(n);
  const chunkCount = plan.chunkCount;
  const chunkAabb = new Float32Array(chunkCount * 6);
  for (let c = 0; c < chunkCount; c++) aabb.empty(chunkAabb.subarray(c * 6, c * 6 + 6));
  const counts = new Uint32Array(chunkCount * 2);
  for (const it of items) counts[it.chunk * 2 + (it.blend ? 1 : 0)]++;
  const opaqueLists: DrawList[] = [], blendLists: DrawList[] = [];
  for (let c = 0; c < chunkCount; c++) { opaqueLists.push(createDrawList(counts[c * 2])); blendLists.push(createDrawList(counts[c * 2 + 1])); }
  const chunkTriangles = new Float64Array(chunkCount);
  const local = aabb.create(), world = aabb.create(), m34 = mat34.create();
  let totalTriangles = 0;
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    const o = k * INSTANCE_FLOATS;
    order[k] = k;
    const lm = it.lightmap;
    writeInstanceFloats(f, o, arena.meshInfo, it.mesh * MESH_FLOATS,
      lm ? lm.scale[0] : 1, lm ? lm.scale[1] : 1, lm ? lm.offset[0] : 0, lm ? lm.offset[1] : 0, it.tint, 0);
    // The material's texture placement joins the mesh's uv0 range in the record (instance-layout.ts foldUv).
    if (materials.uvFold[it.material] !== 0) foldUv(f, o, materials.uv, it.material * 4);
    u[o + I_TRANSFORM] = it.transform;
    if (it.user !== null) for (let c = 0; c < 3; c++) f[o + I_USER + c] = c < it.user.length ? it.user[c] : 0;
    u[o + I_JOINT_OFFSET] = 0;
    u[o + I_MATERIAL] = it.material;
    u[o + I_FLAGS] = lm ? INSTANCE_FLAG_LIGHTMAP | (lm.atlas << INSTANCE_FLAG_ATLAS_SHIFT) : 0;
    u[o + I_LIGHT_MASK] = it.lightMask;
    // posScale.w, read by the morph variants only, names the instance's morph block.
    if (it.morph !== 0) u[o + I_POS_SCALE + 3] = it.morph;
    // chunk bounds
    const to = it.transform * TRANSFORM_FLOATS;
    if (it.stretched === 0) {
      mat34.writeTRS(m34, 0, transforms[to], transforms[to + 1], transforms[to + 2], transforms[to + 4], transforms[to + 5], transforms[to + 6], transforms[to + 7], transforms[to + 3]);
    } else {
      // The exact per-axis box: each column of the rotation scaled by word 3 × its ratio.
      const u = transforms[to + 3], ro = it.transform * STRETCH_FLOATS;
      mat34.writeTRS3(m34, 0, transforms[to], transforms[to + 1], transforms[to + 2], transforms[to + 4], transforms[to + 5], transforms[to + 6], transforms[to + 7],
        u * ratios![ro], u * ratios![ro + 1], u * ratios![ro + 2]);
    }
    const a = arena.aabbs, mo = it.mesh * 6;
    aabb.set(local, a[mo], a[mo + 1], a[mo + 2], a[mo + 3], a[mo + 4], a[mo + 5]);
    aabb.transformMat34(world, local, m34);
    const cb = chunkAabb.subarray(it.chunk * 6, it.chunk * 6 + 6);
    aabb.union(cb, cb, world);
    const list = it.blend ? blendLists[it.chunk] : opaqueLists[it.chunk];
    const last = (list.count - 1) * 5;
    if (list.count > 0 && list.data[last] === it.variant && list.data[last + 1] === it.bindGroup && list.data[last + 2] === it.geometry
      && list.data[last + 3] + list.data[last + 4] === k) {
      list.data[last + 4]++;
    } else {
      pushDraw(list, it.variant, it.bindGroup, it.geometry, k, 1);
    }
    const tris = arena.geometry.indexCount[it.geometry] / 3;
    chunkTriangles[it.chunk] += tris;
    totalTriangles += tris;
  }
  const records = createBufferWithData(device, mem, 'static instances', f, GPUBufferUsage.STORAGE);
  const transformBuffer = createBufferWithData(device, mem, 'static transforms', data, GPUBufferUsage.STORAGE);
  const orderBuffer = createBufferWithData(device, mem, 'static draw order', order, GPUBufferUsage.STORAGE);
  const bindGroup = device.createBindGroup({
    label: 'draw.static', layout: forward.drawLayout,
    entries: [
      { binding: 0, resource: { buffer: records } },
      { binding: 1, resource: { buffer: transformBuffer } },
      { binding: 2, resource: { buffer: input.jointBuffer } },
      { binding: 3, resource: { buffer: orderBuffer } },
    ],
  });
  // The morph variants' group 2: the same buffers and the deltas and blocks (bundles capture it; the blocks never change).
  const morphBindGroup = mm === null ? null : device.createBindGroup({
    label: 'draw.static.morph', layout: input.morphLayout!,
    entries: [
      { binding: 0, resource: { buffer: records } },
      { binding: 1, resource: { buffer: transformBuffer } },
      { binding: 2, resource: { buffer: input.jointBuffer } },
      { binding: 3, resource: { buffer: orderBuffer } },
      { binding: 4, resource: { buffer: mm.buffer } },
      { binding: 5, resource: { buffer: morphBlocks !== null ? morphBlocks.buffer : createStaticMorphBlocks(device, mem, mm, [], []).buffer } },
    ],
  });
  const resources: DrawResources = {
    pipelines: input.pipelines ?? forward.pipelines, materialBindGroups: materials.bindGroups, frameBindGroup: input.frameBindGroup,
    drawBindGroup: bindGroup, morphDrawBindGroup: morphBindGroup,
    geometry: arena.geometry, vertexBuffers: arena.vertexBuffers, indexBuffers: arena.indexBuffers, secondaryUv: arena.vertexBuffers.length > 2,
    ...(input.hookStreams !== undefined ? { hookStreams: input.hookStreams } : {}),
    ...(input.pages !== undefined ? { vertexPages: input.pages.vertexPages, indexPages: input.pages.indexPages } : {}),
  };
  const record = (list: DrawList, label: string): GPURenderBundle[] | null => {
    if (list.count === 0) return null;
    const enc = device.createRenderBundleEncoder({ label, colorFormats: [input.colorFormat], depthStencilFormat: DEPTH_FORMAT, sampleCount: forward.sampleCount });
    encodeDraws(enc, list, 0, list.count, resources);
    return [enc.finish({ label })];
  };
  const chunkDraws = new Uint32Array(chunkCount);
  let totalDraws = 0;
  const opaqueBundles: (GPURenderBundle[] | null)[] = [], blendBundles: (GPURenderBundle[] | null)[] = [];
  for (let c = 0; c < chunkCount; c++) {
    opaqueBundles.push(record(opaqueLists[c], `static.chunk${c}.opaque`));
    blendBundles.push(record(blendLists[c], `static.chunk${c}.blend`));
    chunkDraws[c] = opaqueLists[c].count + blendLists[c].count;
    totalDraws += chunkDraws[c];
  }
  const bounds = aabb.create();
  for (let c = 0; c < chunkCount; c++) if (!aabb.isEmpty(chunkAabb.subarray(c * 6, c * 6 + 6))) aabb.union(bounds, bounds, chunkAabb.subarray(c * 6, c * 6 + 6));
  return {
    chunkCount, chunkAabb, opaqueBundles, blendBundles, chunkDraws, chunkTriangles, totalDraws, totalTriangles,
    records: items.length, mergedStatics: input.statics.length - plan.instanced.length - plan.spawned.length, bindGroup,
    casterLists: opaqueLists, blendLists, chunkCasts: plan.chunkCasts, chunkVisibility: plan.chunkVisibility, shadowBundles: new Array<GPURenderBundle[] | null>(chunkCount).fill(null),
    shadowDraws: new Uint32Array(chunkCount), bounds, resources,
  };
}

/**
 * Records every casting chunk's depth bundle (load time). `depthPipelines`
 * is indexed by forward variant; `viewGroup` binds the shadow system's
 * current-view uniform as group 0; `materialBindGroups` are the material set's
 * shadowBindGroups, which have the depth pipelines' group-1 layout.
 */
export function recordShadowBundles(
  world: StaticWorld, device: GPUDevice, depthPipelines: GPURenderPipeline[], viewGroup: GPUBindGroup, materialBindGroups: GPUBindGroup[],
): void {
  const resources: DrawResources = { ...world.resources, pipelines: depthPipelines, materialBindGroups, frameBindGroup: viewGroup };
  for (let c = 0; c < world.chunkCount; c++) {
    const list = world.casterLists[c];
    if (list.count === 0 || world.chunkCasts[c] === 0) continue;
    const enc = device.createRenderBundleEncoder({ label: `static.chunk${c}.depth`, colorFormats: [], depthStencilFormat: DEPTH_FORMAT, sampleCount: 1 });
    encodeDraws(enc, list, 0, list.count, resources);
    world.shadowBundles[c] = [enc.finish({ label: `static.chunk${c}.depth` })];
    world.shadowDraws[c] = list.count;
  }
}

/**
 * Frustum test of every chunk AABB (positive-vertex test, far plane skipped:
 * the projection has none). Writes visible chunk indices to `out` and returns
 * their count. Plane coefficients and each plane's positive-vertex offsets
 * are hoisted into locals so the loop does only loads, multiplies and
 * compares (no boxing). `order`, a permutation of the chunk indices, is the
 * order the chunks are tested and written in (default: index order). Allocation-free.
 */
export function cullChunks(world: StaticWorld, planes: Float32Array, out: Int32Array, order: Int32Array | null = null): number {
  const b = world.chunkAabb;
  const a0 = planes[0], b0 = planes[1], c0 = planes[2], d0 = planes[3];
  const a1 = planes[4], b1 = planes[5], c1 = planes[6], d1 = planes[7];
  const a2 = planes[8], b2 = planes[9], c2 = planes[10], d2 = planes[11];
  const a3 = planes[12], b3 = planes[13], c3 = planes[14], d3 = planes[15];
  const a4 = planes[16], b4 = planes[17], c4 = planes[18], d4 = planes[19];
  // Offset of the AABB corner furthest along each plane normal: max (3..5) where the coefficient is ≥ 0.
  const x0 = a0 >= 0 ? 3 : 0, y0 = b0 >= 0 ? 4 : 1, z0 = c0 >= 0 ? 5 : 2;
  const x1 = a1 >= 0 ? 3 : 0, y1 = b1 >= 0 ? 4 : 1, z1 = c1 >= 0 ? 5 : 2;
  const x2 = a2 >= 0 ? 3 : 0, y2 = b2 >= 0 ? 4 : 1, z2 = c2 >= 0 ? 5 : 2;
  const x3 = a3 >= 0 ? 3 : 0, y3 = b3 >= 0 ? 4 : 1, z3 = c3 >= 0 ? 5 : 2;
  const x4 = a4 >= 0 ? 3 : 0, y4 = b4 >= 0 ? 4 : 1, z4 = c4 >= 0 ? 5 : 2;
  const count = world.chunkCount;
  let n = 0;
  for (let i = 0; i < count; i++) {
    const c = order === null ? i : order[i];
    const o = c * 6;
    if (a0 * b[o + x0] + b0 * b[o + y0] + c0 * b[o + z0] + d0 < 0) continue;
    if (a1 * b[o + x1] + b1 * b[o + y1] + c1 * b[o + z1] + d1 < 0) continue;
    if (a2 * b[o + x2] + b2 * b[o + y2] + c2 * b[o + z2] + d2 < 0) continue;
    if (a3 * b[o + x3] + b3 * b[o + y3] + c3 * b[o + z3] + d3 < 0) continue;
    if (a4 * b[o + x4] + b4 * b[o + y4] + c4 * b[o + z4] + d4 < 0) continue;
    out[n++] = c;
  }
  return n;
}

