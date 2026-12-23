// What the two outline passes share (outline-pass.ts, gl/outline-pass.ts), with no GPU object: the selection model the
// scene side implements (scene/outline.ts), the draws a view's mask takes from it, and the key a draw's mask pipeline
// is picked by. The mask draws the dynamic set's own records with the shadow depth shaders, so skinned, morphed,
// stretched, mirrored, hooked and alpha-masked surfaces have the coverage they have in the main pass.
//
// A selected static placement is drawn from a second dynamic set that holds only the selected statics (the WebGPU
// static world merges and chunks them, so none can be drawn alone there).

import type { DrawList } from './draw-list.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from './draw-list.ts';
import { viewVisibleOf, type DynamicSet } from './dynamic-draws.ts';
import { variantHook, variantWord, type FeatureTable } from './forward-variants.ts';
import { ALPHA_MASK, FEATURE_IMPOSTOR, FEATURE_MIRROR, FEATURE_MORPH, FEATURE_STRETCH } from './materials.ts';
import type { GeometryTable, MeshArena } from './meshes.ts';
import { MAX_OUTLINE_SETS, MAX_OUTLINE_WIDTH, SOURCE_LIVE, SOURCE_STATIC, STYLE_FLOATS, STYLE_WIDTH } from './outline-limits.ts';

export { MAX_OUTLINE_SETS, MAX_OUTLINE_WIDTH, SOURCE_LIVE, SOURCE_STATIC, STYLE_FLOATS, STYLE_WIDTH };

/** What scene/outline.ts holds of a backend's pass. */
export interface OutlinePass {
  /** Compiles the mask pipelines of the meshes and materials the scene holds now. */
  prepare(): Promise<void>;
  /**
   * The selection gained or lost entries. Puts the pass on the scene while something is selected, so a frame calls it;
   * with nothing selected, takes it off and releases every view's targets.
   */
  sync(): void;
  destroy(): void;
}


/** Where a selection's slots go: the draws collector. */
export interface SlotSink {
  /**
   * The instance in `slot` of source `source` belongs to set `set` (0-based). `node` and `instance` (both −1 for the
   * whole mesh) keep only the triangles of that imported instanced copy (MeshDesc.instanceSources).
   */
  slot(source: number, slot: number, node: number, instance: number): void;
}

/** The selection, as the passes read it. */
export interface OutlineModel {
  readonly style: Float32Array;
  /** Some set holds something: the frame draws a mask and an outline. */
  readonly active: boolean;
  /** A set with something in it treats hidden parts differently: the pass needs the scene depth. */
  readonly needsDepth: boolean;
  /** Sets that exist, by index; a removed one leaves a hole that draws nothing. */
  readonly setCount: number;
  /** Changes when the selected statics do. */
  readonly staticsVersion: number;
  /** Indices of the selected static placements, ascending. */
  selectedStatics(): readonly number[];
  /** Every selected instance of set `set`, dropping entries whose object was removed. Allocation-free. */
  forEach(set: number, sink: SlotSink, staticSlots: ReadonlyMap<number, number>): void;
}

/**
 * What the pass reads of a mesh to cut one imported instanced copy out of it: the picking copy's submesh ranges and
 * MeshDesc.instanceSources (scene/mesh-picking.ts). Only meshes with MeshDesc.pick have one, and only a pick names a copy.
 */
export interface OutlineMesh {
  /** Each submesh's firstIndex, and the triangle it starts at (with the total at the end). */
  readonly submeshFirst: ArrayLike<number>;
  readonly submeshStart: ArrayLike<number>;
  /** Four words a range: first index, end, node, instance. */
  readonly sources: ArrayLike<number>;
}

/** The key of a mask pipeline: what changes its program or fixed state. */
export const KEY_SKINNED = 1, KEY_MASK = 2, KEY_DOUBLE = 4, KEY_MORPH = 8, KEY_STRETCH = 16, KEY_MIRROR = 32;
export const KEY_HOOK = 64;

