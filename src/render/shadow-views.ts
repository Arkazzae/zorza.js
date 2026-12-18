// Shadow views: which lights cast shadows into which atlas tiles, and per frame what each view needs. The part of
// the shadow maps (shadow-maps.ts) that owns no GPU object, shared by the WebGPU renderer (shadow-maps.ts: atlases,
// static cache, bundles, passes) and the WebGL 2 one (gl/shadows.ts).
//
// Views are assigned at scene build from the lights that ask for shadows (createShadowViews: tiles of one atlas
// layout, poses, sampling matrices and parameters). Per frame prepareShadowViews fits the active lights' views
// (updateLocalPose, updateCascades), culls each one's dynamic casters into its draw list and order range
// (cullCasters), decides which views must be drawn again (updateList; staticList for those whose static casters
// must be, on a backend that caches them) and writes the shadow fields of the frame uniform. What reaches a
// device goes through the backend's hooks (ShadowHooks): the order ranges, the view matrices and the static casters
// of a view.

import { SHADOW_VIEW_PROJECTION } from './lighting-layout.ts';
import * as aabb from '../core/math/aabb.ts';
import { fail } from '../core/assert.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import { createDrawList, type DrawList } from './draw-list.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { MAX_CASCADES, MAX_SHADOW_VIEWS } from './frame-uniforms.ts';
import { LIGHT_DIRECTIONAL, LIGHT_POINT, writeShadowWord, type LightList } from './lights.ts';
import type { MeshArena } from './meshes.ts';
import type { QualityKnobs } from './quality.ts';
import type { CascadeFit } from './shadow-math.ts';

export type ShadowFrame = typeof import('./shadow-frame.ts');

export const SHADOW_SPOT = 0;
export const SHADOW_POINT = 1;
export const SHADOW_CASCADE = 2;

/** Defaults of ShadowDesc (content-types.ts). */
export const SHADOW_DEFAULTS = {
  /** Tile side as a fraction of the page, per light kind. */
  spotResolution: 1, pointResolution: 0.5, cascadeResolution: 1,
  normalBias: 1.5, depthBias: 0.5, near: 0.05, moveThreshold: 0,
  cascades: 4, distance: 60, split: 0.75, blend: 0.15,
} as const;

/**
 * Caster-side constant bias of both depth passes, in units of the depth format's
 * resolution. Casters take no slope-scaled bias: the receivers' offset towards
 * the light scales with their depth slope instead (shadow-sample.wgsl.ts and its
 * GLSL, offsetLookup), in texels of each view, which a caster nearly edge-on to
 * the light cannot grow without bound.
 */
export const SHADOW_CONSTANT_BIAS = 0;

export const VIEW_STRIDE = 256; // minUniformBufferOffsetAlignment
export const POSE = 10;

export interface LightEntry {
  light: number;
  kind: number;
  first: number;
  count: number;
}

/** What a backend does with the views' data (set once the backend's objects exist). */
export interface ShadowHooks {
  /** The static casters of view v (WebGPU: its static chunks into chunkList), returning their draw count; null without static casters apart from the dynamic set. */
  cullStatic: ((v: number, local: boolean, lx: number, ly: number, lz: number, lr: number) => number) | null;
  /** order[v · itemCapacity, + n) changed: view v's caster order range. */
  uploadOrder: (v: number, n: number) => void;
  /** viewData of views [first, end) changed (VIEW_STRIDE bytes apart). */
  uploadViews: (first: number, end: number) => void;
}

function noUpload(): void {}

