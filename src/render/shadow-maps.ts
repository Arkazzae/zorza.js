// Shadow maps: one atlas for every shadowed light, with cached static depth.
//
// Views. A shadowed spot light owns one view, a point light six (cube faces,
// shadow-math.ts pointFaceMatrix) and the first shadowed directional light
// one per cascade. Views are assigned at scene build from the lights that
// ask for shadows (LightDesc.castShadows), capped by the tier's knobs
// (shadowCasters local lights, shadowCascades cascades), and keep their slot
// for the scene's lifetime; light.info.z holds the first view + 1.
//
// Atlas. depth32float, a 2D array of pages of side knobs.shadowMapSize; each
// view is a power-of-two square tile (allocateAtlas). Two atlases share that
// layout: `cache` holds static casters only, `live` is what the forward
// shader samples (group 0 binding 2).
//
// Per frame, for each view of an active light (it contributes light and its
// range reaches the camera frustum):
//   - static invalid (first frame, the light moved beyond its threshold, a
//     cascade re-fitted): its static chunks' depth bundles are replayed into
//     the cache tile. The bundles bind a single "current view" uniform that
//     copyBufferToBuffer refreshes before each such pass, so one bundle per
//     chunk serves every view.
//   - live invalid (the static part changed, or a dynamic caster in the
//     view's volume moved, appeared or disappeared): its page is refreshed.
//     The cached page is copied whole into the live page (copyTextureToTexture
//     copies a depth texture only whole subresources, i.e. whole array
//     layers), then one render pass loads it and draws the dynamic casters of
//     every active view on the page, each culled to its view. Views that did
//     not change redraw the caster list and draw order they built at their
//     last update, which are still valid since none of their casters moved.
//     This replaced rewriting tiles with a fragment shader that writes depth,
//     which measured slower than re-rendering the statics; whether the blit
//     beats re-rendering depends on how heavy the static casters are (see
//     ARCHITECTURE §7, Shadows).
//   - otherwise nothing at all is encoded for the view.
//
// Every pipeline exists before the first frame (shadow-pipelines.ts); no
// per-frame allocation: descriptors, lists and scratch arrays are sized here
// and grow only when spawning grows the dynamic set.

import * as mat4 from '../core/math/mat4.ts';
import { fail } from '../core/assert.ts';
import { createBuffer, createTexture, replaceBuffer, textureBytes, type GpuMemory } from '../gpu/resources.ts';
import type { Camera } from '../scene/camera.ts';
import type { LightDesc } from './content-types.ts';
import { createDrawList, encodeDraws, pushDraw, type DrawList, type DrawResources } from './draw-list.ts';
import type { DynamicSet, WebGpuDynamicStores } from './dynamic-draws.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import {
  F_CASCADE_INFO, F_CASCADE_SPLITS, F_SHADOW_ATLAS, F_SHADOW_MATRICES, F_SHADOW_PARAMS, F_SHADOW_RECTS, MAX_CASCADES, MAX_SHADOW_VIEWS,
} from './frame-uniforms.ts';
import { LIGHT_DIRECTIONAL, LIGHT_FLOATS, LIGHT_POINT, L_COLOR, L_DIR, L_INFO, L_POS, writeShadowWord, type LightList } from './lights.ts';
import { LAYOUT_SKINNED, type MeshArena } from './meshes.ts';
import type { QualityKnobs } from './quality.ts';
import {
  allocateAtlas, atlasTransform, cascadeSplits, createCascadeFit, fitCascade, orthoBoxDepths, pointFaceMatrix, spotShadowMatrix, type CascadeFit,
} from './shadow-math.ts';
import type { ShadowPipelines } from './shadow-pipelines.ts';
import { SIGN_F, SIGN_HI, SIGN_I } from './sign-bits.ts';
import { cullChunks, type StaticWorld } from './static-world.ts';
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

const VIEW_STRIDE = 256; // minUniformBufferOffsetAlignment
const POSE = 10;
/** Casters behind the scene's static bounds (towards the light) still inside the cascade depth range. */
const CASCADE_BACK_MARGIN = 20;