export function maskKey(skinned: boolean, alpha: number, doubleSided: boolean, word: number, hook: number): number {
  return (skinned ? KEY_SKINNED : 0) | (alpha === ALPHA_MASK ? KEY_MASK : 0) | (doubleSided ? KEY_DOUBLE : 0)
    | ((word & FEATURE_MORPH) !== 0 ? KEY_MORPH : 0) | ((word & FEATURE_STRETCH) !== 0 ? KEY_STRETCH : 0)
    | ((word & FEATURE_MIRROR) !== 0 ? KEY_MIRROR : 0) | hook * KEY_HOOK;
}

/** The mask key of forward variant `variant` (forward-variants.ts variantOf). */
export function variantMaskKey(features: FeatureTable, variant: number): number {
  const base = variant % 12;
  return maskKey(base >= 6, ((base % 6) / 2) | 0, (base & 1) === 1, variantWord(features, variant), variantHook(features, variant));
}

/** Every mask key the scene's geometry rows and materials can make together: the pipelines prepared before a frame. */
export function sceneMaskKeys(
  geometry: GeometryTable,
  materials: { readonly alphaOf: ArrayLike<number>; readonly doubleSidedOf: ArrayLike<number | boolean>; readonly hookOf?: ArrayLike<number> },
): number[] {
  const words = new Map<number, number>(), keys = new Set<number>();
  for (let g = 0; g < geometry.count; g++) {
    const word = geometry.features[g] & (FEATURE_MORPH | FEATURE_STRETCH | FEATURE_MIRROR);
    words.set(word * 2 + geometry.layout[g], word);
  }
  for (const [at, word] of words) {
    const skinned = (at & 1) === 1;
    for (let m = 0; m < materials.alphaOf.length; m++) {
      const hook = materials.hookOf?.[m] ?? 0;
      // A hooked material draws no morphed mesh (the forward pass refuses it).
      if (hook !== 0 && (word & FEATURE_MORPH) !== 0) continue;
      keys.add(maskKey(skinned, materials.alphaOf[m], Boolean(materials.doubleSidedOf[m]), word, hook));
    }
  }
  return [...keys];
}

/**
 * The draws of a view's mask, grouped by source and set: draws [start(source, set), end(source, set)) of `list`, each
 * one instance whose record index is in `order` at its first instance. Storage grows with the selection and is kept.
 */
export class OutlineDraws implements SlotSink {
  list: DrawList & { count: number; readonly ranges: Uint32Array };
  /** Per source: record indices, in draw order. */
  readonly order: Uint32Array[] = [new Uint32Array(16), new Uint32Array(16)];
  readonly orderCount = new Int32Array(2);
  private readonly bounds = new Int32Array(2 * MAX_OUTLINE_SETS * 2);
  private set: DynamicSet | null = null;
  private source = SOURCE_LIVE;
  private visible: Uint8Array = new Uint8Array(0);
  private arena!: MeshArena<unknown>;
  private meshes: readonly (OutlineMesh | null)[] = [];
  private features!: FeatureTable;

  constructor() {
    this.list = createList(16);
  }

  start(source: number, set: number): number {
    return this.bounds[(source * MAX_OUTLINE_SETS + set) * 2];
  }

  end(source: number, set: number): number {
    return this.bounds[(source * MAX_OUTLINE_SETS + set) * 2 + 1];
  }

