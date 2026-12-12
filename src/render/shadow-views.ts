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

import { SHADOW_VIEW_HOOK, SHADOW_VIEW_PROJECTION } from './lighting-layout.ts';
import * as aabb from '../core/math/aabb.ts';
import * as mat34 from '../core/math/mat34.ts';
import * as mat4 from '../core/math/mat4.ts';
import { fail } from '../core/assert.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import { createDrawList, pushDraw, type DrawList } from './draw-list.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import {
  F_CASCADE_INFO, F_CASCADE_SPLITS, F_SHADOW_ATLAS, F_SHADOW_MATRICES, F_SHADOW_PARAMS, F_SHADOW_RECTS, F_TIME, MAX_CASCADES, MAX_SHADOW_VIEWS,
} from './frame-uniforms.ts';
import { LIGHT_DIRECTIONAL, LIGHT_FLOATS, LIGHT_POINT, L_COLOR, L_DIR, L_INFO, L_POS, writeShadowWord, type LightList } from './lights.ts';
import { LAYOUT_SKINNED, type MeshArena } from './meshes.ts';
import type { QualityKnobs } from './quality.ts';
import {
  allocateAtlas, atlasTransform, cascadeSplits, createCascadeFit, fitCascade, orthoBoxDepths, pointFaceMatrix, spotShadowMatrix, type CascadeFit,
} from './shadow-math.ts';
import { SIGN_F, SIGN_HI, SIGN_I } from './sign-bits.ts';
import { TRANSFORM_FLOATS } from './instance-layout.ts';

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
const POSE = 10;
/** Casters behind the scene's static bounds (towards the light) still inside the cascade depth range. */
const CASCADE_BACK_MARGIN = 20;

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
 * them in the atlas (pages of side knobs.shadowMapSize). `enabled` false (no shadow pipelines) assigns none.
 */