interface LightEntry {
  light: number;
  kind: number;
  first: number;
  count: number;
}

export interface ShadowSystem {
  readonly device: GPUDevice;
  /** The scene's scope: the caster order buffer grows through it. */
  readonly mem: GpuMemory;
  readonly viewCount: number;
  readonly pageSize: number;
  readonly pages: number;
  readonly entries: readonly LightEntry[];
  /** Group 0 binding 2. */
  readonly atlasView: GPUTextureView;
  /** The sampled atlas and the static cache (null without views); for tools. */
  readonly live: GPUTexture | null;
  readonly cache: GPUTexture | null;
  readonly bytes: number;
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
  // Directional cascades (one light).
  cascadeEntry: number;
  cascadeCount: number;
  cascadeDistance: number;
  cascadeLambda: number;
  cascadeBlend: number;
  readonly splits: Float32Array;
  readonly fits: CascadeFit[];
  // GPU.
  readonly pipelines: ShadowPipelines | null;
  readonly viewBuffer: GPUBuffer | null;
  readonly currentBuffer: GPUBuffer | null;
  readonly currentGroup: GPUBindGroup | null;
  readonly slotGroups: GPUBindGroup[];
  /** Per page: whole-layer copy cache → live (descriptors made once). */
  readonly copyFrom: GPUTexelCopyTextureInfo[];
  readonly copyTo: GPUTexelCopyTextureInfo[];
  readonly copyExtent: GPUExtent3DDict;
  readonly liveAttach: GPURenderPassDepthStencilAttachment[];
  readonly liveDesc: GPURenderPassDescriptor[];
  readonly cacheAttach: GPURenderPassDepthStencilAttachment[];
  readonly cacheDesc: GPURenderPassDescriptor[];
  readonly pageTiles: Int32Array;
  // Per frame work.
  readonly staticList: Int32Array;
  staticCount: number;
  readonly updateList: Int32Array;
  updateCount: number;
  readonly pageUpdates: Int32Array;
  readonly pageStatic: Int32Array;
  readonly pageCleared: Uint8Array;
  viewDirtyFirst: number;
  viewDirtyEnd: number;
  // Static chunks per view (filled for views that re-render statics).
  chunkList: Int32Array;
  readonly chunkCount: Int32Array;
  chunkScratch: Int32Array;
  // Dynamic casters per view.
  itemCapacity: number;
  order: Uint32Array;
  orderBuffer: GPUBuffer | null;
  lists: DrawList[];
  readonly resources: DrawResources[];
  dynGroup: GPUBindGroup | null;
  dynRecords: GPUBuffer | null;
  dynTransforms: GPUBuffer | null;
  dynJoints: GPUBuffer | null;
  /** The dynamic morph blocks the morph group was made with (scenes with morph targets). */
  dynMorph: GPUBuffer | null;
  epochSeen: number;
  // Scene bindings (bindShadowScene).
  world: StaticWorld | null;
  dyn: DynamicSet<WebGpuDynamicStores> | null;
  arena: MeshArena<GPUBuffer> | null;
  drawLayout: GPUBindGroupLayout | null;
  // Timestamps for the first and last shadow pass of a frame.
  tsBegin: GPURenderPassTimestampWrites | undefined;
  tsEnd: GPURenderPassTimestampWrites | undefined;
  tsBoth: GPURenderPassTimestampWrites | undefined;
  /** Debug: false re-renders static casters every frame (no cache) to measure the saving. */
  cacheEnabled: boolean;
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
 * Assigns views to the lights that ask for shadows and creates the atlases
 * and the view uniforms. Call before the frame bind group is created (it
 * binds atlasView). `pipelines` is null when the tier has no shadows.
 */
export function createShadowSystem(
  device: GPUDevice, mem: GpuMemory, pipelines: ShadowPipelines | null, knobs: QualityKnobs, lights: LightList, dummyView: GPUTextureView,
  timestampWrites: GPURenderPassTimestampWrites | undefined,
): ShadowSystem {
  const pageSize = knobs.shadowMapSize;
  const entries: LightEntry[] = [];
  const tiles: number[] = [];
  const kinds: number[] = [], subs: number[] = [], owners: number[] = [];
  const nears: number[] = [], thresholds: number[] = [], normalBiases: number[] = [], depthBiases: number[] = [];
  let locals = 0, cascadeEntry = -1, cascadeCount = 0;
  let cascadeDistance: number = SHADOW_DEFAULTS.distance, cascadeLambda: number = SHADOW_DEFAULTS.split, cascadeBlend: number = SHADOW_DEFAULTS.blend;
  if (pipelines && pageSize > 0) {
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
  let live: GPUTexture | null = null, cache: GPUTexture | null = null, bytes = 0;
  const liveAttach: GPURenderPassDepthStencilAttachment[] = [], liveDesc: GPURenderPassDescriptor[] = [];
  const copyFrom: GPUTexelCopyTextureInfo[] = [], copyTo: GPUTexelCopyTextureInfo[] = [];
  const cacheAttach: GPURenderPassDepthStencilAttachment[] = [], cacheDesc: GPURenderPassDescriptor[] = [];
  let viewBuffer: GPUBuffer | null = null, currentBuffer: GPUBuffer | null = null, currentGroup: GPUBindGroup | null = null;
  const slotGroups: GPUBindGroup[] = [];
  if (V > 0 && pipelines) {
    const desc: GPUTextureDescriptor = {
      label: 'shadow atlas', size: [pageSize, pageSize, pages], format: DEPTH_FORMAT,
      // Cache pages are copied into live pages; tools also read pages back (debug views).
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    };
    live = createTexture(device, mem, desc, true);
    cache = createTexture(device, mem, { ...desc, label: 'shadow atlas (static cache)' }, true);
    bytes = textureBytes(desc) * 2;
    for (let p = 0; p < pages; p++) {
      copyFrom.push({ texture: cache, origin: { x: 0, y: 0, z: p } });
      copyTo.push({ texture: live, origin: { x: 0, y: 0, z: p } });
      for (const [tex, attach, descs, name] of [[live, liveAttach, liveDesc, 'live'], [cache, cacheAttach, cacheDesc, 'cache']] as const) {
        const a: GPURenderPassDepthStencilAttachment = {
          view: tex.createView({ dimension: '2d', baseArrayLayer: p, arrayLayerCount: 1 }),
          depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store',
        };
        attach.push(a);
        descs.push({ label: `shadow ${name} page ${p}`, colorAttachments: [], depthStencilAttachment: a });
      }
    }
    viewBuffer = createBuffer(device, mem, 'shadow views', V * VIEW_STRIDE, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
    currentBuffer = createBuffer(device, mem, 'shadow current view', VIEW_STRIDE, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    currentGroup = device.createBindGroup({ label: 'shadow.current', layout: pipelines.viewLayout, entries: [{ binding: 0, resource: { buffer: currentBuffer, size: 64 } }] });
    for (let v = 0; v < V; v++) {
      slotGroups.push(device.createBindGroup({ label: `shadow.view${v}`, layout: pipelines.viewLayout, entries: [{ binding: 0, resource: { buffer: viewBuffer, offset: v * VIEW_STRIDE, size: 64 } }] }));
    }
  }
  const pageTiles = new Int32Array(Math.max(1, pages));
  for (let v = 0; v < V; v++) pageTiles[layout.page[v]]++;
  const pageFirst = new Int32Array(Math.max(1, pages) + 1), pageViews = new Int32Array(Math.max(1, V));
  for (let p = 0; p < pages; p++) pageFirst[p + 1] = pageFirst[p] + pageTiles[p];
  const fill = pageFirst.slice();
  for (let v = 0; v < V; v++) pageViews[fill[layout.page[v]]++] = v;
  let tsBegin: GPURenderPassTimestampWrites | undefined, tsEnd: GPURenderPassTimestampWrites | undefined;
  if (timestampWrites) {
    tsBegin = { querySet: timestampWrites.querySet, beginningOfPassWriteIndex: timestampWrites.beginningOfPassWriteIndex };
    tsEnd = { querySet: timestampWrites.querySet, endOfPassWriteIndex: timestampWrites.endOfPassWriteIndex };
  }
  // Per-view subarrays made once: subarray() allocates, and poses change every frame for moving lights.
  const planes: Float32Array[] = [], viewProjOf: Float32Array[] = [], sampleOf: Float32Array[] = [];
  const planeData = new Float32Array(Math.max(1, V) * 24);
  const viewData = new Float32Array(Math.max(1, V) * (VIEW_STRIDE >> 2)), sampleMatrix = new Float32Array(Math.max(1, V) * 16);
  for (let v = 0; v < V; v++) {
    planes.push(planeData.subarray(v * 24, v * 24 + 24));
    viewProjOf.push(viewData.subarray(v * (VIEW_STRIDE >> 2), v * (VIEW_STRIDE >> 2) + 16));
    sampleOf.push(sampleMatrix.subarray(v * 16, v * 16 + 16));
  }
  return {
    device, mem, viewCount: V, pageSize, pages, entries,
    atlasView: live ? live.createView({ dimension: '2d-array' }) : dummyView, live, cache, bytes,
    kind: Uint8Array.from(kinds), sub: Uint8Array.from(subs), lightOf: Int32Array.from(owners),
    page: layout.page, x: layout.x, y: layout.y, size: layout.size,
    near: Float32Array.from(nears), threshold: Float32Array.from(thresholds),
    normalBias: Float32Array.from(normalBiases), depthBias: Float32Array.from(depthBiases),
    pose: new Float64Array(Math.max(1, V) * POSE), viewData, sampleMatrix, planes, viewProjOf, sampleOf,
    rectData: new Float32Array(Math.max(1, V) * 4), paramData: new Float32Array(Math.max(1, V) * 4),
    staticValid: new Uint8Array(V), liveValid: new Uint8Array(V), dynCount: new Int32Array(V),
    pageFirst, pageViews,
    cascadeEntry, cascadeCount, cascadeDistance, cascadeLambda, cascadeBlend,
    splits: new Float32Array(MAX_CASCADES), fits: Array.from({ length: MAX_CASCADES }, createCascadeFit),
    pipelines, viewBuffer, currentBuffer, currentGroup, slotGroups,
    copyFrom, copyTo, copyExtent: { width: Math.max(1, pageSize), height: Math.max(1, pageSize), depthOrArrayLayers: 1 },
    liveAttach, liveDesc, cacheAttach, cacheDesc, pageTiles,
    staticList: new Int32Array(Math.max(1, V)), staticCount: 0, updateList: new Int32Array(Math.max(1, V)), updateCount: 0,
    pageUpdates: new Int32Array(Math.max(1, pages)), pageStatic: new Int32Array(Math.max(1, pages)), pageCleared: new Uint8Array(Math.max(1, pages)),
    viewDirtyFirst: 0, viewDirtyEnd: 0,
    chunkList: new Int32Array(1), chunkCount: new Int32Array(Math.max(1, V)), chunkScratch: new Int32Array(1),
    itemCapacity: 0, order: new Uint32Array(1), orderBuffer: null, lists: [], resources: [],
    dynGroup: null, dynRecords: null, dynTransforms: null, dynJoints: null, dynMorph: null, epochSeen: -1,
    world: null, dyn: null, arena: null, drawLayout: null,
    tsBegin, tsEnd, tsBoth: timestampWrites,
    cacheEnabled: true, trackRemovals: true, snapCascades: true, fitOffset: new Float64Array(3),
    draws: 0, passes: 0, updated: 0, staticRenders: 0, idle: 0, hits: 0, misses: 0, idleTotal: 0, ms: 0,
  };
}

/**
 * Connects the scene's static world and dynamic set (after they are built)
 * and sizes the per-view caster storage. Load time.
 */
export function bindShadowScene(
  sys: ShadowSystem, world: StaticWorld, dyn: DynamicSet<WebGpuDynamicStores>, arena: MeshArena<GPUBuffer>, materialBindGroups: GPUBindGroup[], drawLayout: GPUBindGroupLayout,
): void {
  sys.world = world; sys.dyn = dyn; sys.arena = arena; sys.drawLayout = drawLayout;
  if (sys.viewCount === 0) return;
  dyn.trackMoves = true;
  sys.chunkList = new Int32Array(sys.viewCount * world.chunkCount);
  sys.chunkScratch = new Int32Array(world.chunkCount);
  for (let v = 0; v < sys.viewCount; v++) {
    sys.resources.push({
      pipelines: sys.pipelines!.depth, materialBindGroups, frameBindGroup: sys.slotGroups[v], drawBindGroup: null as unknown as GPUBindGroup,
      morphDrawBindGroup: null, geometry: arena.geometry, vertexBuffers: arena.vertexBuffers, indexBuffers: arena.indexBuffers,
    });
  }
  ensureCasterCapacity(sys);
}

/** Sizes per-view caster lists to the dynamic set and rebinds its buffers (load time, or the first frame after spawning grew them). */
function ensureCasterCapacity(sys: ShadowSystem): void {
  const dyn = sys.dyn!, V = sys.viewCount;
  if (dyn.itemCapacity !== sys.itemCapacity) {
    sys.itemCapacity = dyn.itemCapacity;
    sys.order = new Uint32Array(V * sys.itemCapacity);
    sys.lists = [];
    for (let v = 0; v < V; v++) sys.lists.push(createDrawList(sys.itemCapacity));
    sys.orderBuffer = replaceBuffer(sys.device, sys.mem, sys.orderBuffer, 'shadow caster order', sys.order.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    sys.dynGroup = null;
    for (let v = 0; v < V; v++) sys.liveValid[v] = 0;
  }
  const morph = dyn.morph !== null ? dyn.morph.buffer : null;
  if (sys.dynGroup === null || dyn.stores.recordBuffer !== sys.dynRecords || dyn.stores.transformBuffer !== sys.dynTransforms || dyn.stores.jointBuffer !== sys.dynJoints
    || morph !== sys.dynMorph) {
    sys.dynRecords = dyn.stores.recordBuffer; sys.dynTransforms = dyn.stores.transformBuffer; sys.dynJoints = dyn.stores.jointBuffer; sys.dynMorph = morph;
    sys.dynGroup = sys.device.createBindGroup({
      label: 'draw.shadow', layout: sys.drawLayout!,
      entries: [
        { binding: 0, resource: { buffer: dyn.stores.recordBuffer } },
        { binding: 1, resource: { buffer: dyn.stores.transformBuffer } },
        { binding: 2, resource: { buffer: dyn.stores.jointBuffer } },
        { binding: 3, resource: { buffer: sys.orderBuffer! } },
      ],
    });
    // Casters with morph targets: the same buffers and the morph ones, for the morph depth pipelines.
    const morphGroup = morph === null ? null : sys.device.createBindGroup({
      label: 'draw.shadow.morph', layout: dyn.stores.morphLayout!,
      entries: [
        { binding: 0, resource: { buffer: dyn.stores.recordBuffer } },
        { binding: 1, resource: { buffer: dyn.stores.transformBuffer } },
        { binding: 2, resource: { buffer: dyn.stores.jointBuffer } },
        { binding: 3, resource: { buffer: sys.orderBuffer! } },
        { binding: 4, resource: { buffer: dyn.stores.morphDeltas! } },
        { binding: 5, resource: { buffer: morph } },
      ],
    });
    for (let v = 0; v < V; v++) { sys.resources[v].drawBindGroup = sys.dynGroup; sys.resources[v].morphDrawBindGroup = morphGroup; }
  }
}

function markViewData(sys: ShadowSystem, v: number): void {
  if (sys.viewDirtyEnd <= sys.viewDirtyFirst) { sys.viewDirtyFirst = v; sys.viewDirtyEnd = v + 1; return; }
  if (v < sys.viewDirtyFirst) sys.viewDirtyFirst = v;
  if (v + 1 > sys.viewDirtyEnd) sys.viewDirtyEnd = v + 1;
}

/** Derives the sampling matrix, clamp rectangle, parameters and planes of view v from viewData (its viewProj). */
function finishView(sys: ShadowSystem, v: number, texel: number): void {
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
function updateLocalPose(sys: ShadowSystem, e: LightEntry, lf: Float32Array): void {
  const o = e.light * LIGHT_FLOATS;
  const px = lf[o + L_POS], py = lf[o + L_POS + 1], pz = lf[o + L_POS + 2], range = lf[o + L_POS + 3];
  const dx = lf[o + L_DIR], dy = lf[o + L_DIR + 1], dz = lf[o + L_DIR + 2];
  const cosOuter = e.kind === SHADOW_SPOT ? -lf[o + L_COLOR + 3] / lf[o + L_DIR + 3] : 0;
  const v0 = e.first, p = sys.pose, b = v0 * POSE, thr = sys.threshold[v0];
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
 * holds where the first cascade starts (0 under perspective: its fade as before), and each fit reaches back over
 * what the shader reads from it: the previous cascade's fade, and for the first, receivers up to half the view
 * height nearer than the range (things above the static bounds).
 */
const boxDepths = new Float64Array(2);
function updateCascades(sys: ShadowSystem, e: LightEntry, lf: Float32Array, camera: Camera, f: Float32Array): void {
  const o = e.light * LIGHT_FLOATS;
  const lx = lf[o + L_DIR], ly = lf[o + L_DIR + 1], lz = lf[o + L_DIR + 2];
  const n = e.count;
  const w = sys.world!.bounds;
  const view = camera.view;
  const fx = -view[2], fy = -view[6], fz = -view[10];
  const cp = camera.position;
  const ortho = camera.proj[15] !== 0;
  const halfHeight = ortho ? camera.height * 0.5 : 0;
  let start = camera.near, end = sys.cascadeDistance;
  if (ortho) {
    end = camera.far;
    if (w[0] <= w[3]) {
      orthoBoxDepths(boxDepths, w, cp[0], cp[1], cp[2], fx, fy, fz, view[0], view[4], view[8], view[1], view[5], view[9], halfHeight * camera.aspect, halfHeight);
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
  const tanHalf = ortho ? 0 : Math.tan(camera.fovY * 0.5);
  let d0 = start, from = ortho ? Math.max(camera.near, start - halfHeight) : start;
  for (let c = 0; c < n; c++) {
    const v = e.first + c, fit = sys.fits[c];
    const d1 = splits[c];
    const fo = sys.fitOffset;
    fitCascade(fit, cp[0] + fo[0], cp[1] + fo[1], cp[2] + fo[2], fx, fy, fz, tanHalf, camera.aspect, from, d1, lx, ly, lz, sys.size[v], sceneNear, sys.snapCascades, halfHeight);
    from = ortho ? d1 - (d1 - d0) * fade : d1;
    d0 = d1;
    const p = sys.pose, b = v * POSE, k = fit.key;
    if (p[b + 9] === 1 && k[0] === p[b] && k[1] === p[b + 1] && k[2] === p[b + 2] && k[3] === p[b + 3] && k[4] === p[b + 4]
      && lx === p[b + 5] && ly === p[b + 6] && lz === p[b + 7]) continue;
    p[b] = k[0]; p[b + 1] = k[1]; p[b + 2] = k[2]; p[b + 3] = k[3]; p[b + 4] = k[4]; p[b + 5] = lx; p[b + 6] = ly; p[b + 7] = lz; p[b + 9] = 1;
    sys.viewData.set(fit.viewProj, v * (VIEW_STRIDE >> 2));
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
function cullCasters(sys: ShadowSystem, v: number, local: boolean, lx: number, ly: number, lz: number, lr: number, jointsDirty: boolean): number {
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

/** Static chunks of view v (frustum, then the light's range for local lights) into chunkList; returns their draw count. */
function cullStaticChunks(sys: ShadowSystem, v: number, local: boolean, lx: number, ly: number, lz: number, lr: number): number {
  const world = sys.world!;
  const n = cullChunks(world, sys.planes[v], sys.chunkScratch);
  const out = sys.chunkList, base = v * world.chunkCount, box = world.chunkAabb;
  let m = 0, draws = 0;
  for (let i = 0; i < n; i++) {
    const c = sys.chunkScratch[i];
    if (world.shadowBundles[c] === null) continue;
    if (local) {
      const o = c * 6;
      const qx = lx < box[o] ? box[o] : lx > box[o + 3] ? box[o + 3] : lx;
      const qy = ly < box[o + 1] ? box[o + 1] : ly > box[o + 4] ? box[o + 4] : ly;
      const qz = lz < box[o + 2] ? box[o + 2] : lz > box[o + 5] ? box[o + 5] : lz;
      const dx = qx - lx, dy = qy - ly, dz = qz - lz;
      if (dx * dx + dy * dy + dz * dz > lr * lr) continue;
    }
    out[base + m++] = c;
    draws += world.shadowDraws[c];
  }
  sys.chunkCount[v] = m;
  return draws;
}

/**
 * Removed and hidden casters (ARCHITECTURE §15): a view whose volume held one
 * must refresh its page, even when another caster took its place in the list
 * (the count alone would not change: one caster despawned or hidden while
 * another, hidden before, is shown in the same frame). Overflow (many
 * removals, or a removed caster that also moved this frame) refreshes every view.
 */
function invalidateRemoved(sys: ShadowSystem, dyn: DynamicSet): void {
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
 * Per frame, before encoding: fits views, decides what each view needs,
 * culls casters and uploads view matrices and caster orders. Writes the
 * shadow fields of the frame uniform `f`. `layers` are the scene's
 * light-layer intensities; `jointsDirty` is whether joints were written this
 * frame. Allocation-free.
 */
export function prepareShadows(sys: ShadowSystem, lights: LightList, camera: Camera, layers: Float32Array, jointsDirty: boolean, f: Float32Array): void {
  const t0 = performance.now();
  sys.staticCount = 0; sys.updateCount = 0; sys.draws = 0; sys.passes = 0; sys.updated = 0; sys.staticRenders = 0; sys.idle = 0;
  if (sys.viewCount === 0) { sys.ms = 0; return; }
  const dyn = sys.dyn!;
  ensureCasterCapacity(sys);
  if (dyn.removedCount > 0 || dyn.removedOverflow) {
    if (sys.trackRemovals) invalidateRemoved(sys, dyn);
    else { dyn.removedCount = 0; dyn.removedOverflow = false; }
  }
  f[F_SHADOW_ATLAS] = sys.pageSize; f[F_SHADOW_ATLAS + 1] = 1 / sys.pageSize;
  const dynChanged = dyn.movedCount > 0 || dyn.movedRangeEnd > dyn.movedRangeFirst || dyn.epoch !== sys.epochSeen || jointsDirty;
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
      if (n > 0) {
        const base = v * sys.itemCapacity * 4;
        sys.device.queue.writeBuffer(sys.orderBuffer!, base, sys.order.buffer, base, n * 4);
      }
      if (!needStatic && sys.liveValid[v] !== 0 && !castersDirty && n === sys.dynCount[v]) { sys.idle++; sys.hits++; continue; }
      const page = sys.page[v];
      if (needStatic) {
        sys.draws += cullStaticChunks(sys, v, local, px, py, pz, range);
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
    const a = sys.viewDirtyFirst * VIEW_STRIDE, bytes = (sys.viewDirtyEnd - sys.viewDirtyFirst) * VIEW_STRIDE;
    sys.device.queue.writeBuffer(sys.viewBuffer!, a, sys.viewData.buffer, a, bytes);
    sys.viewDirtyFirst = 0; sys.viewDirtyEnd = 0;
  }
  sys.idleTotal += sys.idle;
  sys.ms = performance.now() - t0;
}

function beginPass(sys: ShadowSystem, encoder: GPUCommandEncoder, desc: GPURenderPassDescriptor, index: number, total: number): GPURenderPassEncoder {
  desc.timestampWrites = total === 1 ? sys.tsBoth : index === 0 ? sys.tsBegin : index === total - 1 ? sys.tsEnd : undefined;
  return encoder.beginRenderPass(desc);
}

function setTile(pass: GPURenderPassEncoder, sys: ShadowSystem, v: number): void {
  const x = sys.x[v], y = sys.y[v], s = sys.size[v];
  pass.setViewport(x, y, s, s, 0, 1);
  pass.setScissorRect(x, y, s, s);
}

function drawStatic(pass: GPURenderPassEncoder, sys: ShadowSystem, v: number): void {
  const world = sys.world!, base = v * world.chunkCount;
  for (let i = 0; i < sys.chunkCount[v]; i++) pass.executeBundles(world.shadowBundles[sys.chunkList[base + i]]!);
}

/** Encodes this frame's shadow passes (prepareShadows decided them). Returns the pass count. */
export function encodeShadows(sys: ShadowSystem, encoder: GPUCommandEncoder): number {
  if (sys.updateCount === 0) return 0;
  const pl = sys.pipelines!;
  let pages = 0;
  for (let p = 0; p < sys.pages; p++) if (sys.pageUpdates[p] > 0) pages++;
  if (!sys.cacheEnabled) {
    // No cache: each updated view renders static and dynamic casters straight into the live tile.
    let index = 0;
    for (let i = 0; i < sys.updateCount; i++) {
      const v = sys.updateList[i], p = sys.page[v];
      encoder.copyBufferToBuffer(sys.viewBuffer!, v * VIEW_STRIDE, sys.currentBuffer!, 0, 64);
      const clear = sys.pageTiles[p] === 1;
      sys.liveAttach[p].depthLoadOp = clear ? 'clear' : 'load';
      const pass = beginPass(sys, encoder, sys.liveDesc[p], index++, sys.updateCount);
      setTile(pass, sys, v);
      if (!clear) { pass.setPipeline(pl.clear); pass.draw(3); }
      drawStatic(pass, sys, v);
      encodeDraws(pass, sys.lists[v], 0, sys.lists[v].count, sys.resources[v]);
      sys.draws += sys.lists[v].count;
      pass.end();
    }
    sys.passes = index;
    return index;
  }
  const total = sys.staticCount + pages;
  let index = 0;
  // 1. Static casters into the cache, one pass per view (the current-view uniform changes between them).
  sys.pageCleared.fill(0);
  for (let i = 0; i < sys.staticCount; i++) {
    const v = sys.staticList[i], p = sys.page[v];
    encoder.copyBufferToBuffer(sys.viewBuffer!, v * VIEW_STRIDE, sys.currentBuffer!, 0, 64);
    const clear = sys.pageCleared[p] === 0 && sys.pageStatic[p] === sys.pageTiles[p];
    sys.pageCleared[p] = 1;
    sys.cacheAttach[p].depthLoadOp = clear ? 'clear' : 'load';
    const pass = beginPass(sys, encoder, sys.cacheDesc[p], index++, total);
    setTile(pass, sys, v);
    if (!clear) { pass.setPipeline(pl.clear); pass.draw(3); }
    drawStatic(pass, sys, v);
    pass.end();
  }
  // 2. Live pages: the cached page copied whole, then every active view's dynamic casters on top.
  for (let p = 0; p < sys.pages; p++) {
    if (sys.pageUpdates[p] === 0) continue;
    encoder.copyTextureToTexture(sys.copyFrom[p], sys.copyTo[p], sys.copyExtent);
    sys.liveAttach[p].depthLoadOp = 'load';
    const pass = beginPass(sys, encoder, sys.liveDesc[p], index++, total);
    for (let i = sys.pageFirst[p]; i < sys.pageFirst[p + 1]; i++) {
      const v = sys.pageViews[i];
      if (sys.liveValid[v] === 0 || sys.lists[v].count === 0) continue;
      setTile(pass, sys, v);
      encodeDraws(pass, sys.lists[v], 0, sys.lists[v].count, sys.resources[v]);
      sys.draws += sys.lists[v].count;
    }
    pass.end();
  }
  sys.passes = index;
  return index;
}
