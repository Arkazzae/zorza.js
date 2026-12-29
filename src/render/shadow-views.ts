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

import * as aabb from '../core/math/aabb.ts';
import type { DrawList } from './draw-list.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { MAX_CASCADES } from './material-layout.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import type { LightList } from './lights.ts';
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
  /** The LightDesc.shadow the views were written from; null: they moved to another light. */
  shadow?: LightDesc['shadow'] | null;
}

/** What a backend does with the views' data (set once the backend's objects exist). */
export interface ShadowHooks {
  /**
   * Called for each view whose static casters must be drawn again: WebGPU lists its static chunks into chunkList and
   * returns their draw count; WebGL 2, whose statics are in the dynamic set, records that its cached depth is stale.
   */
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
  /** Per view: the prepares in a row that found its light out of sight (up to 255). */
  readonly away: Uint8Array;
  /** Cameras of the view list being drawn besides one (views-webgpu.ts); 0 for a single camera. */
  others: number;
  readonly dynCount: Int32Array;
  /** Views of each page: pageViews[pageFirst[p] … pageFirst[p + 1]). */
  readonly pageFirst: Int32Array;
  readonly pageViews: Int32Array;
  readonly pageTiles: Int32Array;
  // Directional cascades (one light).
  cascadeEntry: number;
  cascadeCount: number;
  fixedSphere?: Float64Array;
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
  /** DynamicSet.shadowStep when the views were last gone through. */
  stepSeen: number;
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
  /** Material slots whose blend draws also cast patterned shadows, if any are live. */
  thin?: Uint8Array;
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

/** Keep the same view storage shape for both backends, including scenes without shadows. */
export function createShadowViews(knobs: QualityKnobs, lights: LightList, frame: ShadowFrame | null): ShadowViews {
  const layout = frame ? frame.assignViews(knobs, lights) : {
    viewCount: 0, pages: 0, entries: [],
    kind: new Uint8Array(0), sub: new Uint8Array(0), lightOf: new Int32Array(0),
    page: new Int32Array(0), x: new Int32Array(0), y: new Int32Array(0), size: new Int32Array(0),
    near: new Float32Array(0), threshold: new Float32Array(0), normalBias: new Float32Array(0), depthBias: new Float32Array(0),
    viewData: new Float32Array(VIEW_STRIDE >> 2), sampleMatrix: new Float32Array(16), planes: [], viewProjOf: [], sampleOf: [],
    pageFirst: new Int32Array(2), pageViews: new Int32Array(1), pageTiles: new Int32Array(1),
    cascadeEntry: -1, cascadeCount: 0, cascadeDistance: SHADOW_DEFAULTS.distance, cascadeLambda: SHADOW_DEFAULTS.split,
    cascadeBlend: SHADOW_DEFAULTS.blend, fits: [],
  };
  const { viewCount: V, pages } = layout;
  return {
    ...layout, frame, pageSize: knobs.shadowMapSize,
    pose: new Float64Array(Math.max(1, V) * POSE),
    rectData: new Float32Array(Math.max(1, V) * 4), paramData: new Float32Array(Math.max(1, V) * 4),
    staticValid: new Uint8Array(V), liveValid: new Uint8Array(V), away: new Uint8Array(V), others: 0, dynCount: new Int32Array(V),
    splits: new Float32Array(MAX_CASCADES),
    staticList: new Int32Array(Math.max(1, V)), staticCount: 0, updateList: new Int32Array(Math.max(1, V)), updateCount: 0,
    pageUpdates: new Int32Array(Math.max(1, pages)), pageStatic: new Int32Array(Math.max(1, pages)),
    viewDirtyFirst: 0, viewDirtyEnd: 0,
    itemCapacity: 0, order: new Uint32Array(1), lists: [], epochSeen: -1, stepSeen: 0,
    dyn: null, arena: null, bounds: aabb.create(), hooks: { cullStatic: null, uploadOrder: noUpload, uploadViews: noUpload },
    cacheEnabled: true, animated: false, materialStride: 0, fieldStride: 0, trackRemovals: true, snapCascades: true, fitOffset: new Float64Array(3),
    draws: 0, passes: 0, updated: 0, staticRenders: 0, idle: 0, hits: 0, misses: 0, idleTotal: 0, ms: 0,
  };
}