  /**
   * Collects the draws of one view. `sets` are the live set and the statics' (null without selected statics), `mask` the
   * view's (ALL_VISIBILITY without one). Allocation-free while the selection does not outgrow the storage.
   */
  collect(
    model: OutlineModel, live: DynamicSet, statics: DynamicSet | null, staticSlots: ReadonlyMap<number, number>,
    arena: MeshArena<unknown>, features: FeatureTable, meshes: readonly (OutlineMesh | null)[], mask: number,
  ): number {
    this.list.count = 0;
    this.arena = arena; this.features = features; this.meshes = meshes;
    for (let source = 0; source < 2; source++) {
      const dyn = source === SOURCE_LIVE ? live : statics;
      this.orderCount[source] = 0;
      this.set = dyn;
      this.source = source;
      if (dyn !== null) {
        this.visible = viewVisibleOf(dyn, mask);
        if (source === SOURCE_LIVE && dyn.cutoff !== null) this.visible = dyn.cutoff.instances(dyn, this.visible);
      }
      for (let s = 0; s < MAX_OUTLINE_SETS; s++) {
        const at = (source * MAX_OUTLINE_SETS + s) * 2;
        this.bounds[at] = this.list.count;
        if (s < model.setCount) model.forEach(s, this, staticSlots);
        this.bounds[at + 1] = this.list.count;
      }
    }
    this.set = null;
    return this.list.count;
  }

  slot(source: number, slot: number, node: number, instance: number): void {
    const dyn = this.set;
    // The model names both sources' slots while one is collected; the other's are dropped here.
    if (dyn === null || source !== this.source || this.visible[slot] === 0) return;
    const geometry = this.arena.geometry;
    let item = dyn.firstItem[slot];
    for (let k = 0; k < dyn.itemCount[slot]; k++, item = dyn.itemNext[item]) {
      const variant = dyn.itemVariant[item];
      // An impostor's card is not its silhouette: it is left out.
      if ((variantWord(this.features, variant) & FEATURE_IMPOSTOR) !== 0) continue;
      const g = dyn.itemGeometry[item];
      const mesh = node < 0 ? null : this.meshes[dyn.mesh[slot]];
      // A copy packed with sharedGeometry is an instance of its own, in a mesh with no ranges: the whole of it.
      if (node < 0 || mesh?.sources.length === 0) {
        this.push(source, variant, dyn.itemBindGroup[item], g, item, geometry.firstIndex[g], geometry.indexCount[g]);
        continue;
      }
      // Only the copy's triangles: its index ranges within this submesh.
      if (!mesh || k + 1 >= mesh.submeshStart.length) continue;
      const first = mesh.submeshFirst[k], end = first + (mesh.submeshStart[k + 1] - mesh.submeshStart[k]) * 3, ranges = mesh.sources;
      for (let r = 0; r < ranges.length; r += 4) {
        if (ranges[r + 2] !== node || ranges[r + 3] !== instance) continue;
        const lo = Math.max(ranges[r], first), hi = Math.min(ranges[r + 1], end);
        if (hi > lo) this.push(source, variant, dyn.itemBindGroup[item], g, item, geometry.firstIndex[g] + lo - first, hi - lo);
      }
    }
  }

  private push(source: number, variant: number, bindGroup: number, geometry: number, item: number, first: number, count: number): void {
    if (this.list.count === this.list.capacity) this.grow();
    let order = this.order[source];
    const n = this.orderCount[source];
    if (n === order.length) {
      const bigger = new Uint32Array(n * 2);
      bigger.set(order);
      this.order[source] = order = bigger;
    }
    order[n] = item;
    this.orderCount[source] = n + 1;
    const list = this.list, i = list.count++, o = i * DRAW_FIELDS, d = list.data;
    d[o + D_PIPELINE] = variant;
    d[o + D_BIND_GROUP] = bindGroup;
    d[o + D_GEOMETRY] = geometry;
    d[o + D_FIRST_INSTANCE] = n;
    d[o + D_INSTANCE_COUNT] = 1;
    list.ranges[i * 2] = first;
    list.ranges[i * 2 + 1] = count;
  }

  private grow(): void {
    const old = this.list, list = createList(old.capacity * 2);
    list.data.set(old.data);
    list.ranges.set(old.ranges);
    list.count = old.count;
    this.list = list;
  }
}

function createList(capacity: number): DrawList & { readonly ranges: Uint32Array } {
  return { data: new Uint32Array(capacity * DRAW_FIELDS), ranges: new Uint32Array(capacity * 2), count: 0, capacity };
}