export interface ShadowViews {
  readonly frame: ShadowFrame | null;
  readonly viewCount: number;
  readonly pageSize: number;
  readonly pages: number;
  readonly entries: readonly LightEntry[];
  // Per view.
  readonly kind: Uint8Array;
  readonly sub: Uint8Array; // cube face or cascade index
  readonly lightOf: Int32Array;
  readonly page: Int32Array;
  readonly x: Int32Array;
  readonly y: Int32Array;
  readonly size: Int32Array;
  readonly near: Float32Array;
  readonly threshold: Float32Array;
  readonly normalBias: Float32Array;
  readonly depthBias: Float32Array;
  readonly pose: Float64Array;
  readonly viewData: Float32Array;     // viewProj per view, VIEW_STRIDE apart (uploaded)
  readonly sampleMatrix: Float32Array; // atlas-space, 16 per view
  readonly planes: Float32Array[];     // frustum planes per view (24 floats)
  readonly viewProjOf: Float32Array[]; // views into viewData, one mat4 per view
  readonly sampleOf: Float32Array[];   // views into sampleMatrix
  /** Per view: clamp rectangle and (page, texel, normal bias, depth bias), copied with sampleMatrix into the frame uniform every frame. */
  readonly rectData: Float32Array;
  readonly paramData: Float32Array;
  readonly staticValid: Uint8Array;
  readonly liveValid: Uint8Array;
  readonly dynCount: Int32Array;
  /** Views of each page: pageViews[pageFirst[p] … pageFirst[p + 1]). */
  readonly pageFirst: Int32Array;
  readonly pageViews: Int32Array;
  readonly pageTiles: Int32Array;
  // Directional cascades (one light).
  cascadeEntry: number;
  cascadeCount: number;
  cascadeDistance: number;
  cascadeLambda: number;
  cascadeBlend: number;
  readonly splits: Float32Array;
  readonly fits: CascadeFit[];
  // Per frame work.
  readonly staticList: Int32Array;
  staticCount: number;
  readonly updateList: Int32Array;
  updateCount: number;
  readonly pageUpdates: Int32Array;
  readonly pageStatic: Int32Array;
  viewDirtyFirst: number;
  viewDirtyEnd: number;
  // Dynamic casters per view.
  itemCapacity: number;
  order: Uint32Array;
  lists: DrawList[];
  epochSeen: number;
  // Scene bindings.
  dyn: DynamicSet | null;
  arena: MeshArena<unknown> | null;
  /** The box of the scene's static casters the cascades are fitted against (StaticWorld.bounds on WebGPU); empty when there are none. */
  bounds: Float32Array;
  hooks: ShadowHooks;
  /** Debug: false re-renders static casters every frame (no cache) to measure the saving. */
  cacheEnabled: boolean;
  /**
   * Some casters move with time by themselves (hooks.ts: a vertex hook that casts shadows): every active view is drawn
   * again each frame, and each view's uniform carries the frame's time and materialStride after viewProj
   * (hookDepthWgsl reads them). The scene that sets it also turns cacheEnabled off, as its static casters change too.
   */
  animated: boolean;
  /** The scene's material stride N (MaterialSet.count), for hooks that read their material's parameters in the depth pass. */
  materialStride: number;
  /** The scene's instance field stride V (instance-fields.ts), for hooks that read fields in the depth pass; 0 without fields. */
  fieldStride: number;
  /** Debug: false ignores removed and hidden casters' spheres (invalidateRemoved), to show the cases that need them. */
  trackRemovals: boolean;
  /** Debug: false fits cascades without texel snapping (to show the shimmer it prevents). */
  snapCascades: boolean;
  /** Debug: offset (x, y, z) added to the camera position the cascades are fitted to, not to the view. */
  readonly fitOffset: Float64Array;
  // Frame stats.
  draws: number;
  passes: number;
  updated: number;
  staticRenders: number;
  idle: number;
  hits: number;
  misses: number;
  idleTotal: number;
  ms: number;
}

function shadowOf(d: LightDesc | null): NonNullable<LightDesc['shadow']> {
  return d?.shadow ?? {};
}

/**
 * Assigns views to the lights that ask for shadows (LightDesc.castShadows), capped by the tier's knobs, and places
 * them in the atlas (pages of side knobs.shadowMapSize). A null frame module (no shadow pipelines or lights) assigns none.
 */
