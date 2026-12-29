// Dynamic instances: anything that moves, appears, disappears or changes tint
// after scene build. Each instance owns a transform slot (the slot index of
// its handle, src/core/handle.ts) and one record per submesh ("item"); records
// and transforms never move while the instance lives, so per frame only what
// changed is uploaded and the CPU work is one pass over the items:
//   1. dirty transforms: the game-written TRS floats are uploaded as they are
//      (a few single writes, one range, or sorted runs) — no per-instance CPU
//      math;
//   2. dirty records (tint, material, spawns): uploaded as sorted runs;
//   3. opaque and mask items are kept sorted by state key, as one segment
//      per key, so culling them, writing the draw order (instance_index →
//      record) and merging equal-state runs into instanced draws is a single
//      loop with no per-frame sort; the keys end with class 3 (solids that
//      cast no shadow, sort.ts), the engine's glass last: the shadow loops stop
//      at casterSegs and a split main pass draws the glass, from glassStart, in
//      its part B (ARCHITECTURE §20);
//   4. visible blended items are radix-sorted far to near and appended; the
//      sort is stable and the blend list kept in slot and submesh order, so
//      items at one distance draw in that order whatever came before.
// Capacities grow by reallocation when spawning finds no free slot or item,
// never in the frame loop.
//
// Lifecycle (ARCHITECTURE §15). Slot 0 is a null instance that is never
// handed out and never visible. despawnDynamic kills the handle at once and
// queues the slot; releaseDynamic (called at the frame's flush point, after
// the game's update and before uploads) points the instance's items at the
// null slot, so the cull loops skip them with the visibility test they
// already make, and puts the slot, still holding its items, into the free
// pool. An instance's items are a chain (itemNext), not a range, so any free
// item serves any spawn and item storage never fragments.
//
// A spawn takes the oldest free slot whose items were made for the same mesh
// and materials: they keep their place in the sorted list and the record
// words that did not change are not uploaded, so steady churn of a few kinds
// of things touches nothing else. Only when no such slot is free does a spawn
// take a free slot of another kind and re-key its items (adding free
// items or giving extra ones back); storage grows only when no slot or item
// is free at all. Re-keyed and new items move into their key's segment one
// at a time (one move per later segment, so a few kinds cost little); when a
// frame would move more than a full rebuild costs, the list is instead
// rebuilt lazily. Removed items left in
// the sorted list are holes; the list is compacted when they exceed a quarter
// of it.
//
// When the scene has shadow views (trackMoves), step 1 also records which
// instances really moved this frame (transform different from the last one
// seen: setTransform with unchanged values does not count) and `epoch` counts
// spawns, removals, visibility flips and tint-alpha changes, so shadow-maps.ts
// can skip views whose casters did not change. A spawn into a reused slot
// always counts as a move, and so does an instance that is shown or whose
// mask is tested with another alpha (changedList): every caster that enters a
// view, or changes in it, is marked in that frame. A removed caster's bounding
// sphere is kept for the views to test (removedSpheres).
//
// Per-axis scale (ARCHITECTURE §5, Instance data). In a scene with
// stretch-capable meshes (SceneOptions.stretch) the set has a stretch region
// (DynamicStretch): the transform buffer holds N slots × 48 B, the 32-B slots
// and then one vec4 of ratios per slot, and the CPU arrays are views of one
// ArrayBuffer laid out the same way, so the ratios go up with the same run
// uploads. Every instance of a mesh SceneOptions.stretch lists draws with the
// twin rows of its mesh (meshes.ts): word 3 of its slot is its largest |axis scale|
// and the ratios hold each axis scale divided by it, so every cull loop reads
// the position and largest axis scale to bound the instance conservatively. Its ratios start at
// 1. A mirror (an odd number of negative ratios) moves its items to the mirror
// rows, whose pipelines have clockwise front faces (setMirrored), as a material
// change re-keys them. Instances of other meshes, and a set without the region,
// use the uniform-scale records and draw rows.
//
// Per-instance UV transform (ARCHITECTURE §5, Instance data; Scene.setUvTransform).
// An instance's (scaleU, scaleV, offsetU, offsetV) is kept as given in
// DynamicUv.values and folded into the uv0 words of each of its records after
// the material's placement (writeItem: foldUv twice; rewriteUv0: the same
// arithmetic): uv0 = instance ∘ material ∘ mesh range, recomposed from those
// three every time a record is written, so values never compound and no shader
// changes. The first call allocates the override storage. A
// spawn (into a reused slot too) or a rewrite starts the instance at the
// identity; kept items whose records still hold their slot's previous
// instance's transform have their uv0 written back at that spawn.
//
// Material swap (ARCHITECTURE §15; Scene.setMaterial, setDynamicMaterial). A live
// instance's submesh takes another of the scene's materials in place: its item
// keeps its geometry row, record and everything in the record but the material
// and the uv0 words (recomposed with the new material's placement), gets the
// new variant, bind group and key, and moves to that key's segment (or between
// the sorted list and the blend list) as a re-keyed spawn moves it; the slot is
// filed under the materials it then holds, so its reuse sees them.
//
// The scene's joint palette allocator (the end of this file) is here too: both renderers and the scene methods load
// this module anyway, and a file of its own cost every 3D start its own chunk.

import type { PipelineLookup, PipelineTable } from './pipeline-table.ts';
import { fail } from '../core/assert.ts';
import { DEFAULT_MAX_INSTANCES, handleSplit, MAX_HANDLE_SLOTS } from '../core/handle.ts';
import { F32, type GpuMemory } from '../gpu/resources.ts';
import type { ResolvedStatic } from './content-defaults.ts';
import { createDrawList, D_FIRST_INSTANCE, D_INSTANCE_COUNT, DRAW_FIELDS, pushDraw, type DrawList } from './draw-list.ts';
import { BASE_VARIANTS, baseVariant, featureIndexOf, holdsWords, isOwnIndex, variantHook, variantOf, variantWord, variantWord2, rowIndexOf, wordIndexOf, type FeatureTable } from './forward-variants.ts';
import {
  ALL_CHANNELS, INSTANCE_BYTES, INSTANCE_FLAG_ATLAS_SHIFT, INSTANCE_FLAG_LIGHTMAP, INSTANCE_FLOATS, I_FLAGS, I_JOINT_OFFSET, I_LIGHTMAP, I_LIGHT_MASK,
  I_MATERIAL, I_POS_OFFSET, I_POS_SCALE, I_TINT, I_TRANSFORM, I_USER, I_UV0,
  STRETCH_BYTES, STRETCH_FLOATS, STRETCH_SLOT_BYTES, TRANSFORM_BYTES, TRANSFORM_FLOATS, foldUv, writeInstanceFloats, writeScaleFromInput, writeTransform,
} from './instance-layout.ts';
import { ALPHA_BLEND, ALPHA_MASK, FEATURE_GLASS, FEATURE_MIRROR, checkMaterialOverride, materialDisplacement, overrideFits, type MaterialSet } from './materials.ts';
import { MESH_FLOATS, MI_UV0, type GeometryTable, type MeshArena } from './meshes.ts';
// Scene lifecycle and attachment code access these parts of the dynamic-set layout through this module.
export { INSTANCE_FLOATS, I_LIGHT_MASK, I_MATERIAL, SCALE_IN, STRETCH_FLOATS, TRANSFORM_FLOATS } from './instance-layout.ts';
export type { MeshArena } from './meshes.ts';
import type { InstanceGroups } from './cull-tree.ts';
import type { Cutoffs } from './cutoff.ts';
import type { InstanceFieldLayout } from './instance-fields.ts';
import type { DynamicMorph, MorphBlockStore, MorphTables, WebGpuMorphStore } from './morph.ts';
// morph.ts's functions: a set has blocks (set.morph) only in a scene that loaded it.
import { morph } from './morph-load.ts';
import { SIGN_F, SIGN_HI, SIGN_I } from './sign-bits.ts';
import { ALL_VISIBILITY, checkVisibilityBits, DEFAULT_VISIBILITY } from '../scene-contract/views.ts';
import { staticAxes, staticUniform } from './static-merge.ts';
import {
  BLEND_KEY, blendDepth, CLASS_NO_CAST, createKeySorter, GLASS_KEY, KEY_BIND_GROUP_BITS, KEY_GEOMETRY_BITS, keyClass, NO_CAST_KEY, signedItemKey, signedStateKey, sortKeys,
  type KeySorter,
} from './sort.ts';

/** Up to this many dirty transforms (and no bulk range) are uploaded one by one, as they come. */
const SPARSE_UPLOADS = 64;
/**
 * Beyond that, dirty elements are sorted into runs; a run absorbs a gap of up
 * to this many unchanged elements (measured in Chrome on the reference
 * machine: about 150 ns per writeBuffer call against 0.1–1 ns per byte).
 */
const TRANSFORM_GAP = 8;
const RECORD_GAP = 2;
/** When the dirty elements fill at least 1/DENSE of their span, the span goes up as one write. */
const DENSE = 4;
/** The never-visible instance that removed items point at. */
export const NULL_SLOT = 0;
/** Per-slot lifecycle state, SLOT_INFO ints per slot in one array, so a spawn or a release touches one cache line for all of it. */
export const SLOT_INFO = 4;
/**
 * The slot's generation count, which does not wrap with the handle: 1, 2, 3 …
 * up to MAX_GENERATION. A handle carries it modulo genLimit (1 … genLimit);
 * the quotient is the handle's epoch (handleEpoch, isAliveSince).
 */
export const S_GEN = 0;
/** Largest generation count a slot stores (Int32): after it the count starts again in epoch 0, the handle's generation continuing. */
export const MAX_GENERATION = 0x7fffffff;
/** Next slot in its free queue (−1: none). */
export const S_NEXT = 1;
/** Signature bucket of the items it holds (−1: none). */
export const S_SIG = 2;
/** Bit 0: spawned with the mesh's own materials; above it: `rebuilds` when the slot was released. */
export const S_STATE = 3;
/** Removed casters whose spheres are tested per shadow view; beyond this every view is refreshed. */
export const REMOVED_SPHERES = 64;
/** Holes (removed items still listed) that force a compaction, at least, and as a fraction of the list. */
const MIN_HOLES = 4096;
const HOLE_SHARE = 4;
/** Incremental list moves allowed per frame beyond the item count before a rebuild is cheaper. */
const LIST_SLACK = 4096;
/**
 * Blended items that may stand out of (slot, submesh) order and are merged back into the blend list
 * one by one; more of them between two prepares (or a rebuild) and the whole list is sorted instead.
 */
export const BLEND_MOVES = 128;
/** A blend list place emptied while the list is put back in order (no item has this index). */
const NO_ITEM = 0xffffffff;
const MAX_SUBMESHES = 255;
const NO_OPTIONS: SpawnOptions = {};

/**
 * The per-axis scale state of a set whose scene has stretch-capable meshes (ARCHITECTURE §5, Instance data). The
 * ratios are a view of the ArrayBuffer that also holds the set's transforms, behind them, as the GPU buffer is laid out.
 */
export interface DynamicStretch {
  /** STRETCH_FLOATS per slot: rx, ry, rz (each scale / the largest |scale|, signed), 0. (1, 1, 1, 0) for a slot never stretched. */
  ratios: Float32Array;
  /** Per slot: 1 when its mesh is listed (its items draw with the twin rows). */
  capable: Uint8Array;
  /** Per slot: 1 while its items draw with the mirror rows (an odd number of negative ratios). */
  mirrored: Uint8Array;
  /** Per slot: 1 while a negative setTransform scale has negated its ratios (writeUniformScale). */
  reflected: Uint8Array;
  /** Slots whose ratios changed: flag per slot, and their list. */
  dirty: Uint8Array;
  dirtyList: Int32Array;
  dirtyCount: number;
  /** Bulk range of changed ratios [rangeFirst, rangeEnd) (markStretchedRange). */
  rangeFirst: number;
  rangeEnd: number;
  /** Per mesh: 1 when SceneOptions.stretch lists it: every instance of it is stretch-capable. */
  readonly listed: Uint8Array;
  /** The arena's rows: a flip moves an item between twinGeometry[mesh] + s and twinGeometry[mesh] + submeshCount + s. */
  readonly geometry: GeometryTable;
  readonly twinGeometry: Int32Array;
  readonly submeshCount: Uint16Array;
}

/**
 * The instance fields of a set whose scene declares them (SceneOptions.instanceFields; instance-fields.ts). The values
 * are a view of the ArrayBuffer that also holds the set's transforms, behind them, as the GPU buffer is laid out: N
 * slots × 32 B, then N blocks of layout.floats floats.
 */
export interface DynamicFields {
  /** layout.floats per slot: the slot's block. */
  values: Float32Array;
  /** With per-axis scale too (layout.both): the region behind the slots as the GPU buffer holds it. */
  region?: Float32Array;
  readonly layout: InstanceFieldLayout;
  /** Validate and pack supplied values before reserving a slot. */
  readonly incoming: Float32Array;
  /** Slots whose block changed: flag per slot, and their list. */
  dirty: Uint8Array;
  dirtyList: Int32Array;
  dirtyCount: number;
  /** Bulk range of changed blocks [rangeFirst, rangeEnd) (markFieldsRange). */
  rangeFirst: number;
  rangeEnd: number;
}

/**
 * Per-instance UV transforms of a set (Scene.setUvTransform), made by the first call; null in a set that never had one.
 */
export interface DynamicUv {
  /** UV_FLOATS per slot: scaleU, scaleV, offsetU, offsetV as last set; (1, 1, 0, 0) for a slot without one. */
  values: Float32Array;
  /** Per slot: 1 while its values are not the identity (its records' uv0 hold them). */
  on: Uint8Array;
}

/** Floats per slot in DynamicUv.values. */
export const UV_FLOATS = 4;

/** What a set with a stretch region needs from the scene's arena, and the meshes SceneOptions.stretch lists. */
export interface StretchSource {
  readonly arena: Pick<MeshArena, 'geometry' | 'twinGeometry' | 'submeshCount'>;
  readonly listed: Uint8Array;
}

/** The stores of a dynamic set (DynamicStores): its instance records, transform slots and draw order. */
export const STORE_RECORDS = 0;
export const STORE_TRANSFORMS = 1;
export const STORE_ORDER = 2;

/**
 * The GPU half of a dynamic set: where its three stores (STORE_*) live and how byte ranges of their CPU copies
 * (records, transforms with the stretch region behind the slots, drawOrder) reach them. The set decides every range
 * and when it goes up, the same on both backends; the stores only move bytes: storage buffers on WebGPU
 * (WebGpuDynamicStores), tables on WebGL 2 (gl/dynamic-tables.ts).
 */
export interface DynamicStores {
  /** queue.writeBuffer's arguments: `bytes` bytes of `data` from byte `dataOffset` into store `store` at `byteOffset`. */
  write(store: number, byteOffset: number, data: ArrayBufferLike, dataOffset: number, bytes: number): void;
  /** Store `store` holds `bytes` bytes from now on, its contents undefined: the set writes back what it keeps. */
  resize(store: number, bytes: number): void;
  /** Called after resizes (and a new joint buffer): remake whatever refers to the stores. */
  rebind(): void;
  /** The morph blocks' store grew (DynamicMorph.replaced): remake whatever binds it. */
  morphGrown?(): void;
}

/** The WebGPU stores: storage buffers and the draw group (group 2) that binds them with the joints. */
export interface WebGpuDynamicStores extends DynamicStores {
  readonly device: GPUDevice;
  readonly mem: GpuMemory;
  readonly layout: GPUBindGroupLayout;
  jointBuffer: GPUBuffer;
  recordBuffer: GPUBuffer;
  transformBuffer: GPUBuffer;
  orderBuffer: GPUBuffer;
  bindGroup: GPUBindGroup;
  /** The set's morph state (DynamicSet.morph), whose buffers the morph group binds; null without morph targets. */
  morph: DynamicMorph<WebGpuMorphStore> | null;
  morphLayout: GPUBindGroupLayout | null;
  morphDeltas: GPUBuffer | null;
  morphBindGroup: GPUBindGroup | null;
}