export function createShadowViews(knobs: QualityKnobs, lights: LightList, enabled: boolean): ShadowViews {
  const pageSize = knobs.shadowMapSize;
  const entries: LightEntry[] = [];
  const tiles: number[] = [];
  const kinds: number[] = [], subs: number[] = [], owners: number[] = [];
  const nears: number[] = [], thresholds: number[] = [], normalBiases: number[] = [], depthBiases: number[] = [];
  let locals = 0, cascadeEntry = -1, cascadeCount = 0;
  let cascadeDistance: number = SHADOW_DEFAULTS.distance, cascadeLambda: number = SHADOW_DEFAULTS.split, cascadeBlend: number = SHADOW_DEFAULTS.blend;
  if (enabled && pageSize > 0) {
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
  const layout = allocateAtlas(tiles, Math.max(1, pageSize));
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
    viewCount: V, pageSize, pages, entries,
    kind: Uint8Array.from(kinds), sub: Uint8Array.from(subs), lightOf: Int32Array.from(owners),
    page: layout.page, x: layout.x, y: layout.y, size: layout.size,
    near: Float32Array.from(nears), threshold: Float32Array.from(thresholds),
    normalBias: Float32Array.from(normalBiases), depthBias: Float32Array.from(depthBiases),
    pose: new Float64Array(Math.max(1, V) * POSE), viewData, sampleMatrix, planes, viewProjOf, sampleOf,
    rectData: new Float32Array(Math.max(1, V) * 4), paramData: new Float32Array(Math.max(1, V) * 4),
    staticValid: new Uint8Array(V), liveValid: new Uint8Array(V), dynCount: new Int32Array(V),
    pageFirst, pageViews, pageTiles,
    cascadeEntry, cascadeCount, cascadeDistance, cascadeLambda, cascadeBlend,
    splits: new Float32Array(MAX_CASCADES), fits: Array.from({ length: MAX_CASCADES }, createCascadeFit),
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

/**
 * The box of the dynamic set's slots [0, count) under their transforms, each mesh box as static-world.ts places a
 * static's in its chunk box: the scene bounds of a WebGL 2 scene, whose statics are the set's first slots. It equals
 * StaticWorld.bounds for the same statics when none is merged (a merged mesh's box is that of its moved vertices).
 */
export function slotBounds(out: Float32Array, dyn: DynamicSet, arena: MeshArena<unknown>, count: number): Float32Array {
  aabb.empty(out);
  const tr = dyn.transforms, ratios = dyn.st !== null ? dyn.st.ratios : null, a = arena.aabbs;
  const local = aabb.create(), world = aabb.create(), m34 = mat34.create();
  for (let h = 0; h < count; h++) {
    const to = h * TRANSFORM_FLOATS, ro = h * 4;
    const u = tr[to + 3];
    if (ratios === null || (ratios[ro] === 1 && ratios[ro + 1] === 1 && ratios[ro + 2] === 1)) {
      mat34.writeTRS(m34, 0, tr[to], tr[to + 1], tr[to + 2], tr[to + 4], tr[to + 5], tr[to + 6], tr[to + 7], u);
    } else {
      mat34.writeTRS3(m34, 0, tr[to], tr[to + 1], tr[to + 2], tr[to + 4], tr[to + 5], tr[to + 6], tr[to + 7], u * ratios[ro], u * ratios[ro + 1], u * ratios[ro + 2]);
    }
    const mo = dyn.mesh[h] * 6;
    aabb.set(local, a[mo], a[mo + 1], a[mo + 2], a[mo + 3], a[mo + 4], a[mo + 5]);
    aabb.transformMat34(world, local, m34);
    aabb.union(out, out, world);
  }
  return out;
}


function markViewData(sys: ShadowViews, v: number): void {
  if (sys.viewDirtyEnd <= sys.viewDirtyFirst) { sys.viewDirtyFirst = v; sys.viewDirtyEnd = v + 1; return; }
  if (v < sys.viewDirtyFirst) sys.viewDirtyFirst = v;
  if (v + 1 > sys.viewDirtyEnd) sys.viewDirtyEnd = v + 1;
}

/** Derives the sampling matrix, clamp rectangle, parameters and planes of view v from viewData (its viewProj). */
function finishView(sys: ShadowViews, v: number, texel: number): void {
  const vp = sys.viewProjOf[v], m = sys.sampleOf[v];
  const P = sys.pageSize, x = sys.x[v], y = sys.y[v], s = sys.size[v];
  atlasTransform(m, vp, x, y, s, P);
  mat4.frustumPlanes(sys.planes[v], vp);
  const r = sys.rectData, q = sys.paramData, o = v * 4;
  r[o] = (x + 0.5) / P; r[o + 1] = (y + 0.5) / P; r[o + 2] = (x + s - 0.5) / P; r[o + 3] = (y + s - 0.5) / P;
  q[o] = sys.page[v]; q[o + 1] = texel; q[o + 2] = sys.normalBias[v]; q[o + 3] = sys.depthBias[v];
  sys.staticValid[v] = 0;
  markViewData(sys, v);
}

function differs(a: number, b: number, threshold: number): boolean {
  return threshold > 0 ? Math.abs(a - b) > threshold : a !== b;
}

/** Spot or point light pose: re-derives the views (and invalidates their static depth) when it moved beyond the threshold. */
function updateLocalPose(sys: ShadowViews, e: LightEntry, lf: Float32Array): void {
  const o = e.light * LIGHT_FLOATS;
  const px = lf[o + L_POS], py = lf[o + L_POS + 1], pz = lf[o + L_POS + 2], range = lf[o + L_POS + 3];
  const dx = lf[o + L_DIR], dy = lf[o + L_DIR + 1], dz = lf[o + L_DIR + 2];
  const cosOuter = e.kind === SHADOW_SPOT ? -lf[o + L_COLOR + 3] / lf[o + L_DIR + 3] : 0;
  const v0 = e.first, p = sys.pose, b = v0 * POSE, thr = sys.threshold[v0];
  // An unchanged light needs no threshold tests or boxed scalar arguments.
  if (p[b + 9] !== 0 && px === p[b] && py === p[b + 1] && pz === p[b + 2]
    && dx === p[b + 3] && dy === p[b + 4] && dz === p[b + 5] && cosOuter === p[b + 6] && range === p[b + 7]) return;
  // Direction changes move the far end of the cone by |Δdir| · range.
  const moved = sys.staticValid[v0] === 0 && p[b + 9] === 0
    || differs(px, p[b], thr) || differs(py, p[b + 1], thr) || differs(pz, p[b + 2], thr)
    || differs(dx * range, p[b + 3] * range, thr) || differs(dy * range, p[b + 4] * range, thr) || differs(dz * range, p[b + 5] * range, thr)
    || cosOuter !== p[b + 6] || range !== p[b + 7];
  if (!moved) return;
  p[b] = px; p[b + 1] = py; p[b + 2] = pz; p[b + 3] = dx; p[b + 4] = dy; p[b + 5] = dz; p[b + 6] = cosOuter; p[b + 7] = range; p[b + 9] = 1;
  for (let k = 0; k < e.count; k++) {
    const v = e.first + k;
    const vp = sys.viewProjOf[v];
    const texel = e.kind === SHADOW_SPOT
      ? spotShadowMatrix(vp, px, py, pz, dx, dy, dz, Math.acos(Math.max(-1, Math.min(1, cosOuter))), sys.near[v], sys.size[v])
      : pointFaceMatrix(vp, px, py, pz, k, sys.near[v], sys.size[v]);
    finishView(sys, v, texel);
  }
}

/**
 * Cascades of the directional light: splits, fits, and re-fits only where a snapped key changed. Under perspective
 * they cover [near, cascadeDistance] and the last one fades out at its end. Under the orthographic projection every
 * slice has the same cross-section and the distance from the camera position says nothing about what is in view, so
 * they cover the camera's own [near, far], narrowed to the depths where the static bounds can be in view
 * (orthoBoxDepths). There the last split moves out until its fade starts where that range ends, cascadeInfo.z
 * holds where the first cascade starts (0 under perspective), and each fit reaches back over
 * what the shader reads from it: the previous cascade's fade, and for the first, receivers up to half the view
 * height nearer than the range (things above the static bounds).
 */
const boxDepths = new Float64Array(2);
const cascadeInput = new Float64Array(15);
function updateCascades(sys: ShadowViews, e: LightEntry, lf: Float32Array, camera: Camera, f: Float32Array): void {
  const o = e.light * LIGHT_FLOATS;
  const lx = lf[o + L_DIR], ly = lf[o + L_DIR + 1], lz = lf[o + L_DIR + 2];
  const n = e.count;
  const w = sys.bounds;
  const view = camera.view;
  const fx = -view[2], fy = -view[6], fz = -view[10];
  const cp = camera.position;
  const ortho = camera.proj[15] !== 0;
  const halfHeight = ortho ? camera.height * 0.5 : 0;
  const args = cascadeInput;
  let start = camera.near, end = sys.cascadeDistance;
  if (ortho) {
    end = camera.far;
    if (w[0] <= w[3]) {
      let x = cp[0], y = cp[1], z = cp[2];
      if (camera.safeArea !== undefined) {
        const p = camera.proj, sx = -p[12] / p[0], sy = -p[13] / p[5];
        x += view[0] * sx + view[1] * sy;
        y += view[4] * sx + view[5] * sy;
        z += view[8] * sx + view[9] * sy;
      }
      args[0] = x; args[1] = y; args[2] = z;
      args[3] = fx; args[4] = fy; args[5] = fz;
      args[6] = view[0]; args[7] = view[4]; args[8] = view[8];
      args[9] = view[1]; args[10] = view[5]; args[11] = view[9];
      args[12] = halfHeight * camera.aspect; args[13] = halfHeight;
      orthoBoxDepths(boxDepths, w, args);
      const a = Math.max(start, boxDepths[0]), b = Math.min(end, boxDepths[1]);
      if (b > a) { start = a; end = b; }
    }
  }
  const splits = sys.splits;
  cascadeSplits(splits, start, end, n, sys.cascadeLambda);
  // The shader (shadow-sample.wgsl.ts cascadeShadow) cross-fades the last `blend` of each cascade's depth into the
  // next one, the last one out to lit.
  const fade = Math.min(Math.max(sys.cascadeBlend, 0), 1);
  if (ortho) {
    // At least past the shader's smallest band (1e-4) and the f32 rounding of depths near the end.
    const prev = n > 1 ? splits[n - 2] : start;
    splits[n - 1] = Math.max(prev + (end - prev) / (1 - Math.min(fade, 0.9)), end * (1 + 1e-6) + 1e-4);
  }
  for (let c = 0; c < n; c++) f[F_CASCADE_SPLITS + c] = splits[c];
  f[F_CASCADE_INFO] = n; f[F_CASCADE_INFO + 1] = sys.cascadeBlend; f[F_CASCADE_INFO + 2] = ortho ? start : 0;
  // Nearest point of the static bounds along the light (casters between the light and the slice).
  let sceneNear = Infinity;
  if (w[0] <= w[3]) {
    sceneNear = (lx >= 0 ? w[0] : w[3]) * lx + (ly >= 0 ? w[1] : w[4]) * ly + (lz >= 0 ? w[2] : w[5]) * lz - CASCADE_BACK_MARGIN;
  }
  const fo = sys.fitOffset;
  args[0] = cp[0] + fo[0]; args[1] = cp[1] + fo[1]; args[2] = cp[2] + fo[2];
  args[3] = fx; args[4] = fy; args[5] = fz;
  args[6] = ortho ? 0 : Math.tan(camera.fovY * 0.5); args[7] = camera.aspect;
  args[10] = lx; args[11] = ly; args[12] = lz; args[13] = sceneNear; args[14] = halfHeight;
  const shifted = camera.safeArea === undefined ? undefined : camera;
  let d0 = start, from = ortho ? Math.max(camera.near, start - halfHeight) : start;
  for (let c = 0; c < n; c++) {
    const v = e.first + c, fit = sys.fits[c];
    const d1 = splits[c];
    args[8] = from; args[9] = d1;
    fitCascade(fit, args, sys.size[v], sys.snapCascades, shifted);
    from = ortho ? d1 - (d1 - d0) * fade : d1;
    d0 = d1;
    const p = sys.pose, b = v * POSE, k = fit.key;
    if (p[b + 9] === 1 && k[0] === p[b] && k[1] === p[b + 1] && k[2] === p[b + 2] && k[3] === p[b + 3] && k[4] === p[b + 4]
      && lx === p[b + 5] && ly === p[b + 6] && lz === p[b + 7]) continue;
    p[b] = k[0]; p[b + 1] = k[1]; p[b + 2] = k[2]; p[b + 3] = k[3]; p[b + 4] = k[4]; p[b + 5] = lx; p[b + 6] = ly; p[b + 7] = lz; p[b + 9] = 1;
    sys.viewProjOf[v].set(fit.viewProj);
    finishView(sys, v, fit.texel);
  }
}

// The sign scratch (sign-bits.ts) as constants of this module, as in dynamic-draws.ts: with the
// imported bindings in the loop the caster cull measured 3–8 % slower (Node on x64).
const signF = SIGN_F, signI = SIGN_I, HI = SIGN_HI;

/**
 * Culls the dynamic casters of view v into its draw list and order range; returns the count and
 * sets `castersDirty`: whether a caster it kept moved or was animated this frame.
 */
let castersDirty = false;
function cullCasters(sys: ShadowViews, v: number, local: boolean, lx: number, ly: number, lz: number, lr: number, jointsDirty: boolean): number {
  const dyn = sys.dyn!, arena = sys.arena!;
  const planes = sys.planes[v];
  const p0 = planes[0], p1 = planes[1], p2 = planes[2], p3 = planes[3], p4 = planes[4], p5 = planes[5], p6 = planes[6], p7 = planes[7];
  const p8 = planes[8], p9 = planes[9], p10 = planes[10], p11 = planes[11], p12 = planes[12], p13 = planes[13], p14 = planes[14], p15 = planes[15];
  const p16 = planes[16], p17 = planes[17], p18 = planes[18], p19 = planes[19];
  const tr = dyn.transforms, cullR = arena.cullRadius, mesh = dyn.mesh, vis = dyn.visible, cast = dyn.castShadow, inst = dyn.itemInstance;
  // Only the casters' segments: class 3 (the engine's glass, solids that cast no shadow) sorts after them (sort.ts).
  const sorted = dyn.sortedSolid, segEnd = dyn.segEnd, segCount = dyn.casterSegs;
  const list = sys.lists[v], order = sys.order, base = v * sys.itemCapacity;
  list.count = 0;
  // The form of the opaque cull (prepareDynamic, step 3), for the same reason: casters scattered
  // over a view pass and fail in no order a branch predictor can learn. One loop per state
  // segment tests every plane, writes the item and advances by 0 or 1; hidden instances, the
  // null slot of removed ones and instances that do not cast advance by 0 through their flags
  // (visible and castShadow hold 0 or 1). A segment that kept anything is one instanced draw.
  // A plane is failed when its distance is below −rad, which is the sign of distance + rad.
  // The loop is written twice, with and without the range of a local light, instead of once with
  // a branch on `local` around the range: where only a sun casts shadows that branch never runs
  // its body, and the loop holding it then measured 15.6–16.1 ns per item against 8.1 for the
  // loop without it (Node on x64, 50 000 scattered instances, three cascades). With local lights
  // in the scene the single loop was 10–17 % slower than these two.
  let n = base, k = 0;
  for (let s = 0; s < segCount; s++) {
    const end = segEnd[s], first = n;
    if (local) {
      for (; k < end; k++) {
        const it = sorted[k];
        const h = inst[it];
        const o = h * TRANSFORM_FLOATS;
        const x = tr[o], y = tr[o + 1], z = tr[o + 2], rad = cullR[mesh[h]] * tr[o + 3];
        signF[0] = p0 * x + p1 * y + p2 * z + p3 + rad;
        signF[1] = p4 * x + p5 * y + p6 * z + p7 + rad;
        signF[2] = p8 * x + p9 * y + p10 * z + p11 + rad;
        signF[3] = p12 * x + p13 * y + p14 * z + p15 + rad;
        signF[4] = p16 * x + p17 * y + p18 * z + p19 + rad;
        // Beyond the light's range when the squared distance exceeds (range + rad)²: one more sign.
        const dx = x - lx, dy = y - ly, dz = z - lz, rr = lr + rad;
        signF[5] = rr * rr - (dx * dx + dy * dy + dz * dz);
        order[n] = it;
        n += vis[h] & cast[h] & ((signI[HI] | signI[2 + HI] | signI[4 + HI] | signI[6 + HI] | signI[8 + HI] | signI[10 + HI]) >>> 31 ^ 1);
      }
    } else {
      for (; k < end; k++) {
        const it = sorted[k];
        const h = inst[it];
        const o = h * TRANSFORM_FLOATS;
        const x = tr[o], y = tr[o + 1], z = tr[o + 2], rad = cullR[mesh[h]] * tr[o + 3];
        signF[0] = p0 * x + p1 * y + p2 * z + p3 + rad;
        signF[1] = p4 * x + p5 * y + p6 * z + p7 + rad;
        signF[2] = p8 * x + p9 * y + p10 * z + p11 + rad;
        signF[3] = p12 * x + p13 * y + p14 * z + p15 + rad;
        signF[4] = p16 * x + p17 * y + p18 * z + p19 + rad;
        order[n] = it;
        n += vis[h] & cast[h] & ((signI[HI] | signI[2 + HI] | signI[4 + HI] | signI[6 + HI] | signI[8 + HI]) >>> 31 ^ 1);
      }
    }
    if (n > first) {
      const it = order[first];
      pushDraw(list, dyn.itemVariant[it], dyn.itemBindGroup[it], dyn.itemGeometry[it], first, n - first);
    }
  }
  // Whether a kept caster changed is asked of the kept ones only, so it is a second pass over
  // what was written; it stops at the first one that did.
  const moved = dyn.moved, mf = dyn.movedRangeFirst, me = dyn.movedRangeEnd, layoutOf = arena.meshLayout;
  let dirty = false;
  for (let i = base; i < n; i++) {
    const h = inst[order[i]];
    if (moved[h] !== 0 || (h >= mf && h < me) || (jointsDirty && layoutOf[mesh[h]] === LAYOUT_SKINNED)) { dirty = true; break; }
  }
  castersDirty = dirty;
  return n - base;
}

/**
 * Removed and hidden casters (ARCHITECTURE §15): a view whose volume held one
 * must refresh its page, even when another caster took its place in the list
 * (the count alone would not change: one caster despawned or hidden while
 * another, hidden before, is shown in the same frame). Overflow (many
 * removals, or a removed caster that also moved this frame) refreshes every view.
 */
function invalidateRemoved(sys: ShadowViews, dyn: DynamicSet): void {
  const s = dyn.removedSpheres, n = dyn.removedCount;
  for (let v = 0; v < sys.viewCount; v++) {
    if (sys.liveValid[v] === 0) continue;
    if (dyn.removedOverflow) { sys.liveValid[v] = 0; continue; }
    const pl = sys.planes[v];
    for (let i = 0; i < n; i++) {
      const x = s[i * 4], y = s[i * 4 + 1], z = s[i * 4 + 2], r = -s[i * 4 + 3];
      if (pl[0] * x + pl[1] * y + pl[2] * z + pl[3] < r || pl[4] * x + pl[5] * y + pl[6] * z + pl[7] < r
        || pl[8] * x + pl[9] * y + pl[10] * z + pl[11] < r || pl[12] * x + pl[13] * y + pl[14] * z + pl[15] < r
        || pl[16] * x + pl[17] * y + pl[18] * z + pl[19] < r) continue;
      sys.liveValid[v] = 0;
      break;
    }
  }
  dyn.removedCount = 0;
  dyn.removedOverflow = false;
}

/**
 * Per frame, before encoding and after the backend sized the caster lists (fitCasterLists): fits views, decides
 * what each view needs, culls casters and hands view matrices and caster orders to the hooks. Writes the shadow
 * fields of the frame uniform `f`. `layers` are the scene's light-layer intensities; `jointsDirty` is whether
 * joints were written this frame. Allocation-free.
 */
export function prepareShadowViews(sys: ShadowViews, lights: LightList, camera: Camera, layers: Float32Array, jointsDirty: boolean, f: Float32Array): void {
  const t0 = performance.now();
  sys.staticCount = 0; sys.updateCount = 0; sys.draws = 0; sys.passes = 0; sys.updated = 0; sys.staticRenders = 0; sys.idle = 0;
  if (sys.viewCount === 0) { sys.ms = 0; return; }
  const dyn = sys.dyn!;
  if (dyn.removedCount > 0 || dyn.removedOverflow) {
    if (sys.trackRemovals) invalidateRemoved(sys, dyn);
    else { dyn.removedCount = 0; dyn.removedOverflow = false; }
  }
  f[F_SHADOW_ATLAS] = sys.pageSize; f[F_SHADOW_ATLAS + 1] = 1 / sys.pageSize;
  const dynChanged = dyn.movedCount > 0 || dyn.movedRangeEnd > dyn.movedRangeFirst || dyn.epoch !== sys.epochSeen || jointsDirty || sys.animated;
  if (sys.animated) {
    // The frame's time and the material stride after each view's viewProj (VIEW_STRIDE leaves room), uploaded with every view.
    const t = f[F_TIME], stride = sys.materialStride, fields = sys.fieldStride;
    for (let v = 0; v < sys.viewCount; v++) {
      const o = v * (VIEW_STRIDE >> 2) + SHADOW_VIEW_HOOK;
      sys.viewData[o] = t;
      sys.viewData[o + 1] = stride;
      sys.viewData[o + 2] = fields;
    }
    sys.viewDirtyFirst = 0; sys.viewDirtyEnd = sys.viewCount;
  }
  sys.epochSeen = dyn.epoch;
  sys.pageUpdates.fill(0); sys.pageStatic.fill(0);
  const lf = lights.f32, lu = lights.u32, cam = camera.planes;
  for (let ei = 0; ei < sys.entries.length; ei++) {
    const e = sys.entries[ei];
    const o = e.light * LIGHT_FLOATS;
    const px = lf[o + L_POS], py = lf[o + L_POS + 1], pz = lf[o + L_POS + 2], range = lf[o + L_POS + 3];
    // Active: shadows on, contributes light, and (local lights) reaches the camera frustum.
    let active = lights.wantsShadow[e.light] !== 0 && e.light < lights.count && lu[o + L_INFO + 2] !== 0
      && (lf[o + L_COLOR] > 0 || lf[o + L_COLOR + 1] > 0 || lf[o + L_COLOR + 2] > 0) && layers[lu[o + L_INFO + 1]] > 0;
    const local = e.kind !== SHADOW_CASCADE;
    if (active && local) {
      const nr = -range;
      if (cam[0] * px + cam[1] * py + cam[2] * pz + cam[3] < nr || cam[4] * px + cam[5] * py + cam[6] * pz + cam[7] < nr
        || cam[8] * px + cam[9] * py + cam[10] * pz + cam[11] < nr || cam[12] * px + cam[13] * py + cam[14] * pz + cam[15] < nr
        || cam[16] * px + cam[17] * py + cam[18] * pz + cam[19] < nr) active = false;
    }
    if (!active) {
      for (let k = 0; k < e.count; k++) sys.liveValid[e.first + k] = 0;
      sys.idle += e.count;
      continue;
    }
    if (local) updateLocalPose(sys, e, lf); else updateCascades(sys, e, lf, camera, f);
    for (let k = 0; k < e.count; k++) {
      const v = e.first + k;
      const needStatic = sys.staticValid[v] === 0 || !sys.cacheEnabled;
      if (!needStatic && sys.liveValid[v] !== 0 && !dynChanged) { sys.idle++; sys.hits++; continue; }
      const n = cullCasters(sys, v, local, px, py, pz, range, jointsDirty);
      // The order range is uploaded whenever the list is rebuilt: an unchanged view on a refreshed page
      // redraws its list, and a re-sort after spawning may have permuted it.
      if (n > 0) sys.hooks.uploadOrder(v, n);
      if (!needStatic && sys.liveValid[v] !== 0 && !castersDirty && n === sys.dynCount[v]) { sys.idle++; sys.hits++; continue; }
      const page = sys.page[v];
      if (needStatic) {
        const cullStatic = sys.hooks.cullStatic;
        if (cullStatic !== null) sys.draws += cullStatic(v, local, px, py, pz, range);
        sys.staticList[sys.staticCount++] = v;
        sys.pageStatic[page]++;
        sys.staticRenders++;
        sys.misses++;
        sys.staticValid[v] = 1;
      } else sys.hits++;
      sys.updateList[sys.updateCount++] = v;
      sys.pageUpdates[page]++;
      sys.dynCount[v] = n;
      sys.liveValid[v] = 1;
      sys.updated++;
    }
  }
  // Every frame: the frame uniform is shared by every scene a renderer draws.
  f.set(sys.sampleMatrix, F_SHADOW_MATRICES);
  f.set(sys.rectData, F_SHADOW_RECTS);
  f.set(sys.paramData, F_SHADOW_PARAMS);
  if (sys.viewDirtyEnd > sys.viewDirtyFirst) {
    sys.hooks.uploadViews(sys.viewDirtyFirst, sys.viewDirtyEnd);
    sys.viewDirtyFirst = 0; sys.viewDirtyEnd = 0;
  }
  sys.idleTotal += sys.idle;
  sys.ms = performance.now() - t0;
}