export function createShadowViews(knobs: QualityKnobs, lights: LightList, frame: ShadowFrame | null): ShadowViews {
  const pageSize = knobs.shadowMapSize;
  const entries: LightEntry[] = [];
  const tiles: number[] = [];
  const kinds: number[] = [], subs: number[] = [], owners: number[] = [];
  const nears: number[] = [], thresholds: number[] = [], normalBiases: number[] = [], depthBiases: number[] = [];
  let locals = 0, cascadeEntry = -1, cascadeCount = 0;
  let cascadeDistance: number = SHADOW_DEFAULTS.distance, cascadeLambda: number = SHADOW_DEFAULTS.split, cascadeBlend: number = SHADOW_DEFAULTS.blend;
  if (frame && pageSize > 0) {
    for (let i = 0; i < lights.count; i++) {
      if (lights.wantsShadow[i] === 0) continue;
      const s = shadowOf(lights.descs[i]);
      const kind = lights.kind[i];
      let count = 0, viewKind = SHADOW_SPOT, res = 1;
      if (kind === LIGHT_DIRECTIONAL) {
        if (cascadeEntry >= 0 || knobs.shadowCascades <= 0) continue;
        count = Math.max(1, Math.min(s.cascades ?? SHADOW_DEFAULTS.cascades, knobs.shadowCascades, MAX_CASCADES));
        viewKind = SHADOW_CASCADE;
        res = s.resolution ?? SHADOW_DEFAULTS.cascadeResolution;
      } else {
        if (locals >= knobs.shadowCasters) continue;
        count = kind === LIGHT_POINT ? 6 : 1;
        viewKind = kind === LIGHT_POINT ? SHADOW_POINT : SHADOW_SPOT;
        res = s.resolution ?? (kind === LIGHT_POINT ? SHADOW_DEFAULTS.pointResolution : SHADOW_DEFAULTS.spotResolution);
      }
      if (tiles.length + count > MAX_SHADOW_VIEWS) continue;
      if (!(res > 0 && res <= 1)) fail(`light ${i}: shadow.resolution must be in (0, 1] (a fraction of the tier's shadow map size)`);
      const first = tiles.length;
      for (let k = 0; k < count; k++) {
        tiles.push(pageSize * res);
        kinds.push(viewKind); subs.push(k); owners.push(i);
        nears.push(s.near ?? SHADOW_DEFAULTS.near);
        thresholds.push(s.moveThreshold ?? SHADOW_DEFAULTS.moveThreshold);
        normalBiases.push(s.normalBias ?? SHADOW_DEFAULTS.normalBias);
        depthBiases.push(s.depthBias ?? SHADOW_DEFAULTS.depthBias);
      }
      entries.push({ light: i, kind: viewKind, first, count });
      lights.shadowView[i] = first;
      if (viewKind === SHADOW_CASCADE) {
        cascadeEntry = entries.length - 1; cascadeCount = count;
        cascadeDistance = s.distance ?? SHADOW_DEFAULTS.distance;
        cascadeLambda = s.split ?? SHADOW_DEFAULTS.split;
        cascadeBlend = s.blend ?? SHADOW_DEFAULTS.blend;
        if (!(cascadeDistance > 0)) fail(`light ${i}: shadow.distance must be positive`);
      } else locals++;
      if (!(nears[first] > 0)) fail(`light ${i}: shadow.near must be positive`);
    }
  }
  const V = tiles.length;
  for (const e of entries) writeShadowWord(lights, e.light, true);
  const layout = frame ? frame.allocateAtlas(tiles, Math.max(1, pageSize))
    : { pages: 0, page: new Int32Array(0), x: new Int32Array(0), y: new Int32Array(0), size: new Int32Array(0) };
  const pages = V > 0 ? layout.pages : 0;
  const pageTiles = new Int32Array(Math.max(1, pages));
  for (let v = 0; v < V; v++) pageTiles[layout.page[v]]++;
  const pageFirst = new Int32Array(Math.max(1, pages) + 1), pageViews = new Int32Array(Math.max(1, V));
  for (let p = 0; p < pages; p++) pageFirst[p + 1] = pageFirst[p] + pageTiles[p];
  const fill = pageFirst.slice();
  for (let v = 0; v < V; v++) pageViews[fill[layout.page[v]]++] = v;
  // Per-view subarrays made once: subarray() allocates, and poses change every frame for moving lights.
  const planes: Float32Array[] = [], viewProjOf: Float32Array[] = [], sampleOf: Float32Array[] = [];
  const planeData = new Float32Array(Math.max(1, V) * 24);
  const viewData = new Float32Array(Math.max(1, V) * (VIEW_STRIDE >> 2)), sampleMatrix = new Float32Array(Math.max(1, V) * 16);
  for (let v = 0; v < V; v++) {
    planes.push(planeData.subarray(v * 24, v * 24 + 24));
    const viewProjection = v * (VIEW_STRIDE >> 2) + SHADOW_VIEW_PROJECTION;
    viewProjOf.push(viewData.subarray(viewProjection, viewProjection + 16));
    sampleOf.push(sampleMatrix.subarray(v * 16, v * 16 + 16));
    // Until its first fit a view samples as lit: every point to depth 1 (nearest, reverse-Z) at w 1. A light idle
    // from the start (layer intensity or colour 0) is never fitted, yet the shader still looks its shadow up for the
    // fragments in its range, and a zero matrix would divide 0 by 0 there: NaN, which even a zero radiance keeps.
    sampleMatrix[v * 16 + 14] = 1;
    sampleMatrix[v * 16 + 15] = 1;
  }
  return {
    frame, viewCount: V, pageSize, pages, entries,
    kind: Uint8Array.from(kinds), sub: Uint8Array.from(subs), lightOf: Int32Array.from(owners),
    page: layout.page, x: layout.x, y: layout.y, size: layout.size,
    near: Float32Array.from(nears), threshold: Float32Array.from(thresholds),
    normalBias: Float32Array.from(normalBiases), depthBias: Float32Array.from(depthBiases),
    pose: new Float64Array(Math.max(1, V) * POSE), viewData, sampleMatrix, planes, viewProjOf, sampleOf,
    rectData: new Float32Array(Math.max(1, V) * 4), paramData: new Float32Array(Math.max(1, V) * 4),
    staticValid: new Uint8Array(V), liveValid: new Uint8Array(V), dynCount: new Int32Array(V),
    pageFirst, pageViews, pageTiles,
    cascadeEntry, cascadeCount, cascadeDistance, cascadeLambda, cascadeBlend,
    splits: new Float32Array(MAX_CASCADES), fits: frame ? Array.from({ length: MAX_CASCADES }, frame.createCascadeFit) : [],
    staticList: new Int32Array(Math.max(1, V)), staticCount: 0, updateList: new Int32Array(Math.max(1, V)), updateCount: 0,
    pageUpdates: new Int32Array(Math.max(1, pages)), pageStatic: new Int32Array(Math.max(1, pages)),
    viewDirtyFirst: 0, viewDirtyEnd: 0,
    itemCapacity: 0, order: new Uint32Array(1), lists: [], epochSeen: -1,
    dyn: null, arena: null, bounds: aabb.create(), hooks: { cullStatic: null, uploadOrder: noUpload, uploadViews: noUpload },
    cacheEnabled: true, animated: false, materialStride: 0, fieldStride: 0, trackRemovals: true, snapCascades: true, fitOffset: new Float64Array(3),
    draws: 0, passes: 0, updated: 0, staticRenders: 0, idle: 0, hits: 0, misses: 0, idleTotal: 0, ms: 0,
  };
}

/**
 * Sizes the per-view caster lists and order to the dynamic set's item capacity. True when they grew (load, or the
 * first frame after spawning grew the set): the backend then replaces its order storage, and every view is redrawn.
 */
export function fitCasterLists(sys: ShadowViews): boolean {
  const dyn = sys.dyn!, V = sys.viewCount;
  if (dyn.itemCapacity === sys.itemCapacity) return false;
  sys.itemCapacity = dyn.itemCapacity;
  sys.order = new Uint32Array(V * sys.itemCapacity);
  sys.lists = [];
  for (let v = 0; v < V; v++) sys.lists.push(createDrawList(sys.itemCapacity));
  for (let v = 0; v < V; v++) sys.liveValid[v] = 0;
  return true;
}