export interface DynamicSet<S extends DynamicStores = DynamicStores> {
  /** The scene's background (zorzajs/background), drawn after the solids; absent without one. */
  sky?: import('./background-common.ts').BackgroundState;
  /** Copy followed body poses before resolving child transforms. */
  syncFollowers?: () => void;
  /** Write the poses of changed scene groups (scene/groups.ts) before the flush. */
  syncGroups?: () => void;
  /** Release animation players of models removed with their parent at the removal point. */
  releasePlayer?: (slot: number) => void;
  /** Drop a scene object after its animation player has been released. */
  releaseObject?: (slot: number) => void;
  /** The GPU half: WebGpuDynamicStores on WebGPU. */
  readonly stores: S;
  capacity: number;
  /** Slots ever used (high-water mark, the null slot included). */
  count: number;
  /** Live instances. */
  alive: number;
  /**
   * TRANSFORM_FLOATS per slot: px py pz scale | qx qy qz qw. Written by the game. In a set with a stretch region, a view
   * of the start of the ArrayBuffer whose rest holds the ratios (DynamicStretch.ratios).
   */
  transforms: Float32Array;
  tint: Float32Array;
  /**
   * Three user values per slot (SpawnOptions.user, setDynamicUser), copied into each of its records (I_USER); null, and
   * every value 0, until an instance is given some (a scene without user values holds no array for them).
   */
  user: Float32Array | null;
  /** 0 or 1 and no other value: the cull loops add it to their counts instead of branching on it. */
  visible: Uint8Array;
  /**
   * The instance's visibility bits (SpawnOptions.visibility, default DEFAULT_VISIBILITY): a camera view draws it when
   * they overlap its mask (src/scene-contract/views.ts admits). Shadows ignore them. Null, and every instance's bits the default,
   * until one is given others (until then every view's cull reads `visible`).
   */
  visibility: Uint32Array | null;
  /** A view's `visible` with its mask applied (prepareDynamic), made by the first view that needs it. */
  viewVisible: Uint8Array | null;
  /**
   * Per material: the view targets it samples (bit t: TextureDesc.target t of the scene, in content order), or null in
   * a scene without view targets. Set at scene build and cleared per slot on release.
   */
  targetMaterials: Uint32Array | null;
  /** The programs of a scene with a list of SceneOptions.materialPairs (material-pairs.ts); null where it has every pair. */
  pairs: PairCheck | null;
  /**
   * Per view target: the union of the visibility bits of the instances that have drawn with a material sampling it
   * (src/scene-contract/views.ts planViews' samplers). It only grows (a removed instance's bits stay), so a plan made from it
   * may refuse a view list that would now be safe, never admit one that is not. `targetBitsVersion` counts its changes.
   */
  targetBits: Uint32Array;
  targetBitsVersion: number;
  mesh: Int32Array;
  /** Mesh radius plus the slot's largest vertex displacement. Camera and shadow culls share this lookup. */
  cullRadius: Float32Array;
  /** WebGL 2: the centres taken out of statics far from their meshes' origins (gl/static-centre.ts), once one is. */
  centred?: import('./gl/static-centre.ts').StaticCentres;
  /** First item of the slot's chain (itemNext), and the chain's length. */
  firstItem: Uint32Array;
  itemCount: Uint8Array;
  dirty: Uint8Array;
  dirtyList: Int32Array;
  dirtyCount: number;
  /** Bulk dirty range [rangeFirst, rangeEnd) for callers that move many instances. */
  rangeFirst: number;
  rangeEnd: number;
  /** The live handle of each slot (0 while free). */
  handles: Int32Array;
  /**
   * 1 for a slot spawnStatics filled: a static the renderer placed, not one of the game's instances. Scene edits count
   * statics from the content and the game's references from the other live slots (src/scene/edit-references.ts).
   */
  staticSlot: Uint8Array;
  /** Handle split (src/core/handle.ts): slot bits from SceneOptions.maxInstances (and `reserved` where that is large), the rest is the generation. */
  readonly slotBits: number;
  readonly slotMask: number;
  readonly genLimit: number;
  /** Slots this set may ever have (maxInstances + 1: the null slot included, plus `reserved`). */
  readonly maxSlots: number;
  /**
   * Slots for the statics the renderer spawned into the set at build (spawnStatics), on top of the game's maxInstances
   * as far as the handle split allows (createDynamicSetOn widens it for many), so they do not take the game's: alive
   * for the scene's life, no handle held.
   */
  readonly reserved: number;
  /** How many of the live slots hold a static (staticSlot): the build's, less those a scene edit removed, and an edit's. */
  statics: number;
  /** Times a slot's handle generation wrapped (from genLimit back to 1) since creation. */
  wraps: number;
  /** SLOT_INFO ints per slot: S_GEN, S_NEXT, S_SIG, S_STATE. */
  slotInfo: Int32Array;
  /**
   * Free slots, oldest first, in one queue per signature (bucket), linked through S_NEXT. Singly
   * linked: a pop or push touches only the slot itself and the queue's tail, not neighbours in
   * other lists (each one a cache miss under random churn).
   */
  freeCount: number;
  /** Where the search for a free slot of another kind resumes. */
  scanBucket: number;
  readonly sigIds: Map<number, number>;
  sigHead: Int32Array;
  sigTail: Int32Array;
  sigCount: number;
  /** Bucket of each mesh spawned with its own materials (−1: not spawned yet). */
  meshBucket: Int32Array;
  /** A spawn or a rewrite has named materials: from then on an item may hold another material than its mesh's own. */
  overrides: boolean;
  /** Per item: the next item of the same instance, or of the free-item list; −1 ends a chain. */
  itemNext: Int32Array;
  /** Items no slot holds: a list through itemNext. */
  freeItem: number;
  freeItems: number;
  /** Slots despawned since the last flush (their handles are already dead). */
  pending: Int32Array;
  pendingCount: number;
  /** Spawns and releases since the renderer last read them. */
  spawned: number;
  removed: number;
  /** Per item: position in sortedSolid (opaque, mask) or blendItems (blend); −1 when not listed. */
  itemPos: Int32Array;
  /** Segments of sortedSolid, one per state key in ascending order: [segEnd[s − 1], segEnd[s]) holds key segKey[s]. */
  segKey: Uint32Array;
  segEnd: Int32Array;
  segCount: number;
  /**
   * Segments [0, casterSegs) are those of opaque and mask casters' keys (classes 0 and 1); from there on class 3 (sort.ts
   * NO_CAST_KEY), which casts no shadow: the dynamic shadow loops stop here (shadow-maps.ts). Kept with the segments: a
   * segment is made only by listItem and rebuildOrder, and only a rebuild drops one.
   */
  casterSegs: number;
  /** Segments [glassSeg, segCount) are the engine's glass (keys from sort.ts GLASS_KEY), the tail of the solids. */
  glassSeg: number;
  /** Incremental list work this frame (item moves × segments), against the rebuild budget. */
  listOps: number;
  /** Listed items of removed instances. */
  holes: number;
  /** Rebuilds of the sorted list so far. */
  rebuilds: number;
  /** Per slot: 1 when attachments use it as a parent; markDirty counts moves of such slots. */
  parentMark: Uint8Array;
  parentMoves: number;
  // Items (instance × submesh), indexed by record slot.
  itemCapacity: number;
  itemTotal: number;
  itemGeometry: Uint32Array;
  /** The forward variant (forward-variants.ts: feature index × 12 + base variant; custom from 61 440): 16 bits. */
  itemVariant: Uint16Array;
  itemBindGroup: Uint16Array;
  itemBlend: Uint8Array;
  itemKey: Uint32Array;
  itemInstance: Uint32Array;
  /** Opaque and mask items sorted by state key; blended items listed separately. */
  sortedSolid: Uint32Array;
  solidCount: number;
  blendItems: Uint32Array;
  blendCount: number;
  /**
   * The blend list is not in (slot, submesh) order: prepareDynamic puts it back before the far-to-near
   * sort, which is stable, so that order decides between items at the same distance.
   */
  blendOrderDirty: boolean;
  /**
   * While the blend list is out of order: the items that may stand out of it (one moved into a
   * removed item's place, or listed after a later one), the rest being in order; prepareDynamic
   * merges them back. A count above BLEND_MOVES (and a rebuild) sorts the whole list instead.
   * Entries can repeat, or name an item unlisted since.
   */
  blendMoves: Uint32Array;
  blendMoveCount: number;
  orderDirty: boolean;
  records: Float32Array;
  recordsU32: Uint32Array;
  /** Items whose record changed: flag per item, and their list. */
  coldMark: Uint8Array;
  coldList: Int32Array;
  coldCount: number;
  drawOrder: Uint32Array;
  sorter: KeySorter;
  /** Sorts dirty indices into upload runs (sized for slots and items). */
  uploadSorter: KeySorter;
  list: DrawList;
  clusterDraws?: import('./cluster-draws.ts').ClusterDraws;
  /**
   * Draws [0, glassStart) are the solids of a split main pass's part A (opaque and mask, then class-3 solids that are not
   * glass), [glassStart, opaqueEnd) the glass, which part B draws first, and [opaqueEnd, list.count) the blended items.
   * Written by prepareDynamic.
   */
  glassStart: number;
  blendedGlassVisible: boolean;
  opaqueEnd: number;
  /**
   * Morph target blocks (morph.ts) and group 2 of the morph variants (the same buffers and the morph ones), in a
   * scene with morph targets (enableDynamicMorph); null otherwise.
   */
  morph: DynamicMorph | null;
  /**
   * The engine's feature word table (forward-variants.ts featureIndex), which already holds every word the scene's
   * content can draw with: spawns look up the index of a word with a bit above 11 in it. Null in a set made without it.
   */
  readonly features: FeatureTable | null;
  /** Per-axis scale (stretch region), in a scene with stretch-capable meshes; null otherwise. */
  st: DynamicStretch | null;
  /** Instance fields (SceneOptions.instanceFields), in the region behind the transform slots; null in a scene without. */
  fields: DynamicFields | null;
  /** Per-instance UV transforms, from the first setDynamicUvTransform on; null before. */
  uvx: DynamicUv | null;
  /**
   * Stationary instances in a tree (cull-tree.ts), in a scene whose count of them chose it: the opaque cull and the
   * shadow views go through it and give the flat loop's lists. Null: the flat loop.
   */
  groups: InstanceGroups | null;
  /** Size and distance cutoffs (SceneOptions.cutoff, cutoff.ts), applied to camera culls only; null without them. */
  cutoff: Cutoffs | null;
  // Per-frame results
  visibleItems: number;
  culled: number;
  triangles: number;
  transformsUploaded: number;
  uploadBytes: number;
  /** writeBuffer calls of the last prepare. */
  uploadWrites: number;
  /** Casts into shadow maps (SpawnOptions.castShadows, default 1). 0 or 1 and no other value, as `visible`. */
  castShadow: Uint8Array;
  /** Movement tracking for shadow caching (only when trackMoves). */
  trackMoves: boolean;
  /** Last prepared pose, including bulk writes (8 floats per slot). */
  shadowXf: Float32Array;
  /** Per slot in movedList: x, y, z, scale as they were before this frame's change, for the shadow views. */
  shadowFrom: Float32Array;
  /** Prepares that tracked movement so far: the shadow views see from it that they missed one. */
  shadowStep: number;
  /** Instances that moved this frame: flag per slot, and their list. */
  moved: Uint8Array;
  movedList: Int32Array;
  movedCount: number;
  /** Bulk-moved range of this frame [movedRangeFirst, movedRangeEnd) (not compared). */
  movedRangeFirst: number;
  movedRangeEnd: number;
  /**
   * Casters whose shadow changed since the last prepare while their transform did not (shown, or a
   * mask tested with another alpha): flag per slot, and their list. The next prepare counts them as moved.
   */
  changed: Uint8Array;
  changedList: Int32Array;
  changedCount: number;
  /** Debug: false leaves those casters unmarked, to show the cases that need the mark (examples/lifecycle, mode=shadow). */
  markChanges: boolean;
  /** Bounding spheres (x, y, z, r) of casters removed since shadows last looked; overflow: too many to list. */
  readonly removedSpheres: Float32Array;
  removedCount: number;
  removedOverflow: boolean;
  /** Bumped by spawns, removals, visibility changes and tint-alpha changes. */
  epoch: number;
  /** CPU ms of the last prepare, split. */
  msTransforms: number;
  msCull: number;
  msSort: number;
  msWrite: number;
}

function grownF32(a: Float32Array, n: number): Float32Array { const b = new Float32Array(n); b.set(a.subarray(0, Math.min(a.length, n))); return b; }
function grownU32(a: Uint32Array, n: number): Uint32Array { const b = new Uint32Array(n); b.set(a.subarray(0, Math.min(a.length, n))); return b; }
function grownI32(a: Int32Array, n: number, fill: number): Int32Array { const b = new Int32Array(n).fill(fill); b.set(a.subarray(0, Math.min(a.length, n))); return b; }
function grownU8(a: Uint8Array, n: number): Uint8Array { const b = new Uint8Array(n); b.set(a.subarray(0, Math.min(a.length, n))); return b; }

function emptySlotInfo(n: number): Int32Array {
  const a = new Int32Array(n * SLOT_INFO);
  for (let s = 0; s < n; s++) { a[s * SLOT_INFO + S_NEXT] = -1; a[s * SLOT_INFO + S_SIG] = -1; }
  return a;
}

/** Doubles the room for segments, keeping those there. */
function growSegments(set: DynamicSet): void {
  const k = new Uint32Array(set.segKey.length * 2), e = new Int32Array(set.segKey.length * 2);
  k.set(set.segKey); e.set(set.segEnd); set.segKey = k; set.segEnd = e;
}

/** Stretch ratios of 1 on every axis for slots [from, to). */
function unitRatios(r: Float32Array, from: number, to: number): void {
  for (let h = from; h < to; h++) { r[h * 4] = 1; r[h * 4 + 1] = 1; r[h * 4 + 2] = 1; }
}

function identityTransforms(t: Float32Array, from: number, to: number): void {
  for (let h = from; h < to; h++) { t[h * TRANSFORM_FLOATS + 3] = 1; t[h * TRANSFORM_FLOATS + 7] = 1; }
}

/**
 * Gives the set morph target blocks on any backend (a scene with morph targets, at build): `mm` the scene's tables,
 * `makeStore` the GPU copy of the blocks (the stores' morphGrown is called when it grows). Load time.
 */
export function enableDynamicMorphOn<S extends DynamicStores>(set: DynamicSet<S>, mm: MorphTables, makeStore: (bytes: number) => MorphBlockStore): void {
  set.morph = morph!.createDynamicMorph(mm, set.capacity, 16, makeStore);
}

/** The stretch state of a set of `n` slots whose transforms are the first n × 32 B of `buffer` (n × 48 B). */
function createDynamicStretch(buffer: ArrayBuffer, n: number, source: StretchSource): DynamicStretch {
  const ratios = new Float32Array(buffer, n * TRANSFORM_BYTES, n * STRETCH_FLOATS);
  unitRatios(ratios, 0, n);
  return {
    ratios, capable: new Uint8Array(n), mirrored: new Uint8Array(n), reflected: new Uint8Array(n),
    dirty: new Uint8Array(n), dirtyList: new Int32Array(n), dirtyCount: 0, rangeFirst: 0, rangeEnd: 0,
    listed: source.listed,
    geometry: source.arena.geometry, twinGeometry: source.arena.twinGeometry, submeshCount: source.arena.submeshCount,
  };
}

/**
 * createDynamicSet (dynamic-draws-webgpu.ts) on any backend: `makeStores` makes the set's stores with their first sizes in bytes (records,
 * transforms with the stretch region, draw order).
 */
export function createDynamicSetOn<S extends DynamicStores>(
  makeStores: (recordBytes: number, transformBytes: number, orderBytes: number) => S, capacity: number, itemCapacity: number,
  maxInstances?: number, features: FeatureTable | null = null, stretch: StretchSource | null = null, reserved = 0,
  fields: InstanceFieldLayout | null = null,
): DynamicSet<S> {
  const most = maxInstances ?? Math.max(DEFAULT_MAX_INSTANCES, capacity);
  // The split is the game's maximum alone, so the reserved slots take no generation bit from its handles, unless they
  // would leave the game less than half of that maximum: then the handle holds both.
  let split = handleSplit(most);
  if (2 ** split.slotBits - 1 - reserved < most / 2) {
    if (reserved >= MAX_HANDLE_SLOTS) fail(`createScene: ${reserved} static instances; a scene holds ${MAX_HANDLE_SLOTS - 1}`);
    split = handleSplit(Math.min(most + reserved, MAX_HANDLE_SLOTS));
  }
  const maxSlots = Math.min(2 ** split.slotBits, most + 1 + reserved);
  const n = Math.min(maxSlots, Math.max(1, capacity) + 1), ic = Math.max(1, itemCapacity);
  const records = new Float32Array(ic * INSTANCE_FLOATS);
  // With a stretch region or instance fields the transforms are the start of an ArrayBuffer laid out as the GPU buffer:
  // slots, then the ratios or the field blocks (both: instance-fields.ts places the region).
  const slotBytes = slotBytesOf(stretch !== null, fields);
  const transforms = slotBytes === TRANSFORM_BYTES ? new Float32Array(n * TRANSFORM_FLOATS) : new Float32Array(new ArrayBuffer(n * slotBytes), 0, n * TRANSFORM_FLOATS);
  identityTransforms(transforms, 0, n);
  const sigs = 16;
  const set = {
    stores: makeStores(ic * INSTANCE_BYTES, n * slotBytes, ic * 4), capacity: n, count: 1, alive: 0,
    transforms, tint: new Float32Array(n * 4).fill(1), user: null,
    visible: new Uint8Array(n), visibility: null, viewVisible: null,
    targetMaterials: null, pairs: null, targetBits: new Uint32Array(0), targetBitsVersion: 0, mesh: new Int32Array(n), cullRadius: new Float32Array(n),
    firstItem: new Uint32Array(n), itemCount: new Uint8Array(n),
    dirty: new Uint8Array(n), dirtyList: new Int32Array(n), dirtyCount: 0, rangeFirst: 0, rangeEnd: 0,
    handles: new Int32Array(n), staticSlot: new Uint8Array(n), slotBits: split.slotBits, slotMask: 2 ** split.slotBits - 1, genLimit: split.genLimit, maxSlots, reserved, statics: 0, wraps: 0,
    slotInfo: emptySlotInfo(n), freeCount: 0, scanBucket: 0,
    sigIds: new Map<number, number>(), sigHead: new Int32Array(sigs).fill(-1), sigTail: new Int32Array(sigs).fill(-1), sigCount: 0,
    meshBucket: new Int32Array(0), overrides: false,
    itemNext: new Int32Array(ic).fill(-1), freeItem: -1, freeItems: 0,
    pending: new Int32Array(n), pendingCount: 0, spawned: 0, removed: 0,
    itemPos: new Int32Array(ic).fill(-1), segKey: new Uint32Array(16), segEnd: new Int32Array(16), segCount: 0, casterSegs: 0, glassSeg: 0, listOps: 0,
    holes: 0, rebuilds: 0, parentMark: new Uint8Array(n), parentMoves: 0,
    itemCapacity: ic, itemTotal: 0,
    itemGeometry: new Uint32Array(ic), itemVariant: new Uint16Array(ic), itemBindGroup: new Uint16Array(ic),
    itemBlend: new Uint8Array(ic), itemKey: new Uint32Array(ic), itemInstance: new Uint32Array(ic),
    sortedSolid: new Uint32Array(ic), solidCount: 0, blendItems: new Uint32Array(ic), blendCount: 0, blendOrderDirty: false,
    blendMoves: new Uint32Array(BLEND_MOVES), blendMoveCount: 0, orderDirty: false,
    records, recordsU32: new Uint32Array(records.buffer), coldMark: new Uint8Array(ic), coldList: new Int32Array(ic), coldCount: 0,
    drawOrder: new Uint32Array(ic), sorter: createKeySorter(ic), uploadSorter: createKeySorter(Math.max(n, ic)),
    list: createDrawList(ic), glassStart: 0, blendedGlassVisible: false, opaqueEnd: 0,
    morph: null, features,
    st: stretch === null ? null : createDynamicStretch(transforms.buffer as ArrayBuffer, n, stretch), uvx: null,
    fields: fields === null ? null : createDynamicFields(transforms.buffer as ArrayBuffer, n, fields),
    groups: null, cutoff: null, visibleItems: 0, culled: 0, triangles: 0, transformsUploaded: 0, uploadBytes: 0, uploadWrites: 0,
    castShadow: new Uint8Array(n), trackMoves: false, shadowXf: new Float32Array(n * TRANSFORM_FLOATS), shadowFrom: new Float32Array(n * 4), shadowStep: 0,
    moved: new Uint8Array(n), movedList: new Int32Array(n), movedCount: 0, movedRangeFirst: 0, movedRangeEnd: 0,
    changed: new Uint8Array(n), changedList: new Int32Array(n), changedCount: 0, markChanges: true,
    // −0: a double field from the start; churn bumps it thousands of times a frame, past 2^31 within hours.
    removedSpheres: new Float32Array(REMOVED_SPHERES * 4), removedCount: 0, removedOverflow: false, epoch: -0,
    msTransforms: 0, msCull: 0, msSort: 0, msWrite: 0,
  } satisfies DynamicSet<S>;
  // The ratios every slot starts with, (1, 1, 1, 0), on the GPU too: a spawn uploads them only when they differ.
  if (set.st !== null) set.stores.write(STORE_TRANSFORMS, n * TRANSFORM_BYTES, transforms.buffer, n * TRANSFORM_BYTES, n * STRETCH_BYTES);
  // Every slot's block starts at the defaults, on the GPU too.
  if (set.fields !== null) set.stores.write(STORE_TRANSFORMS, n * TRANSFORM_BYTES, transforms.buffer, n * TRANSFORM_BYTES, n * fields!.floats * 4);
  fields?.both?.place(set);
  return set;
}

/** Bytes a slot takes in the transform buffer: its transform, and behind all slots its ratios, field block or both. */
function slotBytesOf(stretch: boolean, fields: InstanceFieldLayout | null): number {
  return fields !== null ? TRANSFORM_BYTES + fields.vec4s * 16 : stretch ? STRETCH_SLOT_BYTES : TRANSFORM_BYTES;
}

/** The field state of a set of `n` slots whose transforms are the first n × 32 B of `buffer`, every block at the defaults. */
function createDynamicFields(buffer: ArrayBuffer, n: number, layout: InstanceFieldLayout): DynamicFields {
  const values = layout.both ? new Float32Array(n * layout.floats) : new Float32Array(buffer, n * TRANSFORM_BYTES, n * layout.floats);
  for (let h = 0; h < n; h++) values.set(layout.defaults, h * layout.floats);
  return { values, layout, incoming: new Float32Array(layout.floats), dirty: new Uint8Array(n), dirtyList: new Int32Array(n), dirtyCount: 0, rangeFirst: 0, rangeEnd: 0 };
}

/** Reallocates the transforms and field blocks of a set with fields as one ArrayBuffer of the new capacity. */
function growFields(set: DynamicSet, fl: DynamicFields, old: number, capacity: number): void {
  const floats = fl.layout.floats;
  const buffer = new ArrayBuffer(capacity * (TRANSFORM_BYTES + floats * 4));
  const transforms = new Float32Array(buffer, 0, capacity * TRANSFORM_FLOATS);
  transforms.set(set.transforms);
  set.transforms = transforms;
  const values = new Float32Array(buffer, capacity * TRANSFORM_BYTES, capacity * floats);
  values.set(fl.values);
  for (let h = old; h < capacity; h++) values.set(fl.layout.defaults, h * floats);
  fl.values = values;
  fl.dirty = grownU8(fl.dirty, capacity);
  const dl = new Int32Array(capacity); dl.set(fl.dirtyList.subarray(0, fl.dirtyCount)); fl.dirtyList = dl;
}

/** Queues slot h's field block for upload (allocation-free). */
function markFieldsDirty(fl: DynamicFields, h: number): void {
  if (fl.dirty[h] !== 0) return;
  fl.dirty[h] = 1;
  fl.dirtyList[fl.dirtyCount++] = h;
}

/** setDynamicField's numbers (no boxed doubles across a call). */
const fieldIn = new Float64Array(4);
export { fieldIn as FIELD_IN };

/**
 * Scene.setField: field `name` of slot h's block, `x` for an f32 up to `x, y, z, w` for a vec4f; uploaded with the next
 * prepare when a float changed. Throws in a scene without the field or on a missing or non-finite number.
 * Allocation-free.
 */
export function setDynamicField(set: DynamicSet, h: number, name: string, x: number, y?: number, z?: number, w?: number): void {
  const a = fieldIn;
  a[0] = x; a[1] = y ?? Number.NaN; a[2] = z ?? Number.NaN; a[3] = w ?? Number.NaN;
  writeDynamicField(set, h, name);
}

/** setDynamicField with x, y, z, w in fieldIn (FIELD_IN): NaN for a number not given. */
export function writeDynamicField(set: DynamicSet, h: number, name: string): void {
  const fl = set.fields, a = fieldIn;
  if (fl === null) fail(`setField: the scene declares no instance fields (SceneOptions.instanceFields)`);
  const fields = fl.layout.fields;
  let f = -1;
  for (let k = 0; k < fields.length; k++) if (fields[k].name === name) { f = k; break; }
  if (f < 0) fail(`setField: '${String(name)}' is not one of the scene's instance fields`);
  const field = fields[f], width = field.width;
  for (let k = 0; k < width; k++) if (!Number.isFinite(a[k])) fail(`setField: ${name} is a ${field.type}: ${width} finite numbers`);
  const values = fl.values, at = h * fl.layout.floats + field.offset;
  let changed = false;
  for (let k = 0; k < width; k++) {
    const v = Math.fround(a[k]);
    if (values[at + k] !== v) { values[at + k] = v; changed = true; }
  }
  if (changed) markFieldsDirty(fl, h);
}

/** Marks the intersection with the slot range. Returns the clipped end, or 0 for an empty or invalid range. */
function markRange(range: { rangeFirst: number; rangeEnd: number }, first: number, count: number, limit: number): number {
  const end = Math.min(limit, first + count);
  first = Math.max(0, first);
  if (!(end > first) || !Number.isInteger(first) || !Number.isInteger(end)) return 0;
  if (range.rangeEnd <= range.rangeFirst) {
    range.rangeFirst = first;
    range.rangeEnd = end;
  } else {
    range.rangeFirst = Math.min(range.rangeFirst, first);
    range.rangeEnd = Math.max(range.rangeEnd, end);
  }
  return end;
}

/** Queues written slots of the bulk field view for the next prepare. O(1), allocation-free. */
export function markFieldsRange(set: DynamicSet, first: number, count: number): void {
  if (set.fields !== null) markRange(set.fields, first, count, set.count);
}

/** Uploads the dirty field blocks and the bulk range, with the transforms' run rule, behind the slots. Allocation-free. */
function uploadFields(set: DynamicSet, fl: DynamicFields): number {
  const list = fl.dirtyList, n = fl.dirtyCount;
  for (let k = 0; k < n; k++) fl.dirty[list[k]] = 0;
  const bytes = uploadRuns(set, STORE_TRANSFORMS, set.transforms.buffer, fl.layout.vec4s * 16, list, n, fl.rangeFirst, fl.rangeEnd, TRANSFORM_GAP, set.capacity * TRANSFORM_BYTES);
  fl.dirtyCount = 0;
  fl.rangeFirst = 0; fl.rangeEnd = 0;
  return bytes;
}

/** Reallocates instance storage (only when no slot is free). Contents are kept; GPU buffers are re-uploaded. */
function growInstances(set: DynamicSet, capacity: number): void {
  const old = set.capacity;
  if (old >= set.maxSlots) fail(`spawn: more than ${set.maxSlots - 1 - set.reserved} dynamic instances (raise SceneOptions.maxInstances)`);
  capacity = Math.min(set.maxSlots, capacity);
  set.capacity = capacity;
  if (set.st !== null) growStretch(set, set.st, old, capacity);
  if (set.fields !== null) growFields(set, set.fields, old, capacity);
  else if (set.st === null) set.transforms = grownF32(set.transforms, capacity * TRANSFORM_FLOATS);
  identityTransforms(set.transforms, old, capacity);
  set.tint = grownF32(set.tint, capacity * 4); set.tint.fill(1, old * 4);
  if (set.user !== null) set.user = grownF32(set.user, capacity * 3);
  set.visible = grownU8(set.visible, capacity);
  if (set.visibility !== null) { set.visibility = grownU32(set.visibility, capacity); set.visibility.fill(DEFAULT_VISIBILITY, old); }
  if (set.viewVisible !== null) set.viewVisible = grownU8(set.viewVisible, capacity);
  const m = new Int32Array(capacity); m.set(set.mesh); set.mesh = m;
  set.cullRadius = grownF32(set.cullRadius, capacity);
  set.firstItem = grownU32(set.firstItem, capacity);
  set.itemCount = grownU8(set.itemCount, capacity);
  set.dirty = grownU8(set.dirty, capacity);
  const dl = new Int32Array(capacity); dl.set(set.dirtyList.subarray(0, set.dirtyCount)); set.dirtyList = dl;
  const hs = new Int32Array(capacity); hs.set(set.handles); set.handles = hs;
  set.staticSlot = grownU8(set.staticSlot, capacity);
  const si = emptySlotInfo(capacity); si.set(set.slotInfo); set.slotInfo = si;
  const pd = new Int32Array(capacity); pd.set(set.pending.subarray(0, set.pendingCount)); set.pending = pd;
  set.parentMark = grownU8(set.parentMark, capacity);
  set.castShadow = grownU8(set.castShadow, capacity);
  set.shadowXf = grownF32(set.shadowXf, capacity * TRANSFORM_FLOATS);
  set.shadowFrom = grownF32(set.shadowFrom, capacity * 4);
  set.moved = grownU8(set.moved, capacity);
  const ml = new Int32Array(capacity); ml.set(set.movedList.subarray(0, set.movedCount)); set.movedList = ml;
  set.changed = grownU8(set.changed, capacity);
  const cl = new Int32Array(capacity); cl.set(set.changedList.subarray(0, set.changedCount)); set.changedList = cl;
  set.uploadSorter = createKeySorter(Math.max(capacity, set.itemCapacity));
  if (set.morph !== null) morph!.growMorphSlots(set.morph, capacity);
  if (set.uvx !== null) growUv(set.uvx, old, capacity);
  const slotBytes = slotBytesOf(set.st !== null, set.fields === null ? null : set.fields.layout);
  set.stores.resize(STORE_TRANSFORMS, capacity * slotBytes);
  set.stores.write(STORE_TRANSFORMS, 0, set.transforms.buffer, 0, set.count * TRANSFORM_BYTES);
  // The region moved to byte 32 · capacity; all of it goes up, as the shader finds it through arrayLength.
  if (set.st !== null) set.stores.write(STORE_TRANSFORMS, capacity * TRANSFORM_BYTES, set.transforms.buffer, capacity * TRANSFORM_BYTES, capacity * STRETCH_BYTES);
  // So did the field blocks: all of them go up, as the shader finds them through arrayLength too.
  if (set.fields !== null) {
    set.stores.write(STORE_TRANSFORMS, capacity * TRANSFORM_BYTES, set.transforms.buffer, capacity * TRANSFORM_BYTES, capacity * set.fields.layout.floats * 4);
    const fl = set.fields;
    for (let k = 0; k < fl.dirtyCount; k++) fl.dirty[fl.dirtyList[k]] = 0;
    fl.dirtyCount = 0; fl.rangeFirst = 0; fl.rangeEnd = 0;
  }
  set.fields?.layout.both?.place(set);
  set.stores.rebind();
}

/** Reallocates the transforms and ratios of a set with a stretch region as one ArrayBuffer of the new capacity. */
function growStretch(set: DynamicSet, st: DynamicStretch, old: number, capacity: number): void {
  const buffer = new ArrayBuffer(capacity * STRETCH_SLOT_BYTES);
  const transforms = new Float32Array(buffer, 0, capacity * TRANSFORM_FLOATS);
  transforms.set(set.transforms);
  set.transforms = transforms;
  const ratios = new Float32Array(buffer, capacity * TRANSFORM_BYTES, capacity * STRETCH_FLOATS);
  ratios.set(st.ratios);
  unitRatios(ratios, old, capacity);
  st.ratios = ratios;
  st.capable = grownU8(st.capable, capacity);
  st.mirrored = grownU8(st.mirrored, capacity);
  st.reflected = grownU8(st.reflected, capacity);
  st.dirty = grownU8(st.dirty, capacity);
  const dl = new Int32Array(capacity); dl.set(st.dirtyList.subarray(0, st.dirtyCount)); st.dirtyList = dl;
}

/** Per-instance UV state for `n` slots, every one at the identity. */
function createDynamicUv(n: number): DynamicUv {
  const values = new Float32Array(n * UV_FLOATS);
  for (let h = 0; h < n; h++) { values[h * UV_FLOATS] = 1; values[h * UV_FLOATS + 1] = 1; }
  return { values, on: new Uint8Array(n) };
}

/** Reallocates the per-instance UV state for `capacity` slots; the new ones start at the identity. */
function growUv(uv: DynamicUv, old: number, capacity: number): void {
  const values = grownF32(uv.values, capacity * UV_FLOATS);
  for (let h = old; h < capacity; h++) { values[h * UV_FLOATS] = 1; values[h * UV_FLOATS + 1] = 1; }
  uv.values = values;
  uv.on = grownU8(uv.on, capacity);
}

function growItems(set: DynamicSet, capacity: number): void {
  set.itemCapacity = capacity;
  set.itemGeometry = grownU32(set.itemGeometry, capacity);
  const v = new Uint16Array(capacity); v.set(set.itemVariant); set.itemVariant = v;
  const b = new Uint16Array(capacity); b.set(set.itemBindGroup); set.itemBindGroup = b;
  set.itemBlend = grownU8(set.itemBlend, capacity);
  set.itemKey = grownU32(set.itemKey, capacity);
  set.itemInstance = grownU32(set.itemInstance, capacity);
  set.itemNext = grownI32(set.itemNext, capacity, -1);
  set.itemPos = grownI32(set.itemPos, capacity, -1);
  set.coldMark = grownU8(set.coldMark, capacity);
  const cl = new Int32Array(capacity); cl.set(set.coldList.subarray(0, set.coldCount)); set.coldList = cl;
  set.sortedSolid = new Uint32Array(capacity);
  set.blendItems = new Uint32Array(capacity);
  set.orderDirty = true;
  set.records = grownF32(set.records, capacity * INSTANCE_FLOATS);
  set.recordsU32 = new Uint32Array(set.records.buffer);
  set.drawOrder = new Uint32Array(capacity);
  set.sorter = createKeySorter(capacity);
  set.uploadSorter = createKeySorter(Math.max(set.capacity, capacity));
  set.list = createDrawList(capacity);
  set.stores.resize(STORE_RECORDS, capacity * INSTANCE_BYTES);
  set.stores.resize(STORE_ORDER, capacity * 4);
  set.stores.write(STORE_RECORDS, 0, set.records.buffer, 0, set.itemTotal * INSTANCE_BYTES);
  set.stores.rebind();
}

export interface SpawnOptions {
  /** Per-submesh material overrides (scene material indices); default: the mesh's. */
  materials?: readonly number[];
  tint?: ArrayLike<number>;
  /** Three values portable hooks read as `user` (default 0, 0, 0; Scene.setUser). */
  user?: ArrayLike<number>;
  /** Values of the scene's instance fields (SceneOptions.instanceFields), by name; the others take their defaults. */
  fields?: Readonly<Record<string, number | readonly number[]>>;
  /** Light channels the instance receives (bit i = channel i); default all. */
  lightMask?: number;
  /** First joint of this instance in the scene joint buffer (skinned meshes). */
  jointOffset?: number;
  visible?: boolean;
  /** Draw into shadow maps (default true; blended materials never cast). */
  castShadows?: boolean;
  /**
   * Visibility bits (default DEFAULT_VISIBILITY, 1): a camera view draws the instance when they overlap the view's mask
   * (src/scene-contract/views.ts). Not 0. Shadows and light channels ignore them.
   */
  visibility?: number;
  /** Morph weights of a mesh with morph targets, one per target (default: MorphDesc.weights); later ones: setMorphWeights. */
  morphWeights?: ArrayLike<number>;
}

/** Queues item `it`'s record for upload. */
export function markCold(set: DynamicSet, it: number): void {
  if (set.coldMark[it] !== 0) return;
  set.coldMark[it] = 1;
  set.coldList[set.coldCount++] = it;
}

/** Marks one instance's transform as changed (allocation-free). */
export function markDirty(set: DynamicSet, h: number): void {
  if (set.dirty[h] !== 0) return;
  set.dirty[h] = 1;
  set.dirtyList[set.dirtyCount++] = h;
  set.parentMoves += set.parentMark[h];
}

/** Marks instances [first, first + count) as changed: for callers that move many at once. */
export function markDirtyRange(set: DynamicSet, first: number, count: number): void {
  const start = set.rangeFirst, end = set.rangeEnd;
  if (end > start && (first > end || first + count < start)) {
    const stop = Math.min(set.count, first + count);
    first = Math.max(0, first);
    if (!(stop > first) || !Number.isInteger(first) || !Number.isInteger(stop)) return;
    // Keep the longer run contiguous. The normal sparse path deduplicates
    // the other slots, tracks parents and decides which gaps to upload.
    if (stop - first <= end - start) {
      for (let h = first; h < stop; h++) markDirty(set, h);
    } else {
      for (let h = start; h < end; h++) markDirty(set, h);
      set.rangeFirst = first;
      set.rangeEnd = stop;
    }
    return;
  }
  markRange(set, first, count, set.count);
}

/** The slot of a live handle, or −1. */
export function liveSlot(set: DynamicSet, handle: number): number {
  const slot = handle & set.slotMask;
  return handle > 0 && slot < set.capacity && set.handles[slot] === handle ? slot : -1;
}

/**
 * The epoch of a live handle: how many times its slot's handle generations
 * had wrapped when this instance was spawned (0 until the first wrap), or −1
 * for a dead handle. Kept with the handle, it tells this instance apart from
 * a later one that happens to get the same handle (isAliveSince). O(1).
 */
export function handleEpoch(set: DynamicSet, handle: number): number {
  const slot = liveSlot(set, handle);
  return slot < 0 ? -1 : ((set.slotInfo[slot * SLOT_INFO + S_GEN] - 1) / set.genLimit) | 0;
}

/**
 * True while `handle` names the instance it named when `epoch` was taken
 * with handleEpoch: alive, and not a later instance whose handle repeats
 * this one after a wrap. Exact until the slot's generation count itself
 * starts again (MAX_GENERATION spawns into that one slot). O(1).
 */
export function isAliveSince(set: DynamicSet, handle: number, epoch: number): boolean {
  const slot = liveSlot(set, handle);
  return slot >= 0 && set.slotInfo[slot * SLOT_INFO + S_GEN] === epoch * set.genLimit + (handle >>> set.slotBits);
}

/** Hash of the mesh and the material of every submesh: what decides the items' sort keys. */
function signatureOf(arena: MeshArena, mesh: number, materials: readonly number[] | undefined): number {
  const subs = arena.submeshCount[mesh], g0 = arena.firstGeometry[mesh];
  let h = Math.imul(mesh + 1, 0x9e3779b1);
  for (let s = 0; s < subs; s++) {
    const m = materials !== undefined && s < materials.length ? materials[s] : arena.geometry.material[g0 + s];
    h = Math.imul(h ^ (m + 0x632be5ab), 0x85ebca6b);
    h ^= h >>> 13;
  }
  // 30 bits: a small integer, so the map lookup never boxes it.
  return (h ^ (h >>> 16)) & 0x3fffffff;
}

/** Bucket of a signature; a new bucket only for a signature never spawned before. */
function bucketOf(set: DynamicSet, sig: number): number {
  const b = set.sigIds.get(sig);
  if (b !== undefined) return b;
  const id = set.sigCount++;
  set.sigIds.set(sig, id);
  if (id >= set.sigHead.length) { set.sigHead = grownI32(set.sigHead, id * 2, -1); set.sigTail = grownI32(set.sigTail, id * 2, -1); }
  return id;
}

/** Appends a released slot to its signature's queue (newest last). */
function pushFree(set: DynamicSet, slot: number): void {
  const info = set.slotInfo, o = slot * SLOT_INFO, b = info[o + S_SIG], tail = set.sigTail[b];
  info[o + S_NEXT] = -1;
  // The release epoch: a rebuild after it unlists the slot's items (they are holes until then). A negative one is a
  // scene edit's mark (edit-dynamic.ts forgetReleasedItems) on a removal that was still waiting: it stays.
  if (info[o + S_STATE] >= 0) info[o + S_STATE] = (info[o + S_STATE] & 1) | (set.rebuilds << 1);
  if (tail >= 0) info[tail * SLOT_INFO + S_NEXT] = slot; else set.sigHead[b] = slot;
  set.sigTail[b] = slot;
  set.freeCount++;
}

/** Takes the oldest free slot of bucket b (which must hold one). */
function popFree(set: DynamicSet, b: number): number {
  const slot = set.sigHead[b], o = slot * SLOT_INFO, next = set.slotInfo[o + S_NEXT];
  set.sigHead[b] = next;
  if (next < 0) set.sigTail[b] = -1;
  set.slotInfo[o + S_NEXT] = -1;
  set.freeCount--;
  return slot;
}

/** A bucket holding a free slot (freeCount > 0), searched round-robin. */
function anyFreeBucket(set: DynamicSet): number {
  const n = set.sigCount;
  let b = set.scanBucket;
  for (let k = 0; k < n; k++, b = b + 1 === n ? 0 : b + 1) if (set.sigHead[b] >= 0) { set.scanBucket = b; return b; }
  return -1;
}

/** An item no slot holds: a free one, else new storage. */
function takeItem(set: DynamicSet): number {
  const it = set.freeItem;
  if (it >= 0) {
    set.freeItem = set.itemNext[it];
    set.itemNext[it] = -1;
    set.freeItems--;
    return it;
  }
  if (set.itemTotal >= set.itemCapacity) growItems(set, Math.max(set.itemCapacity * 2, set.itemTotal + 1));
  return set.itemTotal++;
}

/**
 * Whether a free slot's items were made for `mesh` with these materials and are still listed
 * (signatures can collide). A slot spawned with its mesh's own materials matches on the mesh alone,
 * so its item records are not read; a rebuild since its release unlisted its items.
 */
function itemsMatch(set: DynamicSet, arena: MeshArena, slot: number, mesh: number, materials: readonly number[] | undefined, stretch: boolean): boolean {
  const state = set.slotInfo[slot * SLOT_INFO + S_STATE];
  if ((state >> 1) !== set.rebuilds) return false;
  // A slot of a listed mesh released mirrored holds its items on the mirror rows, which a spawn rewrites.
  if (materials === undefined && (state & 1) !== 0) return set.mesh[slot] === mesh && (!stretch || set.st!.mirrored[slot] === 0);
  const subs = arena.submeshCount[mesh];
  if (set.itemCount[slot] !== subs) return false;
  const g0 = stretch ? arena.twinGeometry[mesh] : arena.firstGeometry[mesh];
  let it = set.firstItem[slot];
  for (let s = 0; s < subs; s++, it = set.itemNext[it]) {
    const m = materials !== undefined && s < materials.length ? materials[s] : arena.geometry.material[g0 + s];
    if (set.itemGeometry[it] !== g0 + s || set.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL] !== m) return false;
  }
  return true;
}

/** Per-instance state of a new instance on `slot` (a reused slot starts like a new one): visibility, shadows, tint, identity transform. */
function initInstance(set: DynamicSet, slot: number, mesh: number, opts: SpawnOptions, packed?: Float32Array): void {
  set.mesh[slot] = mesh;
  // The truth value, absent meaning shown: `visible: 0` from plain JavaScript hides it as `false` does.
  set.visible[slot] = opts.visible === undefined || opts.visible ? 1 : 0;
  const bits = opts.visibility === undefined ? DEFAULT_VISIBILITY : opts.visibility >>> 0;
  if (set.visibility !== null) set.visibility[slot] = bits;
  else if (bits !== DEFAULT_VISIBILITY) (set.visibility = new Uint32Array(set.capacity).fill(DEFAULT_VISIBILITY))[slot] = bits;
  set.castShadow[slot] = opts.castShadows === false ? 0 : 1;
  const tint = set.tint, ti = slot * 4, src = opts.tint;
  for (let k = 0; k < 4; k++) tint[ti + k] = src !== undefined && k < src.length ? src[k] : 1;
  const ui = slot * 3, us = opts.user;
  const user = us !== undefined ? set.user ??= new Float32Array(set.capacity * 3) : set.user;
  if (user !== null) for (let k = 0; k < 3; k++) user[ui + k] = us !== undefined && k < us.length ? us[k] : 0;
  // A reused slot's block goes back to the defaults before the spawn's own fields.
  const fl = set.fields;
  if (fl !== null) {
    const at = slot * fl.layout.floats;
    fl.values.set(packed ?? fl.layout.defaults, at);
    if (!packed) fl.layout.write(fl.values, at, opts.fields, 'spawn');
    markFieldsDirty(fl, slot);
  } else if (opts.fields !== undefined) fail('spawn: fields given, but the scene declares no instance fields (SceneOptions.instanceFields)');
  const tr = set.transforms, to = slot * TRANSFORM_FLOATS;
  tr.fill(0, to, to + TRANSFORM_FLOATS); tr[to + 3] = 1; tr[to + 7] = 1;
  // Never equal to a transform, so shadow views see the new caster as moved.
  if (set.trackMoves) set.shadowXf[to] = NaN;
  // The slot's morph block (given the first time it holds a mesh with targets), from the weights given or the mesh's.
  if (set.morph !== null) {
    const w = opts.morphWeights;
    if (w !== undefined && w.length !== set.morph.meshes.targets[mesh]) fail(`spawn: ${w.length} morph weights for mesh ${mesh}, which has ${set.morph.meshes.targets[mesh]} targets`);
    morph!.initMorph(set.morph, slot, mesh, w);
    if (set.morph.replaced) { set.morph.replaced = false; set.stores.morphGrown?.(); }
  } else if (opts.morphWeights !== undefined) fail(`spawn: morph weights given for mesh ${mesh}, which has no morph targets`);
  if (set.st !== null) initStretch(set.st, slot, set.st.listed[mesh] === 1);
  // The identity UV transform (a set that never had one has nothing to reset).
  if (set.uvx !== null && set.uvx.on[slot] !== 0) resetUv(set.uvx, slot);
}

/** Slot h's UV transform back to the identity. */
function resetUv(uv: DynamicUv, h: number): void {
  const v = uv.values, o = h * UV_FLOATS;
  v[o] = 1; v[o + 1] = 1; v[o + 2] = 0; v[o + 3] = 0;
  uv.on[h] = 0;
}

/**
 * A new instance's per-axis state: stretch-capable when its mesh is listed, unmirrored (its items are written on the
 * stretch rows), ratios (1, 1, 1), queued for upload only when the slot's last instance left others.
 */
function initStretch(st: DynamicStretch, slot: number, stretch: boolean): void {
  st.capable[slot] = stretch ? 1 : 0;
  st.mirrored[slot] = 0;
  st.reflected[slot] = 0;
  const r = st.ratios, o = slot * STRETCH_FLOATS;
  if (r[o] === 1 && r[o + 1] === 1 && r[o + 2] === 1) return;
  r[o] = 1; r[o + 1] = 1; r[o + 2] = 1;
  markStretchDirty(st, slot);
}

/** Queues slot h's ratios for upload (allocation-free). */
export function markStretchDirty(st: DynamicStretch, h: number): void {
  if (st.dirty[h] !== 0) return;
  st.dirty[h] = 1;
  st.dirtyList[st.dirtyCount++] = h;
}

/** An instance with visibility `bits` draws with `material`: the view targets the material samples get its bits. */
function noteTargetSampler(set: DynamicSet, material: number, bits: number): void {
  // Edits can add ordinary materials past the original table.
  let targets = set.targetMaterials![material];
  while (targets) {
    const t = 31 - Math.clz32(targets);
    targets &= ~(1 << t);
    const was = set.targetBits[t];
    if (((was | bits) >>> 0) !== was) { set.targetBits[t] = (was | bits) >>> 0; set.targetBitsVersion++; }
  }
}

/**
 * The pipeline index of `material` on geometry row `geometry` of `mesh`. A hooked material's word has a custom index
 * (forward-variants.ts customIndex), given at build for the geometry a hook can take; on other geometry (morph targets
 * or a secondary UV set) there is none, and a hook that reads vertex attributes needs the row to have their stream.
 */
function indexOn(set: DynamicSet, arena: MeshArena, materials: MaterialSet, material: number, geometry: number, mesh: number): number {
  const word = materials.featuresOf[material] | arena.geometry.features[geometry];
  const hook = materials.hookOf !== undefined ? materials.hookOf[material] : 0;
  const word2 = materials.features2Of[material];
  const index = hook !== 0 ? rowIndexOf(set.features!, word, hook, word2, materials.secondaryOf?.[material]) : isOwnIndex(word, word2) ? word : featureIndexOf(set.features!, word, word2);
  if (index < 0) fail(`spawn: material ${material} (${materials.names[material]}) has a hook, which cannot draw mesh ${mesh}${meshName(arena.names, mesh)}'s geometry yet (morph targets, a secondary UV set or a stretched custom shader)`);
  if (!hookRowFits(arena, materials, material, geometry)) {
    fail(`spawn: material ${material} (${materials.names[material]}) has a hook that reads vertex attributes mesh ${mesh}${meshName(arena.names, mesh)} does not have (MeshDesc.attributes)`);
  }
  // development only {
  // featureIndexOf answers 0 for a word the table never met, which draws wrongly and says nothing.
  if (hook === 0 && !isOwnIndex(word, word2) && !holdsWords(set.features!, index, word, word2)) {
    fail(`spawn: material ${material} (${materials.names[material]}) on mesh ${mesh}${meshName(arena.names, mesh)}: its feature word ${word} was never given a program index`);
  }
  // } development only
  return index;
}

/** Item `it` becomes submesh `s` of `mesh` on `slot`: its sort key, pipeline and texture set, and its whole record. */
function writeItem(set: DynamicSet, arena: MeshArena, materials: MaterialSet, it: number, slot: number, mesh: number, s: number, opts: SpawnOptions): void {
  // The light mask is computed here, not passed in: a value above 2^31 passed to a call that is not inlined is boxed.
  const mats = opts.materials, jointOffset = opts.jointOffset ?? 0, lightMask = (opts.lightMask ?? ALL_CHANNELS) >>> 0;
  // A stretch-capable instance draws with its mesh's stretch twin rows (initStretch has left it unmirrored).
  const g0 = set.st !== null && set.st.capable[slot] !== 0 ? arena.twinGeometry[mesh] : arena.firstGeometry[mesh];
  const geometry = g0 + s, o = it * INSTANCE_FLOATS, u32 = set.recordsU32;
  const material = mats !== undefined && s < mats.length ? mats[s] : arena.geometry.material[geometry];
  if (set.targetMaterials !== null) noteTargetSampler(set, material, opts.visibility === undefined ? DEFAULT_VISIBILITY : opts.visibility >>> 0);
  const alpha = materials.alphaOf[material];
  // The feature word: the material's half and the geometry's. One with nothing above bit 11 is its own index; any
  // other was given one when the scene was built.
  const word = materials.featuresOf[material] | arena.geometry.features[geometry];
  const index = indexOn(set, arena, materials, material, geometry, mesh);
  const variant = variantOf(index, arena.geometry.layout[geometry], alpha, materials.doubleSidedOf[material]);
  set.itemGeometry[it] = geometry;
  set.itemVariant[it] = variant;
  set.itemBindGroup[it] = materials.bindGroupOf[material];
  set.itemBlend[it] = alpha === ALPHA_BLEND ? 1 : 0;
  // The material's half of the feature word is a property of the bind group and the geometry's half one of the
  // geometry, so the base variant (code 15 for glass), the bind group and the geometry order the full variant.
  set.itemKey[it] = itemKeyOf(materials, material, alpha, baseVariant(variant), materials.bindGroupOf[material], geometry, (word & FEATURE_GLASS) !== 0);
  writeInstanceFloats(set.records, o, arena.meshInfo, mesh * MESH_FLOATS, 1, 1, 0, 0, set.tint, slot * 4);
  if (set.fields !== null) set.records[o + I_POS_OFFSET + 3] = set.fields.layout.tag;
  const ui = slot * 3, user = set.user;
  set.records[o + I_USER] = user === null ? 0 : user[ui]; set.records[o + I_USER + 1] = user === null ? 0 : user[ui + 1]; set.records[o + I_USER + 2] = user === null ? 0 : user[ui + 2];
  // The material's texture placement joins the mesh's uv0 range in the record (instance-layout.ts foldUv).
  if (materials.uvFold[material] !== 0) foldUv(set.records, o, materials.uv, material * 4);
  // Then the instance's UV transform, when it has one (setDynamicUvTransform; rewriteUv0 composes the same way). Every
  // caller so far starts the instance at the identity first; this keeps the transform for one that writes items whole.
  const uvx = set.uvx;
  if (uvx !== null && uvx.on[slot] !== 0) foldUv(set.records, o, uvx.values, slot * UV_FLOATS);
  u32[o + I_TRANSFORM] = slot;
  u32[o + I_JOINT_OFFSET] = jointOffset;
  u32[o + I_MATERIAL] = material;
  u32[o + I_FLAGS] = 0;
  u32[o + I_LIGHT_MASK] = lightMask;
  // A mesh with morph targets: posScale.w (written 0 above, read by no other shader) names the slot's block.
  if (set.morph !== null && arena.geometry.morph[geometry] !== 0) u32[o + I_POS_SCALE + 3] = set.morph.blockOf[slot];
}

/**
 * Writes the uv0 words of every record of instance h as writeItem writes them, the mesh's uv0 range, the material's
 * placement, then the instance's UV transform (the last two only when they are not the identity), and queues the
 * records for upload; returns true when one of its items is alpha-tested. Recomposed from the three every time, so no
 * transform compounds; in registers, each step rounded to float32 where foldUv stores it, so the words are writeItem's
 * bit for bit (test/render/uv-transform.test.ts). The mesh range and the instance's transform are read once for all of
 * its items. Allocation-free.
 */
function rewriteUv0(set: DynamicSet, arena: MeshArena, materials: MaterialSet, h: number): boolean {
  const info = arena.meshInfo, mi = set.mesh[h] * MESH_FLOATS + MI_UV0, a = info[mi], b = info[mi + 1], c = info[mi + 2], d = info[mi + 3];
  const uvx = set.uvx as DynamicUv, v = uvx.values, o = h * UV_FLOATS, on = uvx.on[h] !== 0;
  const p0 = v[o], p1 = v[o + 1], p2 = v[o + 2], p3 = v[o + 3];
  const f = set.records, u32 = set.recordsU32, fold = materials.uvFold, m = materials.uv;
  let mask = false;
  let it = set.firstItem[h];
  for (let s = 0, n = set.itemCount[h]; s < n; s++, it = set.itemNext[it]) {
    const r = it * INSTANCE_FLOATS, material = u32[r + I_MATERIAL];
    let su = a, sv = b, ou = c, ov = d;
    if (fold[material] !== 0) {
      const k = material * 4;
      ou = Math.fround(ou * m[k] + m[k + 2]); ov = Math.fround(ov * m[k + 1] + m[k + 3]);
      su = Math.fround(su * m[k]); sv = Math.fround(sv * m[k + 1]);
    }
    if (on) { ou = ou * p0 + p2; ov = ov * p1 + p3; su *= p0; sv *= p1; }
    f[r + I_UV0] = su; f[r + I_UV0 + 1] = sv; f[r + I_UV0 + 2] = ou; f[r + I_UV0 + 3] = ov;
    markCold(set, it);
    if (keyClass(set.itemKey[it]) === ALPHA_MASK) mask = true;
  }
  return mask;
}

/** Gives slot exactly `subs` items: its own first ones, then free or new ones; extra ones become free. */
function resizeChain(set: DynamicSet, slot: number, subs: number): void {
  const had = set.itemCount[slot];
  if (had === subs) return;
  if (had === 0) {
    let head = takeItem(set);
    set.firstItem[slot] = head;
    for (let s = 1; s < subs; s++) { const it = takeItem(set); set.itemNext[head] = it; head = it; }
  } else {
    let last = set.firstItem[slot];
    for (let s = 1; s < Math.min(had, subs); s++) last = set.itemNext[last];
    if (had > subs) {
      // Extra items go to the free list, out of the sorted list (while it is kept up to date), so they are no holes.
      let it = set.itemNext[last];
      set.itemNext[last] = -1;
      while (it >= 0) {
        const next = set.itemNext[it];
        if (!set.orderDirty) unlistItem(set, it);
        set.itemNext[it] = set.freeItem; set.freeItem = it; set.freeItems++;
        it = next;
      }
    } else {
      for (let s = had; s < subs; s++) { const it = takeItem(set); set.itemNext[last] = it; last = it; }
    }
  }
  set.itemCount[slot] = subs;
}

/** Segment of item `it`, or −(insertion point + 1). Read the unsigned key here so only an index crosses the call. */
function findSegment(set: DynamicSet, it: number): number {
  const keys = set.segKey, key = set.itemKey[it];
  let lo = 0, hi = set.segCount - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, k = keys[mid];
    if (k < key) lo = mid + 1; else if (k > key) hi = mid - 1; else return mid;
  }
  return -(lo + 1);
}

/** Takes item `it` out of the sorted list or the blend list (its key must be the one it was listed with). */
function unlistItem(set: DynamicSet, it: number): void {
  const p = set.itemPos[it];
  if (p < 0) return;
  set.itemPos[it] = -1;
  if (set.itemInstance[it] === NULL_SLOT) set.holes--;
  if (set.itemBlend[it] !== 0) {
    const lastPos = --set.blendCount;
    if (p !== lastPos) { const last = set.blendItems[lastPos]; set.blendItems[p] = last; set.itemPos[last] = p; blendMoved(set, last); }
    return;
  }
  const order = set.sortedSolid, pos = set.itemPos, end = set.segEnd, sc = set.segCount;
  const s = findSegment(set, it);
  // Fill the gap with the segment's last item, then shift every later segment left by one.
  let hole = end[s] - 1;
  if (p !== hole) { const r = order[hole]; order[p] = r; pos[r] = p; }
  end[s]--;
  for (let e = s + 1; e < sc; e++) {
    const e1 = end[e];
    if (e1 - 1 > hole) { const r = order[e1 - 1]; order[hole] = r; pos[r] = hole; hole = e1 - 1; }
    end[e] = e1 - 1;
  }
  set.solidCount--;
  set.listOps += sc - s;
}

/**
 * The slot whose chain holds item `it`: the transform its record names. Unlike itemInstance it
 * outlives the release of the slot, so a removed instance's items keep their place in the blend
 * list's order until the slot is reused.
 */
function ownerOf(set: DynamicSet, it: number): number {
  return set.recordsU32[it * INSTANCE_FLOATS + I_TRANSFORM];
}

/** Item `it`'s place in the blend list's order: slot, then geometry (below 2^16, spawn checks it), exact as a double. */
function blendOrderOf(set: DynamicSet, it: number): number {
  return ownerOf(set, it) * 0x10000 + set.itemGeometry[it];
}

/** Item `it` may stand out of the blend list's order: the next prepare puts it back (allocation-free). */
function blendMoved(set: DynamicSet, it: number): void {
  set.blendOrderDirty = true;
  const c = set.blendMoveCount;
  if (c < BLEND_MOVES) set.blendMoves[c] = it;
  if (c <= BLEND_MOVES) set.blendMoveCount = c + 1;
}

/** Puts item `it` (keys written) into its key's segment, or at the end of the blend list. */
function listItem(set: DynamicSet, it: number): void {
  if (set.itemBlend[it] !== 0) {
    const p = set.blendCount++;
    set.blendItems[p] = it; set.itemPos[it] = p;
    // Appended to a list in order after an item of a lower slot, or of the same slot and a lower
    // submesh, it is in order already. After an item that may itself be out of place, it may not be.
    if (p > 0) {
      if (set.blendOrderDirty) blendMoved(set, it);
      else {
        const prev = set.blendItems[p - 1], hp = ownerOf(set, prev), h = ownerOf(set, it);
        if (hp > h || (hp === h && set.itemGeometry[prev] > set.itemGeometry[it])) blendMoved(set, it);
      }
    }
    return;
  }
  let s = findSegment(set, it);
  if (s < 0) {
    const key = set.itemKey[it];
    // A key not seen since the last rebuild: a new, empty segment at its sorted place.
    s = -s - 1;
    if (set.segCount >= set.segKey.length) growSegments(set);
    for (let e = set.segCount; e > s; e--) { set.segKey[e] = set.segKey[e - 1]; set.segEnd[e] = set.segEnd[e - 1]; }
    set.segKey[s] = key;
    set.segEnd[s] = s === 0 ? 0 : set.segEnd[s - 1];
    set.segCount++;
    // A segment below the class-3 or the glass keys moves where those begin.
    if (key < NO_CAST_KEY) set.casterSegs++;
    if (key < GLASS_KEY) set.glassSeg++;
  }
  // Shift every later segment right by one: its first item moves to its end.
  const order = set.sortedSolid, pos = set.itemPos, end = set.segEnd, sc = set.segCount;
  let hole = set.solidCount;
  for (let e = sc - 1; e > s; e--) {
    const start = end[e - 1];
    if (start < end[e]) { const r = order[start]; order[hole] = r; pos[r] = hole; }
    hole = start;
    end[e]++;
  }
  order[hole] = it; pos[it] = hole;
  end[s]++;
  set.solidCount++;
  set.listOps += sc - s;
}

/** The scene's mesh names, by name, and those of the meshes edits added, by arena index. */
export type MeshNames = ReadonlyMap<string, number> & { added?: Map<number, string> };

/** The name of `mesh` among the arena's `names` for a message, as ' (name)', or nothing for a mesh without one. */
function meshName(names: MeshNames | null | undefined, mesh: number): string {
  const name = names?.added?.get(mesh) ?? [...names ?? []].find(([, i]) => i === mesh)?.[0];
  return name === undefined ? '' : ` (${name})`;
}

/** SceneOptions.materialPairs as a list (material-pairs.ts): throws where `material` has no program on a geometry row. */
export interface PairCheck {
  check(op: string, arena: MeshArena<unknown>, materials: MaterialSet<unknown, unknown>, mesh: number, geometry: number, material: number): void;
}

/** Load-time checks of a spawn and its signature bucket (cached per mesh when it keeps its own materials). */
function checkSpawn(set: DynamicSet, arena: MeshArena, materials: MaterialSet, mesh: number, mats: readonly number[] | undefined): number {
  if (!(mesh >= 0 && mesh < arena.submeshCount.length)) fail(`spawn: mesh ${mesh} out of range`);
  if (arena.uploaded[mesh] === 0) fail(`spawn: mesh ${mesh}${meshName(arena.names, mesh)} was merged into static geometry and not uploaded (set SceneOptions.keepMergedSources)`);
  const subs = arena.submeshCount[mesh];
  if (subs > MAX_SUBMESHES) fail(`spawn: mesh ${mesh} has ${subs} submeshes (dynamic instances support ${MAX_SUBMESHES})`);
  // The dynamic sort key packs geometry and texture set into 16 and 10 bits.
  if (arena.firstGeometry[mesh] + subs > 1 << KEY_GEOMETRY_BITS) fail('spawn: geometry index beyond the dynamic sort key range (65 536)');
  // An instance of a listed mesh draws with the twin rows: the stretch ones and, mirrored, the ones after them.
  if (set.st !== null && set.st.listed[mesh] === 1 && arena.twinGeometry[mesh] + 2 * subs > 1 << KEY_GEOMETRY_BITS) {
    fail('spawn: geometry index beyond the dynamic sort key range (65 536)');
  }
  if (materials.bindGroups.length > 1 << KEY_BIND_GROUP_BITS) fail('spawn: more material texture sets than the dynamic sort key holds (1 024)');
  const g0 = arena.firstGeometry[mesh];
  for (let s = 0; s < subs; s++) {
    const material = mats !== undefined && s < mats.length ? mats[s] : arena.geometry.material[g0 + s];
    if (!(material >= 0 && material < materials.alphaOf.length)) fail(`spawn: material ${material} out of range`);
    // The row it draws with: an instance of a listed mesh takes the stretch twins.
    const row = (set.st?.listed[mesh] === 1 ? arena.twinGeometry[mesh] : g0) + s;
    if (mats !== undefined) {
      checkMaterialOverride(materials, arena.geometry.material[g0 + s], material, `spawn: mesh ${mesh} submesh ${s}`, arena.geometry.features[g0 + s]);
      // The mesh's own materials have programs.
      set.pairs?.check('spawn', arena, materials, mesh, row, material);
    }
    // writeItem refuses a hook the row it takes cannot take: asked here too, before anything changes. A bucket kept
    // for the mesh has passed, and an edit keeps it so (a replacement keeps the attributes its hooks read).
    if (materials.hookOf !== undefined) indexOn(set, arena, materials, material, row, mesh);
  }
  const bucket = bucketOf(set, signatureOf(arena, mesh, mats));
  if (mats === undefined) {
    if (set.meshBucket.length < arena.submeshCount.length) set.meshBucket = grownI32(set.meshBucket, arena.submeshCount.length, -1);
    set.meshBucket[mesh] = bucket;
  } else set.overrides = true;
  return bucket;
}


/**
 * Adds an instance and its submesh items and returns its slot (the scene
 * wraps it into a handle). Reuses a free slot when there is one, so it
 * allocates nothing then; grows storage only when no slot is free. With
 * `fresh` it always takes a new slot at the end (addMany's block, whose
 * slots must follow each other: free slots are reused oldest first, per kind).
 */
export function spawnDynamic(set: DynamicSet, arena: MeshArena, materials: MaterialSet, mesh: number, opts: SpawnOptions = NO_OPTIONS, fresh = false): number {
  if (opts.visibility !== undefined) checkVisibilityBits(opts.visibility, 'spawn');
  const mats = opts.materials;
  // A mesh with its own materials is checked and bucketed once; overrides every time.
  let bucket = mats === undefined && mesh >= 0 && mesh < set.meshBucket.length ? set.meshBucket[mesh] : -1;
  if (bucket < 0) bucket = checkSpawn(set, arena, materials, mesh, mats);
  // A refused field or weight must leave both the free queues and the next fresh slot untouched.
  let packed: Float32Array | undefined;
  if (opts.fields !== undefined) {
    const fl = set.fields ?? fail('spawn: fields given, but the scene declares no instance fields (SceneOptions.instanceFields)');
    packed = fl.incoming;
    packed.set(fl.layout.defaults);
    fl.layout.write(packed, 0, opts.fields, 'spawn');
  }
  if (opts.morphWeights !== undefined) {
    const mm = set.morph ?? fail(`spawn: morph weights given for mesh ${mesh}, which has no morph targets`);
    const n = opts.morphWeights.length;
    if (n !== mm.meshes.targets[mesh]) fail(`spawn: ${n} morph weights for mesh ${mesh}, which has ${mm.meshes.targets[mesh]} targets`);
  }
  const subs = arena.submeshCount[mesh];
  // Every instance of a mesh SceneOptions.stretch lists draws with its twin rows (the mesh is valid here).
  const stretch = set.st !== null && set.st.listed[mesh] === 1;
  // 1. A slot: the oldest free one of this kind, else a free one of another kind, else a new one.
  let slot: number, keep = false;
  if (!fresh && set.sigHead[bucket] >= 0) {
    slot = popFree(set, bucket);
    keep = itemsMatch(set, arena, slot, mesh, mats, stretch);
  } else if (!fresh && set.freeCount > 0) {
    slot = popFree(set, anyFreeBucket(set));
  } else {
    if (set.count >= set.capacity) growInstances(set, set.capacity * 2);
    slot = set.count++;
    set.itemCount[slot] = 0;
  }
  // 2. Its items: kept as they are (same keys, same place in the sorted list), or re-keyed.
  let incremental = false;
  if (!keep) {
    resizeChain(set, slot, subs);
    // Move the items to their new keys' segments, unless a rebuild is due anyway or would be cheaper.
    if (!set.orderDirty && (set.listOps + 2 * subs * (set.segCount + 1)) <= set.itemTotal + LIST_SLACK) incremental = true;
    else set.orderDirty = true;
  } else {
    set.holes -= subs;
  }
  const info = set.slotInfo, io = slot * SLOT_INFO;
  info[io + S_SIG] = bucket;
  info[io + S_STATE] = mats === undefined ? 1 : 0;
  // The slot's last instance had a UV transform, which kept items still hold in their records.
  const uvHeld = set.uvx !== null && set.uvx.on[slot] !== 0;
  // 3. Per-instance state: a reused slot starts like a new one.
  initInstance(set, slot, mesh, opts, packed);
  const jointOffset = opts.jointOffset ?? 0, lightMask = (opts.lightMask ?? ALL_CHANNELS) >>> 0;
  // 4. Records: in full for new keys; for kept items only the words that can differ, and only if they do.
  const recs = set.records, u32 = set.recordsU32, tint = set.tint, ti = slot * 4;
  let it = set.firstItem[slot];
  for (let s = 0; s < subs; s++, it = set.itemNext[it]) {
    // Out of its old segment first, while it still counts as a hole.
    if (incremental) unlistItem(set, it);
    set.itemInstance[it] = slot;
    if (keep) {
      const o = it * INSTANCE_FLOATS, t = o + I_TINT, user = set.user, ui = slot * 3, u = o + I_USER;
      if (set.targetMaterials !== null) noteTargetSampler(set, u32[o + I_MATERIAL], opts.visibility ?? DEFAULT_VISIBILITY);
      if (recs[t] !== tint[ti] || recs[t + 1] !== tint[ti + 1] || recs[t + 2] !== tint[ti + 2] || recs[t + 3] !== tint[ti + 3]
        || (user !== null && (recs[u] !== user[ui] || recs[u + 1] !== user[ui + 1] || recs[u + 2] !== user[ui + 2]))
        || u32[o + I_JOINT_OFFSET] !== jointOffset || u32[o + I_LIGHT_MASK] !== lightMask || u32[o + I_FLAGS] !== 0) {
        // A static with a baked lightmap had the slot (setDynamicLightmap).
        if (u32[o + I_FLAGS] !== 0) { u32[o + I_FLAGS] = 0; recs[o + I_LIGHTMAP] = recs[o + I_LIGHTMAP + 1] = 1; recs[o + I_LIGHTMAP + 2] = recs[o + I_LIGHTMAP + 3] = 0; }
        if (user !== null) { recs[u] = user[ui]; recs[u + 1] = user[ui + 1]; recs[u + 2] = user[ui + 2]; }
        recs[t] = tint[ti]; recs[t + 1] = tint[ti + 1]; recs[t + 2] = tint[ti + 2]; recs[t + 3] = tint[ti + 3];
        u32[o + I_JOINT_OFFSET] = jointOffset; u32[o + I_LIGHT_MASK] = lightMask;
        markCold(set, it);
      }
      continue;
    }
    writeItem(set, arena, materials, it, slot, mesh, s, opts);
    if (incremental) listItem(set, it);
    markCold(set, it);
  }
  set.cullRadius[slot] = arena.cullRadius[mesh] + slotDisplacement(set, materials, slot);
  // Kept items still hold the slot's last instance's UV transform: back to the identity (initInstance reset it).
  if (keep && uvHeld) rewriteUv0(set, arena, materials, slot);
  // 5. A new generation: handles of the slot's earlier instances stay dead (until the handle's
  // generation wraps, see src/core/handle.ts). The slot counts on past the wrap; the handle takes the count modulo genLimit.
  const prev = info[io + S_GEN];
  // Past MAX_GENERATION the count starts again in epoch 0 where the handle's generation continues
  // (restarting at 1 could give the slot's next instance the handle of its previous one).
  const full = prev >= MAX_GENERATION ? MAX_GENERATION % set.genLimit + 1 : prev + 1;
  info[io + S_GEN] = full;
  const gen = (full - 1) % set.genLimit + 1;
  if (gen === 1 && prev !== 0) set.wraps++;
  set.handles[slot] = (gen << set.slotBits) | slot;
  set.alive++;
  set.spawned++;
  set.epoch++;
  markDirty(set, slot);
  return slot;
}

/**
 * Kills a handle: it is dead from this call on (every later call with it is
 * a no-op), and its slot is released at the next flush (releaseDynamic).
 * O(1), allocation-free. Returns false for a handle that was not alive.
 */
export function despawnDynamic(set: DynamicSet, handle: number): boolean {
  const slot = liveSlot(set, handle);
  if (slot < 0) return false;
  set.handles[slot] = 0;
  set.statics -= set.staticSlot[slot];
  set.staticSlot[slot] = 0;
  set.groups?.drop(slot);
  set.pending[set.pendingCount++] = slot;
  set.alive--;
  return true;
}

/**
 * Item `it`, listed under `oldKey`, has just been written another key in place: moves it from that
 * key's segment (or the blend list) to its own, as a spawn moves the items of a slot it re-keys,
 * or leaves the list to a rebuild when one is due or cheaper. Allocates only where listItem does
 * (a key without a segment yet, when the segment arrays are full).
 */
function relistItem(set: DynamicSet, it: number, oldKey: number): void {
  if (set.orderDirty || set.listOps + 2 * (set.segCount + 1) > set.itemTotal + LIST_SLACK) { set.orderDirty = true; return; }
  // unlistItem finds the item by the key and the blend flag it was listed with.
  const key = set.itemKey[it], blend = set.itemBlend[it];
  set.itemKey[it] = oldKey;
  set.itemBlend[it] = keyClass(oldKey) === ALPHA_BLEND ? 1 : 0;
  unlistItem(set, it);
  set.itemKey[it] = key;
  set.itemBlend[it] = blend;
  listItem(set, it);
}

/**
 * rewriteDynamic where an item's material may change: `opts.materials` given, or a set in which
 * not every item holds its mesh's own (set.overrides). The slot becomes of the kind of the
 * materials it now holds, as a spawn records it (once the slot is free, itemsMatch reads from
 * that whether a spawn may keep its items), and an item whose key changed moves to its key's
 * place: the cull loops draw a whole segment with the state of one of its items.
 */
function rewriteRekeyed(set: DynamicSet, arena: MeshArena, materials: MaterialSet, slot: number, opts: SpawnOptions): void {
  const mesh = set.mesh[slot], mats = opts.materials, io = slot * SLOT_INFO;
  let bucket = mats === undefined && mesh < set.meshBucket.length ? set.meshBucket[mesh] : -1;
  if (bucket < 0) bucket = checkSpawn(set, arena, materials, mesh, mats);
  set.slotInfo[io + S_SIG] = bucket;
  set.slotInfo[io + S_STATE] = mats === undefined ? 1 : 0;
  initInstance(set, slot, mesh, opts);
  let it = set.firstItem[slot];
  for (let s = 0, n = set.itemCount[slot]; s < n; s++, it = set.itemNext[it]) {
    const key = set.itemKey[it];
    writeItem(set, arena, materials, it, slot, mesh, s, opts);
    // The key holds the alpha class, so an unchanged key is also an unchanged blend flag.
    if (set.itemKey[it] !== key) relistItem(set, it, key | 0);
    markCold(set, it);
  }
  set.cullRadius[slot] = arena.cullRadius[mesh] + slotDisplacement(set, materials, slot);
  set.epoch++;
  markDirty(set, slot);
}

/**
 * Writes everything a spawn of the slot's own mesh would initialise — per-instance state, sort keys,
 * the whole record of every item (queued for upload), the identity transform, the moved mark —
 * into a live instance in place, with no lifecycle work. The baseline the cost of churn is
 * measured against (examples/lifecycle, mode=churn); a game has no use for it.
 */
export function rewriteDynamic(set: DynamicSet, arena: MeshArena, materials: MaterialSet, slot: number, opts: SpawnOptions = NO_OPTIONS): void {
  // Every item holds its mesh's own material (no spawn or rewrite of this set has named any) and
  // none is given: no key can change, and what follows is the whole rewrite. Asking each item or
  // slot instead reads memory that a rewrite otherwise only writes.
  // In a set with a stretch region a mirrored instance's items go back to the stretch rows: their keys change too.
  if (opts.materials !== undefined || set.overrides || set.st !== null) { rewriteRekeyed(set, arena, materials, slot, opts); return; }
  const mesh = set.mesh[slot];
  initInstance(set, slot, mesh, opts);
  let it = set.firstItem[slot];
  for (let s = 0, n = set.itemCount[slot]; s < n; s++, it = set.itemNext[it]) {
    writeItem(set, arena, materials, it, slot, mesh, s, opts);
    markCold(set, it);
  }
  set.epoch++;
  markDirty(set, slot);
}

/** Read the effective material of each submesh after any overrides. Never runs inside a cull loop. */
export function slotDisplacement(set: DynamicSet, materials: MaterialSet, slot: number): number {
  if (!materials.hookBounds) return 0;
  let pad = 0, it = set.firstItem[slot];
  for (let s = 0, n = set.itemCount[slot]; s < n; s++, it = set.itemNext[it]) {
    pad = Math.max(pad, materialDisplacement(materials, set.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL]));
  }
  return pad;
}

/** Remembers a removed caster's sphere for the shadow views (shadow-maps.ts tests it per view). */
function recordRemovedCaster(set: DynamicSet, slot: number): void {
  if (set.removedOverflow) return;
  // A caster moved this frame was drawn elsewhere: its last drawn position is not at hand.
  if (set.dirty[slot] !== 0 || (slot >= set.rangeFirst && slot < set.rangeEnd) || set.removedCount >= REMOVED_SPHERES) {
    set.removedOverflow = true;
    return;
  }
  const t = set.transforms, o = slot * TRANSFORM_FLOATS, s = set.removedSpheres, k = set.removedCount++ * 4;
  s[k] = t[o]; s[k + 1] = t[o + 1]; s[k + 2] = t[o + 2]; s[k + 3] = set.cullRadius[slot] * t[o + 3];
}

/**
 * The flush step for one despawned slot: its items point at the null slot
 * (so nothing draws them) and the slot, still holding its items, joins the
 * free pool. Called once per pending slot, after the game's update and before
 * uploads. O(submeshes), allocation-free.
 */
export function releaseDynamic(set: DynamicSet, _arena: MeshArena, slot: number): void {
  if (set.trackMoves && set.visible[slot] !== 0 && set.castShadow[slot] !== 0) recordRemovedCaster(set, slot);
  let it = set.firstItem[slot];
  for (let s = 0, n = set.itemCount[slot]; s < n; s++, it = set.itemNext[it]) {
    set.itemInstance[it] = NULL_SLOT;
    if (set.itemPos[it] >= 0) set.holes++;
  }
  set.visible[slot] = 0;
  pushFree(set, slot);
  set.removed++;
  set.epoch++;
}

/** After a flush: compacts the sorted list when removed items make up too much of it. */
export function checkHoles(set: DynamicSet): void {
  if (set.holes > MIN_HOLES && set.holes * HOLE_SHARE > set.solidCount + set.blendCount) set.orderDirty = true;
}

/**
 * Makes the shadow views take the caster on slot h for changed in the coming frame although its
 * transform is the same: it was shown, or its mask is tested with another alpha. A view asks only
 * the casters it keeps whether they changed and otherwise compares their number, so a caster that
 * enters a view unmarked while another leaves it would go unseen. Not markDirty: nothing moved
 * (no upload, and attachments count the moves of their parents there). Allocation-free.
 */
export function markChanged(set: DynamicSet, h: number): void {
  if (set.changed[h] !== 0 || !set.markChanges) return;
  set.changed[h] = 1;
  set.changedList[set.changedCount++] = h;
}

/** Updates the tint of every record of instance h (allocation-free). */
export function setDynamicTint(set: DynamicSet, h: number, r: number, g: number, b: number, a: number): void {
  const n = DRAW_IN;
  n[0] = r; n[1] = g; n[2] = b; n[3] = a;
  writeDynamicTint(set, h);
}

/**
 * The numbers of the write* calls below, which take none as arguments: a caller that V8 does not inline them into (an
 * instance's setter, src/scene/instance.ts) would box each number it passed. Read at once by the call that follows.
 */
export const DRAW_IN = new Float64Array(4);

/** setDynamicTint with r, g, b, a in DRAW_IN. */
export function writeDynamicTint(set: DynamicSet, h: number): void {
  const n = DRAW_IN, r = n[0], g = n[1], b = n[2], a = n[3];
  // Mask casters alpha-test with the tint's alpha: another alpha on a caster that is drawn is another shadow.
  let alpha = false;
  if (set.tint[h * 4 + 3] !== a) { set.epoch++; alpha = set.trackMoves && set.castShadow[h] !== 0 && set.visible[h] !== 0; }
  set.tint[h * 4] = r; set.tint[h * 4 + 1] = g; set.tint[h * 4 + 2] = b; set.tint[h * 4 + 3] = a;
  let it = set.firstItem[h];
  for (let s = 0, n = set.itemCount[h]; s < n; s++, it = set.itemNext[it]) {
    const o = it * INSTANCE_FLOATS + I_TINT;
    set.records[o] = r; set.records[o + 1] = g; set.records[o + 2] = b; set.records[o + 3] = a;
    markCold(set, it);
    if (alpha && keyClass(set.itemKey[it]) === ALPHA_MASK) { markChanged(set, h); alpha = false; }
  }
}

/**
 * Instance h's user values (Scene.setUser): every record of it, which portable hooks read as `user`. A vertex hook may
 * move a caster by them, so a change is a change to the shadow views, as a moved caster's. Allocation-free once the set
 * holds user values: the first values other than 0, 0, 0 a set is given allocate them (SpawnOptions.user does too).
 */
export function setDynamicUser(set: DynamicSet, h: number, a: number, b: number, c: number): void {
  const n = DRAW_IN;
  n[0] = a; n[1] = b; n[2] = c;
  writeDynamicUser(set, h);
}

/** setDynamicUser with a, b, c in DRAW_IN. */
export function writeDynamicUser(set: DynamicSet, h: number): void {
  const n = DRAW_IN, a = n[0], b = n[1], c = n[2];
  if (set.user === null && a === 0 && b === 0 && c === 0) return;
  const u = set.user ??= new Float32Array(set.capacity * 3), o = h * 3;
  if (u[o] === a && u[o + 1] === b && u[o + 2] === c) return;
  u[o] = a; u[o + 1] = b; u[o + 2] = c;
  let it = set.firstItem[h];
  for (let s = 0, n = set.itemCount[h]; s < n; s++, it = set.itemNext[it]) {
    const r = it * INSTANCE_FLOATS + I_USER;
    set.records[r] = a; set.records[r + 1] = b; set.records[r + 2] = c;
    markCold(set, it);
  }
  if (set.trackMoves && set.castShadow[h] !== 0 && set.visible[h] !== 0) markChanged(set, h);
}

/**
 * Gives every record of instance h a lightmap placement (atlas layer group `atlas`, uv1 × scale + offset into it) and
 * the flag that makes its shaders sample the lightmap, as the static world writes a lightmapped static's records: for
 * statics spawned into the set (spawnStatics). Nothing else sets these words of a dynamic record; writeItem clears
 * them, and so does a spawn that keeps the items of the slot's last instance (spawnDynamic). Allocation-free.
 */
export function setDynamicLightmap(set: DynamicSet, h: number, atlas: number, scaleU: number, scaleV: number, offsetU: number, offsetV: number): void {
  const f = set.records, u32 = set.recordsU32;
  let it = set.firstItem[h];
  for (let s = 0, n = set.itemCount[h]; s < n; s++, it = set.itemNext[it]) {
    const o = it * INSTANCE_FLOATS;
    f[o + I_LIGHTMAP] = scaleU; f[o + I_LIGHTMAP + 1] = scaleV; f[o + I_LIGHTMAP + 2] = offsetU; f[o + I_LIGHTMAP + 3] = offsetV;
    u32[o + I_FLAGS] = INSTANCE_FLAG_LIGHTMAP | (atlas << INSTANCE_FLAG_ATLAS_SHIFT);
    markCold(set, it);
  }
}

/**
 * The UV transform of instance h (Scene.setUvTransform): uv0 = (scaleU, scaleV, offsetU, offsetV) applied after the
 * material's placement, which is applied after the mesh's uv0 range, in every record of the instance (rewriteUv0). Every
 * texture the material samples through uv0 moves with it, and so does shadow depth's alpha test of the base colour.
 * Only a changed value (compared as stored, in float32) writes the records' uv0 words and queues them for upload; a
 * visible caster with a mask item is then marked changed, as its cutout moved. Fails on a non-finite value. The first
 * call makes the set's per-instance state (allocates once); every later call is allocation-free.
 */
export function setDynamicUvTransform(
  set: DynamicSet, arena: MeshArena, materials: MaterialSet, h: number, su: number, sv: number, ou: number, ov: number,
): void {
  const n = DRAW_IN;
  n[0] = su; n[1] = sv; n[2] = ou; n[3] = ov;
  writeDynamicUvTransform(set, arena, materials, h);
}

/** setDynamicUvTransform with su, sv, ou, ov in DRAW_IN. */
export function writeDynamicUvTransform(set: DynamicSet, arena: MeshArena, materials: MaterialSet, h: number): void {
  const n = DRAW_IN, su = n[0], sv = n[1], ou = n[2], ov = n[3];
  if (!(Number.isFinite(su) && Number.isFinite(sv) && Number.isFinite(ou) && Number.isFinite(ov))) fail(`setUvTransform: (${su}, ${sv}, ${ou}, ${ov}) is not finite`);
  const uvx = set.uvx ?? (set.uvx = createDynamicUv(set.capacity));
  const v = uvx.values, o = h * UV_FLOATS;
  if (v[o] === Math.fround(su) && v[o + 1] === Math.fround(sv) && v[o + 2] === Math.fround(ou) && v[o + 3] === Math.fround(ov)) return;
  v[o] = su; v[o + 1] = sv; v[o + 2] = ou; v[o + 3] = ov;
  // The identity, as stored, is no transform: the records are then written exactly as a spawn writes them.
  uvx.on[h] = v[o] === 1 && v[o + 1] === 1 && v[o + 2] === 0 && v[o + 3] === 0 ? 0 : 1;
  const mask = rewriteUv0(set, arena, materials, h);
  // Shadow depth alpha-tests a mask's base colour with this uv0: the shadow's cutout moved with it.
  if (mask && set.trackMoves && set.castShadow[h] !== 0 && set.visible[h] !== 0) markChanged(set, h);
}

/** Per submesh of one setDynamicMaterial call: the variant it changes to, or −1 where it keeps its material. */
const SWAP_VARIANTS = new Int32Array(MAX_SUBMESHES);

/** The signed bits of an item's key: signedItemKey's, except that a solid of a hook that casts no shadow takes class 3 (sort.ts), out of every depth pass. */
function itemKeyOf(materials: MaterialSet, material: number, alpha: number, base: number, group: number, geometry: number, glass: boolean): number {
  if (materials.noCastOf !== undefined && materials.noCastOf[material] !== 0 && alpha !== ALPHA_BLEND) return signedStateKey(CLASS_NO_CAST, base, group, geometry);
  return signedItemKey(alpha, base, group, geometry, glass);
}

/**
 * Whether geometry row `g` can draw with `material`'s hook: true unless the hook reads mesh vertex attributes the row's
 * mesh does not have (MeshArena.hookRows, hook-streams.ts). Allocation-free.
 */
function hookRowFits(arena: MeshArena, materials: MaterialSet, material: number, g: number): boolean {
  const rows = arena.hookRows;
  if (rows === undefined || materials.hookOf === undefined) return true;
  const hook = materials.hookOf[material];
  if (hook === 0) return true;
  const own = rows[hook];
  // Fails closed: a row made after the scene was built (beyond the table) has no stream behind it.
  return own === undefined || own[g] === 1;
}

function swapVariant(set: DynamicSet, arena: MeshArena, materials: MaterialSet, g: number, material: number, pipelines: PipelineLookup | null): number {
  const word = materials.featuresOf[material] | arena.geometry.features[g];
  let index = word;
  const hook = materials.hookOf !== undefined ? materials.hookOf[material] : 0, word2 = materials.features2Of[material];
  if (hook !== 0) {
    if (set.features === null) return -1;
    index = rowIndexOf(set.features, word, hook, word2, materials.secondaryOf?.[material]);
    if (index < 0) return -1;
  } else if (!isOwnIndex(word, word2)) {
    // featureIndexOf answers 0 for a word the table never met; the table's own index → word map tells.
    if (set.features === null) return -1;
    index = featureIndexOf(set.features, word, word2);
    if (!holdsWords(set.features, index, word, word2)) return -1;
  }
  const variant = variantOf(index, arena.geometry.layout[g], materials.alphaOf[material], materials.doubleSidedOf[material]);
  // WebGPU's table (pipeline-table.ts) is told from WebGL 2's array of programs by its method, not its class, so this
  // file imports no table code and the WebGL 2 bundle carries none.
  const table = pipelines as PipelineTable | null;
  return table !== null && (typeof table.get === 'function' ? table.get(variant) : (pipelines as ArrayLike<unknown>)[variant]) === undefined ? -1 : variant;
}

/**
 * Replaces the material of submesh `submesh` of instance h (Scene.setMaterial), or of every submesh when it is
 * undefined, keeping everything else the instance has: its slot and handle, transform and per-axis ratios (its items stay
 * on the geometry rows they draw with, stretch and mirror twins included), tint, UV transform, joint offset, light mask,
 * morph block, visibility, shadow flag and attachments. Each item that changes material gets the variant, bind group and
 * sort key of the new one and moves to its key's segment (relistItem; between the sorted list and the blend list when its
 * alpha class changes), and its record gets the material and the uv0 words recomposed as writeItem composes them (mesh
 * range, the new material's placement, the instance's UV transform), queued for upload; a submesh that already has the
 * material is not touched. The slot is filed under the materials it then holds, as a spawn with them files it, so its
 * reuse after a despawn keeps or re-keys its items correctly.
 *
 * The rule: `material` is one of the scene's materials, it must fit the UVs the submesh's geometry was packed with
 * (checkMaterialOverride against the submesh's own material, as spawn's overrides), and the scene must have its
 * pipeline on that geometry. Pipelines are compiled at scene build only, for every material of the scene on every kind
 * of geometry among its meshes (forward-variants.ts forwardVariantsFor), so the last holds for every material of the scene; the
 * check (no table entry, or no pipeline in `pipelines`) fails naming the material rather than draw with a pipeline the
 * frame would have to compile. Every submesh the call changes is checked before any is written, so a failure leaves
 * the instance as it was.
 *
 * Shadows: shadow depth reads the material only to alpha-test a mask. A visible casting instance is marked changed
 * (markChanged) when one of its items goes from opaque to mask or back, from blend or glass to opaque or mask (it enters
 * the views), or from one mask material to another, and recorded like a hidden caster when one goes from opaque or mask
 * to blend or to opaque or mask glass (sort class 3: it leaves them); the epoch counts each such call. An opaque item
 * that stays opaque, a blended one that stays blended (additive included) and one that stays out of the casters (blend
 * to glass and back, glass to glass) change no depth and mark nothing.
 *
 * Cost proportional to the instance's submeshes (plus one list move per later segment for an item whose key changes);
 * allocation-free, except where a spawn would allocate too: the first time the set meets a combination of mesh and
 * materials (a free-slot queue) or a state key (a segment). Fails on a material or submesh out of range.
 */
export function setDynamicMaterial(
  set: DynamicSet, arena: MeshArena, materials: MaterialSet, h: number, material: number, submesh: number | undefined,
  pipelines: PipelineLookup | null = null,
): void {
  const mesh = set.mesh[h], subs = set.itemCount[h], count = materials.alphaOf.length;
  if (!(Number.isInteger(material) && material >= 0 && material < count)) fail(`setMaterial: material ${material} out of range (the scene has ${count} materials)`);
  if (submesh !== undefined && !(Number.isInteger(submesh) && submesh >= 0 && submesh < subs)) {
    fail(`setMaterial: submesh ${submesh} out of range (mesh ${mesh} has ${subs} submesh${subs === 1 ? '' : 'es'})`);
  }
  const from = submesh === undefined ? 0 : submesh, to = submesh === undefined ? subs : submesh + 1;
  const u32 = set.recordsU32, own0 = arena.firstGeometry[mesh], first = itemOf(set, h, from), variants = SWAP_VARIANTS;
  // 1. Every submesh that changes is checked first, so a failure writes nothing.
  let it = first, changes = 0;
  for (let s = from; s < to; s++, it = set.itemNext[it]) {
    variants[s - from] = -1;
    if (u32[it * INSTANCE_FLOATS + I_MATERIAL] === material) continue;
    const own = arena.geometry.material[own0 + s];
    const geometry = arena.geometry.features[own0 + s];
    if (!overrideFits(materials, own, material, geometry)) {
      checkMaterialOverride(materials, own, material, `setMaterial: mesh ${mesh} submesh ${s}`, geometry);
    }
    if (!hookRowFits(arena, materials, material, set.itemGeometry[it])) {
      fail(`setMaterial: material ${material} (${materials.names[material]}) on mesh ${mesh} submesh ${s}: its hook reads vertex attributes the mesh does not have (MeshDesc.attributes)`);
    }
    set.pairs?.check('setMaterial', arena, materials, mesh, set.itemGeometry[it], material);
    const variant = swapVariant(set, arena, materials, set.itemGeometry[it], material, pipelines);
    if (variant < 0) {
      const word = (materials.featuresOf[material] | arena.geometry.features[set.itemGeometry[it]]) >>> 0;
      fail(
        `setMaterial: material ${material} (${materials.names[material]}) on mesh ${mesh} submesh ${s}: the scene has no pipeline for it `
        + `on this geometry (feature word 0x${word.toString(16)}${materials.features2Of[material] !== 0 ? `, second 0x${materials.features2Of[material].toString(16)}` : ''}); pipelines are compiled when a scene is built, for its materials on its `
        + 'meshes, and never in a frame',
      );
    }
    variants[s - from] = variant;
    changes++;
  }
  if (changes === 0) return;
  // 2. The uv0 words, the same for every item of the call (the mesh's range is per mesh): writeItem's foldUv steps,
  // each rounded to float32 where foldUv stores it, so the words equal a fresh spawn's bit for bit.
  const info = arena.meshInfo, mi = mesh * MESH_FLOATS + MI_UV0;
  let su = info[mi], sv = info[mi + 1], ou = info[mi + 2], ov = info[mi + 3];
  if (materials.uvFold[material] !== 0) {
    const m = materials.uv, k = material * 4;
    ou = Math.fround(ou * m[k] + m[k + 2]); ov = Math.fround(ov * m[k + 1] + m[k + 3]);
    su = Math.fround(su * m[k]); sv = Math.fround(sv * m[k + 1]);
  }
  const uvx = set.uvx;
  if (uvx !== null && uvx.on[h] !== 0) {
    const v = uvx.values, o = h * UV_FLOATS;
    ou = ou * v[o] + v[o + 2]; ov = ov * v[o + 1] + v[o + 3]; su *= v[o]; sv *= v[o + 1];
  }
  // 3. The items.
  if (set.targetMaterials !== null) noteTargetSampler(set, material, set.visibility === null ? DEFAULT_VISIBILITY : set.visibility[h]);
  const f = set.records, alpha = materials.alphaOf[material], group = materials.bindGroupOf[material];
  const glass = (materials.featuresOf[material] & FEATURE_GLASS) !== 0;
  let depth = false, leaves = false;
  it = first;
  for (let s = from; s < to; s++, it = set.itemNext[it]) {
    const variant = variants[s - from];
    if (variant < 0) continue;
    // Compare and pass both keys as int32. The Uint32Array store below preserves the unsigned sort order.
    const r = it * INSTANCE_FLOATS, key = set.itemKey[it] | 0, was = keyClass(key);
    set.itemVariant[it] = variant;
    set.itemBindGroup[it] = group;
    set.itemBlend[it] = alpha === ALPHA_BLEND ? 1 : 0;
    const now = itemKeyOf(materials, material, alpha, baseVariant(variant), group, set.itemGeometry[it], glass), cls = keyClass(now);
    set.itemKey[it] = now;
    u32[r + I_MATERIAL] = material;
    f[r + I_UV0] = su; f[r + I_UV0 + 1] = sv; f[r + I_UV0 + 2] = ou; f[r + I_UV0 + 3] = ov;
    markCold(set, it);
    // The blend list holds no keys (its order is the slot's and the submesh's), so blend to blend stays in place.
    if (now !== key && !(was === ALPHA_BLEND && cls === ALPHA_BLEND)) relistItem(set, it, key);
    // By key class: 0 and 1 cast, 2 (blend) and 3 (glass) do not. Into a casting class the item enters the views or
    // casts another depth; out of one it leaves them; from one mask to another its alpha test changes.
    if (was !== cls) { if (cls <= ALPHA_MASK) depth = true; else if (was <= ALPHA_MASK) leaves = true; } else if (cls === ALPHA_MASK) depth = true;
  }
  // 4. The slot's kind: the signature of the materials it now holds (signatureOf's hash, read from the records), and
  // whether they are all its mesh's own, as a spawn with them would file it.
  let sig = Math.imul(mesh + 1, 0x9e3779b1), ownAll = true;
  it = set.firstItem[h];
  for (let s = 0; s < subs; s++, it = set.itemNext[it]) {
    const m = u32[it * INSTANCE_FLOATS + I_MATERIAL];
    if (m !== arena.geometry.material[own0 + s]) ownAll = false;
    sig = Math.imul(sig ^ (m + 0x632be5ab), 0x85ebca6b);
    sig ^= sig >>> 13;
  }
  const io = h * SLOT_INFO;
  set.slotInfo[io + S_SIG] = bucketOf(set, (sig ^ (sig >>> 16)) & 0x3fffffff);
  set.slotInfo[io + S_STATE] = ownAll ? 1 : 0;
  // Its items may have left the solid list, and its sphere may differ.
  set.groups?.drop(h);
  // A rewrite in place (rewriteDynamic) must now look for changed keys.
  if (!ownAll) set.overrides = true;
  // The old sphere may reach a shadow view that the new one no longer intersects.
  const radius = materials.hookBounds ? Math.fround(arena.cullRadius[mesh] + slotDisplacement(set, materials, h)) : set.cullRadius[h];
  if (radius !== set.cullRadius[h]) depth = leaves = true;
  // 5. Shadow depth.
  if (depth || leaves) {
    set.epoch++;
    if (set.trackMoves && set.castShadow[h] !== 0 && set.visible[h] !== 0) {
      if (leaves) recordRemovedCaster(set, h);
      if (depth) markChanged(set, h);
    }
  }
  set.cullRadius[h] = radius;
}

/**
 * Sets the morph weights of instance h (a mesh with morph targets) from weights[offset …], one per target. Only a
 * changed weight rewrites its block and queues it for upload, and a caster whose weights changed refreshes the
 * shadow views that keep it, as one that moved would. Allocation-free; a no-op for a mesh without targets.
 */
export function setDynamicMorphWeights(set: DynamicSet, h: number, weights: ArrayLike<number>, offset: number): void {
  if (set.morph === null || set.morph.meshes.targets[set.mesh[h]] === 0) return;
  if (morph!.setMorphWeights(set.morph, h, set.mesh[h], weights, offset) && set.trackMoves && set.castShadow[h] !== 0 && set.visible[h] !== 0) {
    markChanged(set, h);
  }
}

/** Instance.lightMask: the channels in instance h's records; only those that change are uploaded. Allocation-free. */
export function setDynamicLightMask(set: DynamicSet, h: number, mask: number): void {
  if (!(Number.isInteger(mask) && mask >= -0x80000000 && mask <= 0xffffffff)) fail(`lightMask: ${String(mask)} is not a 32-bit integer of light channels`);
  const bits = mask >>> 0, u32 = set.recordsU32;
  let it = set.firstItem[h];
  for (let s = 0, n = set.itemCount[h]; s < n; s++, it = set.itemNext[it]) {
    const at = it * INSTANCE_FLOATS + I_LIGHT_MASK;
    if (u32[at] !== bits) { u32[at] = bits; markCold(set, it); }
  }
}

/**
 * Instance.visibility: the bits every camera view and pick reads from the next frame. The view targets the instance's
 * materials sample take the bits too, as at a spawn. Allocates only in a set whose instances all had the default bits.
 */
export function setDynamicVisibility(set: DynamicSet, h: number, bits: number): void {
  checkVisibilityBits(bits, 'visibility');
  const value = bits >>> 0;
  if (value === (set.visibility === null ? DEFAULT_VISIBILITY : set.visibility[h])) return;
  (set.visibility ??= new Uint32Array(set.capacity).fill(DEFAULT_VISIBILITY))[h] = value;
  if (set.targetMaterials === null) return;
  let it = set.firstItem[h];
  for (let s = 0, n = set.itemCount[h]; s < n; s++, it = set.itemNext[it]) noteTargetSampler(set, set.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL], value);
}

/** Instance.castShadows: a caster that starts or stops casting refreshes the shadow views as one shown or hidden does. */
export function setDynamicCastShadows(set: DynamicSet, h: number, casts: boolean): void {
  const v = casts ? 1 : 0;
  if (set.castShadow[h] === v) return;
  if (set.trackMoves && set.visible[h] !== 0) {
    if (v === 0) recordRemovedCaster(set, h); else markChanged(set, h);
  }
  set.castShadow[h] = v;
  set.epoch++;
}

/**
 * Shows or hides instance h (allocation-free). Hiding a shadow caster is recorded like a removal,
 * so a cached shadow view that held it is refreshed even when another caster appears in it in the
 * same frame (its caster count would not change). Showing one marks it changed, so the view that
 * now keeps it is refreshed even when another caster left that view in the same frame.
 */
export function setDynamicVisible(set: DynamicSet, _arena: MeshArena, h: number, visible: boolean): void {
  const v = visible ? 1 : 0;
  if (set.visible[h] === v) return;
  if (set.trackMoves && set.castShadow[h] !== 0) {
    if (v === 0) recordRemovedCaster(set, h); else markChanged(set, h);
  }
  set.visible[h] = v;
  set.groups?.drop(h);
  set.epoch++;
}

/** 1 when the ratios of slot h have an odd number of negative components (the shader's mirror test). */
export function mirrorOf(r: Float32Array, h: number): number {
  const o = h * STRETCH_FLOATS;
  return (r[o] < 0 ? 1 : 0) ^ (r[o + 1] < 0 ? 1 : 0) ^ (r[o + 2] < 0 ? 1 : 0);
}

/**
 * Moves the items of stretch-capable slot h between its mesh's stretch rows and mirror rows (whose pipelines have
 * clockwise front faces), as a material change re-keys them: the variant becomes that of the feature word with the
 * mirror bit flipped (the engine's table numbered both when the scene was built) and the item moves to its key's
 * segment, or the list is rebuilt at the next prepare when that is due or cheaper. Allocation-free.
 */
export function setMirrored(set: DynamicSet, h: number, mirrored: number): void {
  const st = set.st!;
  if (st.mirrored[h] === mirrored) return;
  st.mirrored[h] = mirrored;
  const table = set.features!, shift = mirrored !== 0 ? st.submeshCount[set.mesh[h]] : -st.submeshCount[set.mesh[h]];
  let it = set.firstItem[h];
  for (let s = 0, n = set.itemCount[h]; s < n; s++, it = set.itemNext[it]) {
    const key = set.itemKey[it], variant = set.itemVariant[it], g = set.itemGeometry[it] + shift;
    const word = table.words[(variant / BASE_VARIANTS) | 0] ^ FEATURE_MIRROR;
    set.itemGeometry[it] = g;
    set.itemVariant[it] = wordIndexOf(table, word, variantHook(table, variant), variantWord2(table, variant)) * BASE_VARIANTS + baseVariant(variant);
    // The geometry is the key's low 16 bits; class, base variant and bind group stay.
    set.itemKey[it] = (key & ~0xffff) | g;
    relistItem(set, it, key | 0);
  }
  set.epoch++;
}

export function checkUniformMeshScale(mesh: number, names: MeshNames | null, sx: number, sy: number, sz: number): void {
  if (sx === sy && sy === sz && sx >= 0) return;
  // A mesh an edit added takes no stretch: true, so that advice would only lead to the next refusal. In the development
  // copy only: a page that scales nothing by axis carries no second message.
  // development only {
  if (names?.added?.has(mesh)) fail(`setScale: (${sx}, ${sy}, ${sz}) on an instance of mesh ${mesh}${meshName(names, mesh)}: unequal or negative components do not fit a mesh an edit added; give one scale, or put the mesh with stretch: true in the scene content from the start`);
  // } development only
  fail(`setScale: (${sx}, ${sy}, ${sz}) on an instance of mesh ${mesh}${meshName(names, mesh)}: unequal or negative components need stretch: true on the mesh`);
}

/**
 * The per-axis scale of instance h (Scene.setScale): word 3 the largest |component|, the ratios the components divided
 * by it. A stretch-capable instance whose ratios gain or lose a mirror moves its items to the other rows (setMirrored);
 * a caster whose ratios changed refreshes the shadow views that keep it, as one that moved would (its slot's eight
 * floats may not have changed). On an instance of a mesh SceneOptions.stretch does not list only equal, non-negative
 * components are allowed, and they write word 3 as setTransform does; `names` (the arena's) names the mesh in the
 * error. Fails on a non-finite component. Allocation-free.
 */
export function setDynamicScale(set: DynamicSet, h: number, sx: number, sy: number, sz: number, names: ReadonlyMap<string, number> | null = null): void {
  const n = DRAW_IN;
  n[0] = sx; n[1] = sy; n[2] = sz;
  writeDynamicScale(set, h, names);
}

/** setDynamicScale with sx, sy, sz in DRAW_IN. */
export function writeDynamicScale(set: DynamicSet, h: number, names: ReadonlyMap<string, number> | null): void {
  const n = DRAW_IN, sx = n[0], sy = n[1], sz = n[2];
  if (!(Number.isFinite(sx) && Number.isFinite(sy) && Number.isFinite(sz))) fail(`setScale: scale (${sx}, ${sy}, ${sz}) is not finite`);
  const st = set.st;
  if (st === null || st.capable[h] === 0) {
    if (sx !== sy || sy !== sz || sx < 0) checkUniformMeshScale(set.mesh[h], names, sx, sy, sz);
    set.transforms[h * TRANSFORM_FLOATS + 3] = sx;
    markDirty(set, h);
    return;
  }
  const r = st.ratios, o = h * STRETCH_FLOATS, rx = r[o], ry = r[o + 1], rz = r[o + 2];
  const mirrored = writeScaleFromInput(set.transforms, r, h, n);
  st.reflected[h] = 0;
  if (r[o] !== rx || r[o + 1] !== ry || r[o + 2] !== rz) {
    markStretchDirty(st, h);
    if (set.trackMoves && set.castShadow[h] !== 0 && set.visible[h] !== 0) markChanged(set, h);
  }
  if (st.mirrored[h] !== mirrored) setMirrored(set, h, mirrored);
  markDirty(set, h);
}

/**
 * setTransform's uniform scale on slot h of a set with a stretch region (the scene's setTransform calls this for word
 * 3, once it has refused a negative scale on an instance that cannot mirror: engine-scene.ts refuseNegativeScale). On
 * a stretch-capable instance it sets the largest axis and keeps the ratios, and a negative scale reflects the instance
 * through its origin: |s| goes to word 3 and the ratios are negated, which flips the mirror. The ratios keep a flag
 * (reflected), so writing the same negative scale again changes nothing. Any other instance gets word 3 as written.
 * Allocation-free.
 */
export function writeUniformScale(set: DynamicSet, h: number, s: number): void {
  const st = set.st!;
  if (st.capable[h] === 0) { set.transforms[h * TRANSFORM_FLOATS + 3] = s; return; }
  const negative = s < 0 ? 1 : 0;
  set.transforms[h * TRANSFORM_FLOATS + 3] = negative !== 0 ? -s : s;
  if (st.reflected[h] === negative) return;
  st.reflected[h] = negative;
  const r = st.ratios, o = h * STRETCH_FLOATS;
  r[o] = -r[o]; r[o + 1] = -r[o + 1]; r[o + 2] = -r[o + 2];
  markStretchDirty(st, h);
  if (set.trackMoves && set.castShadow[h] !== 0 && set.visible[h] !== 0) markChanged(set, h);
  setMirrored(set, h, st.mirrored[h] ^ 1);
}

/**
 * Slots [first, first + count) of the bulk ratios (Scene.stretch) were written: they go up with the next prepare, and
 * casters among them count as moved. A stretch-capable slot whose ratios gained or lost a mirror moves its items to the
 * other rows. O(count), allocation-free; ratios of slots that are not stretch-capable are uploaded and never read.
 */
export function markStretchedRange(set: DynamicSet, first: number, count: number): void {
  const st = set.st;
  if (st === null) return;
  const end = markRange(st, first, count, set.count);
  if (end === 0) return;
  const r = st.ratios, capable = st.capable, mirrored = st.mirrored;
  for (let h = Math.max(0, first); h < end; h++) {
    if (capable[h] === 0 || set.handles[h] === 0) continue;
    const m = mirrorOf(r, h);
    if (m !== mirrored[h]) setMirrored(set, h, m);
  }
}

/** Item `s` (submesh index) of slot h's chain. */
export function itemOf(set: DynamicSet, h: number, s: number): number {
  let it = set.firstItem[h];
  for (let k = 0; k < s; k++) it = set.itemNext[it];
  return it;
}

/**
 * Puts the blend list in (slot, submesh) order. The far-to-near sort is stable, so this order
 * decides between items at the same distance, which one instance's submeshes always are: they draw
 * in the mesh's own submesh order, and two instances at one distance in slot order, whatever spawns
 * and removals came before. Holes (items of removed instances) are ordered by the slot they belong
 * to (ownerOf), so when a spawn keeps a slot's items they are in place already. Within an instance
 * geometry indices follow the submesh order. One sort of slot · 2^16 + geometry while slots fit in
 * 16 bits, else a sort by geometry and a stable one by slot. Allocation-free.
 */
function sortBlendItems(set: DynamicSet): void {
  const keys = set.sorter.keys, values = set.sorter.values, list = set.blendItems, n = set.blendCount;
  const u32 = set.recordsU32, geometry = set.itemGeometry;
  if (set.capacity <= 0x10000) {
    for (let k = 0; k < n; k++) { const it = list[k]; keys[k] = (u32[it * INSTANCE_FLOATS + I_TRANSFORM] << 16 | geometry[it]) >>> 0; values[k] = it; }
    sortKeys(set.sorter, n);
  } else {
    for (let k = 0; k < n; k++) { const it = list[k]; keys[k] = geometry[it]; values[k] = it; }
    sortKeys(set.sorter, n);
    for (let k = 0; k < n; k++) keys[k] = u32[values[k] * INSTANCE_FLOATS + I_TRANSFORM];
    sortKeys(set.sorter, n);
  }
  for (let k = 0; k < n; k++) { const it = values[k]; list[k] = it; set.itemPos[it] = k; }
  set.blendOrderDirty = false;
  set.blendMoveCount = 0;
}

/**
 * Puts the blend list back in (slot, submesh) order when only the items in blendMoves may stand
 * out of it: takes them out (the others keep their order, closed up), sorts them, and inserts each
 * at its place found by binary search, the last first, shifting the items after it up by the ones
 * still to come. Linear moves and position writes from the first place that changed, and record
 * reads only for the moved items and their searches, where sortBlendItems reads a record per item
 * and sorts them all. Allocation-free.
 */
function mergeBlendItems(set: DynamicSet): void {
  const list = set.blendItems, pos = set.itemPos, moves = set.blendMoves, n = set.blendCount;
  // 1. Each listed one out, once (an entry is stale when its item was unlisted, or listed elsewhere, since).
  let k = 0, from = n;
  for (let i = 0, c = set.blendMoveCount; i < c; i++) {
    const it = moves[i], p = pos[it];
    if (p < 0 || p >= n || list[p] !== it) continue;
    list[p] = NO_ITEM;
    if (p < from) from = p;
    moves[k++] = it;
  }
  set.blendOrderDirty = false;
  set.blendMoveCount = 0;
  if (k === 0) return;
  let w = from;
  for (let r = from; r < n; r++) { const it = list[r]; if (it !== NO_ITEM) list[w++] = it; }
  // 2. Them in order (insertion sort: a few).
  for (let i = 1; i < k; i++) {
    const it = moves[i], key = blendOrderOf(set, it);
    let j = i - 1;
    for (; j >= 0 && blendOrderOf(set, moves[j]) > key; j--) moves[j + 1] = moves[j];
    moves[j + 1] = it;
  }
  // 3. Each into place, the last first: [lo, hi) of the closed-up list moves up by the j + 1 still to insert.
  let hi = n - k;
  for (let j = k - 1; j >= 0; j--) {
    const it = moves[j], key = blendOrderOf(set, it);
    let lo = 0, h = hi;
    while (lo < h) { const mid = (lo + h) >>> 1; if (blendOrderOf(set, list[mid]) < key) lo = mid + 1; else h = mid; }
    if (hi > lo) list.copyWithin(lo + j + 1, lo, hi);
    list[lo + j] = it;
    hi = lo;
  }
  // 4. Positions from the first place that changed.
  for (let p = Math.min(from, hi); p < n; p++) pos[list[p]] = p;
}

/** Sorts the opaque/mask items of live instances by state key into segments and lists the blended ones (lazily). */
function rebuildOrder(set: DynamicSet): void {
  const keys = set.sorter.keys, values = set.sorter.values, inst = set.itemInstance, pos = set.itemPos;
  let n = 0, b = 0;
  for (let it = 0; it < set.itemTotal; it++) {
    if (inst[it] === NULL_SLOT) { pos[it] = -1; continue; }
    if (set.itemBlend[it] !== 0) { pos[it] = b; set.blendItems[b++] = it; continue; }
    keys[n] = set.itemKey[it];
    values[n] = it;
    n++;
  }
  sortKeys(set.sorter, n);
  let segs = 0;
  for (let k = 0; k < n; k++) {
    const it = values[k];
    set.sortedSolid[k] = it;
    pos[it] = k;
    if (segs === 0 || set.segKey[segs - 1] !== keys[k]) {
      if (segs >= set.segKey.length) growSegments(set);
      set.segKey[segs++] = keys[k];
    }
    set.segEnd[segs - 1] = k + 1;
  }
  set.segCount = segs;
  let casters = 0, glass = 0;
  for (let k = 0; k < segs; k++) {
    if (set.segKey[k] < NO_CAST_KEY) casters++;
    if (set.segKey[k] < GLASS_KEY) glass++;
  }
  set.casterSegs = casters;
  set.glassSeg = glass;
  set.solidCount = n;
  set.blendCount = b;
  set.holes = 0;
  set.rebuilds++;
  set.orderDirty = false;
  // Listed in item order, which follows the order of spawns, not of slots: sorted in full.
  set.blendOrderDirty = true;
  set.blendMoveCount = BLEND_MOVES + 1;
}

// The sign scratch (sign-bits.ts) as constants of this module, not used through the imported
// bindings: in Node on x64 the opaque cull measured 7.4–7.5 ns per instance with the imports in
// the loop and 7.0–7.1 with these, which is what it took when the arrays were created here.
const signF = SIGN_F, signI = SIGN_I, HI = SIGN_HI;

/** Keeps the ball of h as last prepared (shadowFrom), before it changes. */
function noteFrom(set: DynamicSet, h: number): void {
  const from = set.shadowFrom, s = set.shadowXf, o = h * TRANSFORM_FLOATS, b = h * 4;
  from[b] = s[o]; from[b + 1] = s[o + 1]; from[b + 2] = s[o + 2]; from[b + 3] = s[o + 3];
}

/** Flags h as moved when its transform differs from the last one compared. */
function trackMove(set: DynamicSet, h: number): void {
  const t = set.transforms, s = set.shadowXf, o = h * TRANSFORM_FLOATS;
  if (t[o] === s[o] && t[o + 1] === s[o + 1] && t[o + 2] === s[o + 2] && t[o + 3] === s[o + 3]
    && t[o + 4] === s[o + 4] && t[o + 5] === s[o + 5] && t[o + 6] === s[o + 6] && t[o + 7] === s[o + 7]) return;
  noteFrom(set, h);
  for (let k = 0; k < TRANSFORM_FLOATS; k++) s[o + k] = t[o + k];
  if (set.moved[h] === 0) { set.moved[h] = 1; set.movedList[set.movedCount++] = h; }
}

/**
 * Uploads the elements list[0, count) (indices, `stride` bytes each, unique)
 * and the range [rangeFirst, rangeEnd) of `data` into `buffer`: as one write
 * when they fill their span densely, else sorted into runs that absorb gaps
 * of up to `gap` elements. Returns the bytes written; counts the calls in
 * set.uploadWrites. Allocation-free.
 */
function uploadRuns(
  set: DynamicSet, store: number, data: ArrayBufferLike, stride: number,
  list: Int32Array, count: number, rangeFirst: number, rangeEnd: number, gap: number, base = 0,
): number {
  const hasRange = rangeEnd > rangeFirst;
  let lo = hasRange ? rangeFirst : 0x7fffffff, hi = hasRange ? rangeEnd - 1 : -1;
  for (let k = 0; k < count; k++) { const v = list[k]; if (v < lo) lo = v; if (v > hi) hi = v; }
  if (hi < lo) return 0;
  const span = hi - lo + 1;
  if ((count + (rangeEnd - rangeFirst)) * DENSE >= span) {
    set.stores.write(store, base + lo * stride, data, base + lo * stride, span * stride);
    set.uploadWrites++;
    return span * stride;
  }
  const keys = set.uploadSorter.keys;
  for (let k = 0; k < count; k++) keys[k] = list[k];
  sortKeys(set.uploadSorter, count);
  let bytes = 0, start = -1, end = -1, rangeDone = !hasRange;
  // Intervals in ascending order (the bulk range among the single elements), merged across small gaps.
  for (let k = 0; k <= count; k++) {
    let a: number, b: number;
    if (!rangeDone && (k === count || rangeFirst <= keys[k])) { a = rangeFirst; b = rangeEnd; rangeDone = true; k--; }
    else if (k === count) break;
    else { a = keys[k]; b = a + 1; }
    if (start >= 0 && a <= end + gap) { if (b > end) end = b; continue; }
    if (start >= 0) {
      set.stores.write(store, base + start * stride, data, base + start * stride, (end - start) * stride);
      set.uploadWrites++;
      bytes += (end - start) * stride;
    }
    start = a; end = b;
  }
  if (start >= 0) {
    set.stores.write(store, base + start * stride, data, base + start * stride, (end - start) * stride);
    set.uploadWrites++;
    bytes += (end - start) * stride;
  }
  return bytes;
}

/**
 * Uploads the dirty ratios and the bulk range of a stretch region, with the transforms' run rule: the region's vec4 of
 * slot h is element 2 · capacity + h of the transform buffer and of the ArrayBuffer behind set.transforms. The bulk
 * range joins the frame's bulk-moved range, so the shadow views take its casters for moved. Allocation-free.
 */
function uploadStretch(set: DynamicSet, st: DynamicStretch, track: boolean): number {
  const base = 2 * set.capacity, list = st.dirtyList, n = st.dirtyCount;
  for (let k = 0; k < n; k++) { const h = list[k]; st.dirty[h] = 0; list[k] = base + h; }
  const rf = st.rangeFirst, re = st.rangeEnd, hasRange = re > rf;
  const bytes = uploadRuns(set, STORE_TRANSFORMS, set.transforms.buffer, STRETCH_BYTES, list, n, hasRange ? base + rf : 0, hasRange ? base + re : 0, TRANSFORM_GAP);
  if (track && hasRange) {
    if (set.movedRangeEnd <= set.movedRangeFirst) { set.movedRangeFirst = rf; set.movedRangeEnd = re; }
    else { if (rf < set.movedRangeFirst) set.movedRangeFirst = rf; if (re > set.movedRangeEnd) set.movedRangeEnd = re; }
  }
  st.dirtyCount = 0;
  st.rangeFirst = 0; st.rangeEnd = 0;
  return bytes;
}

/**
 * `visible` as a camera view with `mask` sees it: an instance stays visible when its bits overlap the mask. The set's
 * own array while every instance has the default bits and the mask admits them (every single-camera frame);
 * otherwise a scratch of the set's, rewritten for the view. Allocation-free after the first masked view.
 */
export function viewVisibleOf(set: DynamicSet, mask: number): Uint8Array {
  mask >>>= 0;
  const bits = set.visibility;
  if (mask === ALL_VISIBILITY || (bits === null && (mask & DEFAULT_VISIBILITY) !== 0)) return set.visible;
  const out = set.viewVisible ??= new Uint8Array(set.capacity);
  const vis = set.visible, n = set.count;
  if (bits === null) out.fill(0, 0, n);
  else for (let h = 0; h < n; h++) out[h] = vis[h] & (((bits[h] & mask) >>> 0) !== 0 ? 1 : 0);
  return out;
}

/** The eye and the view axis prepareDynamic hands to prepareDynamicAt. */
const eyeAxisScratch = new Float64Array(6);

export function prepareDynamic(
  set: DynamicSet, arena: MeshArena, planes: Float32Array,
  eyeX: number, eyeY: number, eyeZ: number, checkBlendedGlass = false, axisX = 0, axisY = 0, axisZ = 0, mask = ALL_VISIBILITY,
): void {
  const e = eyeAxisScratch;
  e[0] = eyeX; e[1] = eyeY; e[2] = eyeZ; e[3] = axisX; e[4] = axisY; e[5] = axisZ;
  prepareDynamicAt(set, arena, planes, e, checkBlendedGlass, mask);
}

/**
 * prepareDynamic with the eye (x, y, z) and the orthographic view axis (0, 0, 0 under a perspective projection) in
 * `eyeAxis`: the renderer's form, which passes no double across the call (a double passed to a function that is not
 * inlined is boxed, every frame).
 */
export function prepareDynamicAt(
  set: DynamicSet, arena: MeshArena, planes: Float32Array, eyeAxis: Float64Array, checkBlendedGlass: boolean, mask: number,
): void {
  const t0 = performance.now();
  let uploadBytes = 0, moved = 0;
  set.uploadWrites = 0;
  // 1. Dirty transforms: the TRS floats go up as written.
  const track = set.trackMoves;
  if (track) {
    set.shadowStep++;
    for (let k = 0; k < set.movedCount; k++) set.moved[set.movedList[k]] = 0;
    set.movedCount = 0;
    set.movedRangeFirst = set.rangeFirst; set.movedRangeEnd = set.rangeEnd;
    // Casters marked changed since the last prepare (markChanged) count as moved in this one.
    for (let k = 0; k < set.changedCount; k++) {
      const h = set.changedList[k];
      set.changed[h] = 0; set.moved[h] = 1; set.movedList[set.movedCount++] = h;
      noteFrom(set, h);
    }
    set.changedCount = 0;
  }
  // Before the dirty list is consumed: a grouped instance whose pose changed leaves its group.
  if (set.groups !== null) set.groups.moved(set);
  const rf = set.rangeFirst, re = set.rangeEnd, dl = set.dirtyList;
  if (re > rf) {
    moved += re - rf;
    // The range counts as moved without a comparison. A later single-slot write
    // must compare against this pose, even when it restores the pre-range pose.
    if (track) {
      const t = set.transforms, s = set.shadowXf;
      for (let i = rf * TRANSFORM_FLOATS, end = re * TRANSFORM_FLOATS; i < end; i++) s[i] = t[i];
    }
  }
  if (re <= rf && set.dirtyCount <= SPARSE_UPLOADS) {
    // A few movers: one write each.
    for (let k = 0; k < set.dirtyCount; k++) {
      const h = dl[k];
      set.dirty[h] = 0;
      if (track) trackMove(set, h);
      moved++;
      set.stores.write(STORE_TRANSFORMS, h * TRANSFORM_BYTES, set.transforms.buffer, h * TRANSFORM_BYTES, TRANSFORM_BYTES);
      uploadBytes += TRANSFORM_BYTES;
      set.uploadWrites++;
    }
  } else {
    // Many: the ones outside the bulk range, then the range with them as sorted runs.
    let n = 0;
    for (let k = 0; k < set.dirtyCount; k++) {
      const h = dl[k];
      set.dirty[h] = 0;
      if (h >= rf && h < re) continue;
      if (track) trackMove(set, h);
      moved++;
      dl[n++] = h;
    }
    uploadBytes += uploadRuns(set, STORE_TRANSFORMS, set.transforms.buffer, TRANSFORM_BYTES, dl, n, rf, re, TRANSFORM_GAP);
  }
  set.dirtyCount = 0;
  set.rangeFirst = 0; set.rangeEnd = 0;
  set.fields?.layout.both?.pack(set, track);
  // Ratios of stretched instances (only in a set with a stretch region).
  if (set.st !== null && (set.st.dirtyCount > 0 || set.st.rangeEnd > set.st.rangeFirst)) uploadBytes += uploadStretch(set, set.st, track);
  // Instance field blocks (only in a scene that declares fields).
  if (set.fields !== null && (set.fields.dirtyCount > 0 || set.fields.rangeEnd > set.fields.rangeFirst)) uploadBytes += uploadFields(set, set.fields);
  // 2. Dirty records, as sorted runs.
  if (set.coldCount > 0) {
    uploadBytes += uploadRuns(set, STORE_RECORDS, set.records.buffer, INSTANCE_BYTES, set.coldList, set.coldCount, 0, 0, RECORD_GAP);
    for (let k = 0; k < set.coldCount; k++) set.coldMark[set.coldList[k]] = 0;
    set.coldCount = 0;
  }
  // Morph blocks whose weights changed (only in a scene with morph targets).
  if (set.morph !== null && set.morph.dirtyCount > 0) {
    set.uploadWrites += set.morph.dirtyCount;
    uploadBytes += morph!.uploadMorph(set.morph);
  }
  if (set.orderDirty) rebuildOrder(set);
  set.listOps = 0;
  const t1 = performance.now();

  // 3. Opaque and mask: already in state order, one segment per state key, so per pipeline
  // variant, bind group and geometry. Each segment's items are culled in one loop that only
  // writes the draw order; the segment then becomes one instanced draw if anything of it is in view.
  // The cull sphere is centred on the instance origin (radius |c| + r scaled), so the
  // test needs no rotation; the far plane is skipped since the projection has none.
  const tr = set.transforms, cullR = set.cullRadius, inst = set.itemInstance;
  let vis = viewVisibleOf(set, mask);
  if (set.cutoff !== null) vis = set.cutoff.instances(set, vis);
  const p0 = planes[0], p1 = planes[1], p2 = planes[2], p3 = planes[3], p4 = planes[4], p5 = planes[5], p6 = planes[6], p7 = planes[7];
  const p8 = planes[8], p9 = planes[9], p10 = planes[10], p11 = planes[11], p12 = planes[12], p13 = planes[13], p14 = planes[14], p15 = planes[15];
  const p16 = planes[16], p17 = planes[17], p18 = planes[18], p19 = planes[19];
  const list = set.list, d = list.data, geo = arena.geometry, order = set.drawOrder;
  const sorted = set.sortedSolid, segEnd = set.segEnd, segCount = set.segCount, glassSeg = set.glassSeg;
  let n = 0, tested = 0, triangles = 0, k = 0, culled = 0;
  // Through the groups when the scene chose them and this view tests the set's own visibility (no mask, no cutoff).
  const groups = set.groups, grouped = groups !== null && vis === set.visible && groups.takes(set, planes);
  if (grouped) {
    n = groups.cullSolid(set, geo, planes);
    triangles = set.triangles;
    culled = set.culled;
  } else list.count = 0;
  for (let s = 0; !grouped && s < segCount; s++) {
    // The first glass segment: part A of a split main pass ends at the draws made so far (forward-pass.ts).
    if (s === glassSeg) set.glassStart = list.count;
    const end = segEnd[s], first = n;
    for (; k < end; k++) {
      const it = sorted[k];
      const h = inst[it];
      const o = h * TRANSFORM_FLOATS;
      const x = tr[o], y = tr[o + 1], z = tr[o + 2], r = -cullR[h] * tr[o + 3];
      // No branch on the outcome. Instances scattered over the view pass and fail in no order a
      // branch predictor can learn, and a missed prediction costs more than the planes it would
      // skip; so every plane is tested, the item is written, and the count advances by 0 or 1.
      // (A hidden instance and the null slot of a removed one have visible 0.)
      signF[0] = p0 * x + p1 * y + p2 * z + p3 - r;
      signF[1] = p4 * x + p5 * y + p6 * z + p7 - r;
      signF[2] = p8 * x + p9 * y + p10 * z + p11 - r;
      signF[3] = p12 * x + p13 * y + p14 * z + p15 - r;
      signF[4] = p16 * x + p17 * y + p18 * z + p19 - r;
      const v = vis[h];
      order[n] = it;
      tested += v;
      n += v & ((signI[HI] | signI[2 + HI] | signI[4 + HI] | signI[6 + HI] | signI[8 + HI]) >>> 31 ^ 1);
    }
    if (n > first) {
      const it = order[first], g = set.itemGeometry[it];
      pushDraw(list, set.itemVariant[it], set.itemBindGroup[it], g, first, n - first);
      triangles += (geo.indexCount[g] / 3) * (n - first);
    }
  }
  if (!grouped) {
    culled = tested - n;
    set.opaqueEnd = list.count;
    // Without glass segments there are no glass draws: they begin, and end, where the solids end.
    if (glassSeg >= segCount) set.glassStart = list.count;
  }
  const t2 = performance.now();

  // 4. Blended: cull, key by squared distance (or depth along an orthographic view axis, clamped at 0 behind the eye),
  // sort far to near, append. Equal keys keep the blend list's order.
  const eyeX = eyeAxis[0], eyeY = eyeAxis[1], eyeZ = eyeAxis[2], axisX = eyeAxis[3], axisY = eyeAxis[4], axisZ = eyeAxis[5];
  const ortho = axisX !== 0 || axisY !== 0 || axisZ !== 0;
  if (set.blendOrderDirty) { if (set.blendMoveCount > BLEND_MOVES) sortBlendItems(set); else mergeBlendItems(set); }
  const keys = set.sorter.keys, values = set.sorter.values;
  let m = 0;
  for (let k = 0; k < set.blendCount; k++) {
    const it = set.blendItems[k];
    const h = inst[it];
    if (vis[h] === 0) continue;
    const o = h * TRANSFORM_FLOATS;
    const x = tr[o], y = tr[o + 1], z = tr[o + 2], r = -cullR[h] * tr[o + 3];
    if (p0 * x + p1 * y + p2 * z + p3 < r || p4 * x + p5 * y + p6 * z + p7 < r || p8 * x + p9 * y + p10 * z + p11 < r
      || p12 * x + p13 * y + p14 * z + p15 < r || p16 * x + p17 * y + p18 * z + p19 < r) { culled++; continue; }
    const dx = x - eyeX, dy = y - eyeY, dz = z - eyeZ;
    F32[0] = ortho ? Math.max(0, dx * axisX + dy * axisY + dz * axisZ) : dx * dx + dy * dy + dz * dz;
    keys[m] = BLEND_KEY | blendDepth();
    values[m] = it;
    m++;
  }
  sortKeys(set.sorter, m);
  const t3 = performance.now();
  let prevV = -1, prevB = -1, prevG = -1;
  let blendedGlassVisible = false;
  const features = checkBlendedGlass ? set.features : null;
  for (let k = 0; k < m; k++) {
    const it = values[k];
    order[n] = it;
    const v = set.itemVariant[it], b = set.itemBindGroup[it], g = set.itemGeometry[it];
    if (v === prevV && b === prevB && g === prevG) {
      d[(list.count - 1) * DRAW_FIELDS + D_INSTANCE_COUNT]++;
    } else {
      pushDraw(list, v, b, g, n, 1);
      prevV = v; prevB = b; prevG = g;
      if (features !== null && !blendedGlassVisible) blendedGlassVisible = (variantWord(features, v) & FEATURE_GLASS) !== 0;
    }
    triangles += geo.indexCount[g] / 3;
    n++;
  }
  if (n > 0) {
    set.stores.write(STORE_ORDER, 0, order.buffer, 0, n * 4);
    uploadBytes += n * 4;
  }
  const t4 = performance.now();
  set.blendedGlassVisible = blendedGlassVisible;
  set.visibleItems = n;
  set.culled = culled;
  set.triangles = triangles;
  set.transformsUploaded = moved;
  set.uploadBytes = uploadBytes;
  set.msTransforms = t1 - t0;
  set.msCull = t2 - t1;
  set.msSort = t3 - t2;
  set.msWrite = t4 - t3;
}

/** Checks the already visible part-B items, where both solid and alpha-blended glass are drawn. */
export function roughGlassVisible(set: DynamicSet, roughMaterials: Uint8Array): boolean {
  const { list, glassStart, drawOrder, recordsU32, visibleItems } = set;
  if (glassStart === list.count) return false;
  // One draw can instance several materials with the same bindings, so check the instance records.
  const first = list.data[glassStart * DRAW_FIELDS + D_FIRST_INSTANCE];
  for (let i = first; i < visibleItems; i++) {
    if (roughMaterials[recordsU32[drawOrder[i] * INSTANCE_FLOATS + I_MATERIAL]] === 1) return true;
  }
  return false;
}

/**
 * Spawns the statics `indices` names (static-world.ts StaticPlan.spawned) into the dynamic set, at scene build, after its shadow views
 * are bound (bindShadowScene): each becomes a dynamic instance whose handle nobody holds, drawn by the per-frame path
 * like any spawned one, with the static's materials, tint, light mask, shadow flag, morph weights, position, rotation
 * and scale (a per-axis or negative one through setDynamicScale: the scene build lists the mesh for the dynamic set's
 * stretch region, renderer.ts) and its lightmap placement in its records (setDynamicLightmap). Load time.
 */
export function spawnStatics(
  set: DynamicSet, arena: MeshArena, materials: MaterialSet, statics: readonly ResolvedStatic[], indices: readonly number[],
): number[] {
  const slots: number[] = [];
  for (const si of indices) {
    const s = statics[si];
    const slot = spawnDynamic(set, arena, materials, s.mesh, {
      materials: s.materials, tint: s.tint, user: s.user, fields: s.fields, lightMask: s.lightMask, castShadows: s.castShadows !== false, morphWeights: s.morphWeights, visibility: s.visibility,
    });
    set.staticSlot[slot] = 1;
    set.statics++;
    slots.push(slot);
    const axes = staticAxes(s.scale), p = s.position, q = s.rotation;
    writeTransform(set.transforms, slot, p[0], p[1], p[2], q[0], q[1], q[2], q[3], axes === null ? staticUniform(s.scale) : 1);
    if (axes !== null) setDynamicScale(set, slot, axes[0], axes[1], axes[2], arena.names);
    markDirty(set, slot);
    const lm = s.lightmap;
    if (lm) {
      if (!(lm.atlas >= 0 && lm.atlas < 256)) fail(`static ${si}: lightmap atlas out of range`);
      setDynamicLightmap(set, slot, lm.atlas, lm.scale[0], lm.scale[1], lm.offset[0], lm.offset[1]);
    }
  }
  return slots;
}

// The joint palette allocator of a scene (Scene.allocateJoints, freeJoints, markJoints), on either backend: CPU
// state only. Each renderer keeps the GPU copy, which allocateJointRange's `grow` callback replaces, and uploads
// the dirty range in its frame.

/** Joints 0..255 stay identity: unrigged skinned instances use them (uint8 joint indices). */
export const IDENTITY_JOINTS = 256;
export const JOINT_FLOATS = 12;

/**
 * A scene's joint palette and its allocator state (RenderScene's joint fields; the WebGL 2 scene has the same):
 * what allocateJointRange, freeJoints and markJoints work on, on either backend.
 */
export interface JointState {
  /** The CPU palette: JOINT_FLOATS floats (a 3×4 matrix) per joint; replaced when it grows. */
  joints: Float32Array;
  /** Joints in use or freed below this; the next new range starts here. */
  jointHigh: number;
  /** Free ranges below jointHigh, sorted by first joint, merged with their neighbours. */
  jointFreeFirst: Int32Array;
  jointFreeCount: Int32Array;
  jointFreeRanges: number;
  /** The highest jointHigh so far: joints above it were never handed out and still hold identity. */
  jointPeak: number;
  /** Joints [jointDirtyFirst, jointDirtyEnd) changed since the last upload. */
  jointDirtyFirst: number;
  jointDirtyEnd: number;
}

/**
 * allocateJoints on any backend: hands out `count` joints and, when the palette has to grow, calls `grow` with the
 * grown CPU copy (already in scene.joints) for the backend to replace and fill its own.
 */
export function allocateJointRange(scene: JointState, count: number, grow: (joints: Float32Array) => void): number {
  if (!(count > 0 && Number.isInteger(count))) fail(`allocateJoints: count must be a positive integer, got ${count}`);
  const ff = scene.jointFreeFirst, fc = scene.jointFreeCount;
  for (let i = 0; i < scene.jointFreeRanges; i++) {
    if (fc[i] < count) continue;
    const first = ff[i];
    if (fc[i] === count) {
      for (let k = i + 1; k < scene.jointFreeRanges; k++) { ff[k - 1] = ff[k]; fc[k - 1] = fc[k]; }
      scene.jointFreeRanges--;
    } else { ff[i] += count; fc[i] -= count; }
    resetJoints(scene, first, count);
    return first;
  }
  const first = scene.jointHigh;
  // Joints given back at the top and handed out again still hold their last owner's matrices.
  if (first < scene.jointPeak) resetJoints(scene, first, Math.min(count, scene.jointPeak - first));
  const capacity = scene.joints.length / JOINT_FLOATS;
  if (first + count > capacity) {
    const next = Math.max(capacity * 2, first + count);
    const joints = new Float32Array(next * JOINT_FLOATS);
    joints.set(scene.joints);
    for (let j = capacity; j < next; j++) joints[j * 12] = joints[j * 12 + 5] = joints[j * 12 + 10] = 1;
    // Grown on the GPU first: when that throws (a WebGL 2 table past the context's rows), the scene keeps the joints
    // and capacity it had, so a smaller allocation still fits both.
    grow(joints);
    scene.joints = joints;
  }
  scene.jointHigh += count;
  if (scene.jointHigh > scene.jointPeak) scene.jointPeak = scene.jointHigh;
  return first;
}

function resetJoints(scene: JointState, first: number, count: number): void {
  const j = scene.joints;
  for (let k = first * JOINT_FLOATS, end = (first + count) * JOINT_FLOATS; k < end; k++) j[k] = 0;
  for (let k = first; k < first + count; k++) j[k * 12] = j[k * 12 + 5] = j[k * 12 + 10] = 1;
  markJoints(scene, first, count);
}

/**
 * Returns joints [first, first + count) to the allocator (merged with free
 * neighbours; a range that ends at the top lowers it). A range outside the
 * allocated joints or overlapping a free one is ignored, so freeing twice is
 * harmless. Instances still drawing with these joints keep reading whatever
 * the next owner writes. Allocation-free unless the free list grows.
 */
export function freeJoints(scene: JointState, first: number, count: number): void {
  if (!(count > 0) || !(first >= IDENTITY_JOINTS) || first + count > scene.jointHigh || !Number.isInteger(first) || !Number.isInteger(count)) return;
  const end = first + count;
  let ff = scene.jointFreeFirst, fc = scene.jointFreeCount, n = scene.jointFreeRanges;
  // Insertion point: the first free range starting after `first`.
  let i = 0;
  while (i < n && ff[i] < first) i++;
  if (i > 0 && ff[i - 1] + fc[i - 1] > first) return; // overlaps the range before
  if (i < n && ff[i] < end) return; // overlaps the range after
  const joinPrev = i > 0 && ff[i - 1] + fc[i - 1] === first;
  const joinNext = i < n && ff[i] === end;
  if (joinPrev && joinNext) {
    fc[i - 1] += count + fc[i];
    for (let k = i + 1; k < n; k++) { ff[k - 1] = ff[k]; fc[k - 1] = fc[k]; }
    n--;
  } else if (joinPrev) fc[i - 1] += count;
  else if (joinNext) { ff[i] = first; fc[i] += count; }
  else {
    if (n >= ff.length) {
      const nf = new Int32Array(ff.length * 2), nc = new Int32Array(ff.length * 2);
      nf.set(ff); nc.set(fc);
      scene.jointFreeFirst = ff = nf; scene.jointFreeCount = fc = nc;
    }
    for (let k = n; k > i; k--) { ff[k] = ff[k - 1]; fc[k] = fc[k - 1]; }
    ff[i] = first; fc[i] = count;
    n++;
  }
  // A free range that reaches the top is given back to it.
  if (n > 0 && ff[n - 1] + fc[n - 1] === scene.jointHigh) { scene.jointHigh = ff[n - 1]; n--; }
  scene.jointFreeRanges = n;
}

/** Marks joints [first, first + count) for upload this frame. */
export function markJoints(scene: JointState, first: number, count: number): void {
  const end = Math.min(scene.joints.length / JOINT_FLOATS, first + count);
  first = Math.max(0, first);
  if (!(end > first) || !Number.isInteger(first) || !Number.isInteger(end)) return;
  if (scene.jointDirtyEnd <= scene.jointDirtyFirst) { scene.jointDirtyFirst = first; scene.jointDirtyEnd = end; return; }
  if (first < scene.jointDirtyFirst) scene.jointDirtyFirst = first;
  if (end > scene.jointDirtyEnd) scene.jointDirtyEnd = end;
}
