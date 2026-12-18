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
//
// What owns no GPU object (view assignment, poses, cascade fits, the caster
// cull and what each view needs this frame) is shadow-views.ts, shared with
// the WebGL 2 renderer; this module adds the atlases, the static cache and
// its bundles, and the passes.

import { HookShadowViewStruct } from './lighting-layout.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture, textureBytes } from '../gpu/resources-webgpu.ts';
import type { DrawResources } from './draw-list.ts';
import type { DynamicSet, WebGpuDynamicStores } from './dynamic-draws.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import type { LightList } from './lights.ts';
import type { MeshArena } from './meshes.ts';
import type { QualityKnobs } from './quality.ts';
import type { ShadowPipelines } from './shadow-pipelines.ts';
import { createShadowViews, VIEW_STRIDE, type ShadowViews } from './shadow-views.ts';

/** A view's uniform: viewProj, then the frame's time and the material stride for hooked casters (ShadowViews.animated; hooks.ts hookDepthWgsl). */
export const VIEW_BYTES = HookShadowViewStruct.size;
import type { StaticWorld } from './static-world.ts';

export { SHADOW_CASCADE, SHADOW_DEFAULTS, SHADOW_POINT, SHADOW_SPOT } from './shadow-views.ts';

export interface ShadowSystem extends ShadowViews {
  readonly frame: typeof import('./shadow-pass.ts') | null;
  readonly device: GPUDevice;
  /** The scene's scope: the caster order buffer grows through it. */
  readonly mem: GpuMemory;
  /** Group 0 binding 2. */
  readonly atlasView: GPUTextureView;
  /** The sampled atlas and the static cache (null without views); for tools. */
  readonly live: GPUTexture | null;
  readonly cache: GPUTexture | null;
  readonly bytes: number;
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
  readonly pageCleared: Uint8Array;
  // Static chunks per view (filled for views that re-render statics).
  chunkList: Int32Array;
  readonly chunkCount: Int32Array;
  chunkScratch: Int32Array;
  // Dynamic casters per view.
  orderBuffer: GPUBuffer | null;
  readonly resources: DrawResources[];
  dynGroup: GPUBindGroup | null;
  dynRecords: GPUBuffer | null;
  dynTransforms: GPUBuffer | null;
  dynJoints: GPUBuffer | null;
  /** The dynamic morph blocks the morph group was made with (scenes with morph targets). */
  dynMorph: GPUBuffer | null;
  // Scene bindings (bindShadowScene).
  world: StaticWorld | null;
  dyn: DynamicSet<WebGpuDynamicStores> | null;
  arena: MeshArena<GPUBuffer> | null;
  drawLayout: GPUBindGroupLayout | null;
  // Timestamps for the first and last shadow pass of a frame.
  tsBegin: GPURenderPassTimestampWrites | undefined;
  tsEnd: GPURenderPassTimestampWrites | undefined;
  tsBoth: GPURenderPassTimestampWrites | undefined;
}

/**
 * Assigns views to the lights that ask for shadows and creates the atlases
 * and the view uniforms. Call before the frame bind group is created (it
 * binds atlasView). `pipelines` is null when the tier has no shadows.
 */
export function createShadowSystem(
  device: GPUDevice, mem: GpuMemory, pipelines: ShadowPipelines | null, knobs: QualityKnobs, lights: LightList, dummyView: GPUTextureView,
  timestampWrites: GPURenderPassTimestampWrites | undefined, frame: ShadowSystem['frame'],
): ShadowSystem {
  const views = createShadowViews(knobs, lights, pipelines ? frame : null);
  const V = views.viewCount, pages = views.pages, pageSize = views.pageSize;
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
    currentGroup = device.createBindGroup({ label: 'shadow.current', layout: pipelines.viewLayout, entries: [{ binding: 0, resource: { buffer: currentBuffer, size: VIEW_BYTES } }] });
    for (let v = 0; v < V; v++) {
      slotGroups.push(device.createBindGroup({ label: `shadow.view${v}`, layout: pipelines.viewLayout, entries: [{ binding: 0, resource: { buffer: viewBuffer, offset: v * VIEW_STRIDE, size: VIEW_BYTES } }] }));
    }
  }
  let tsBegin: GPURenderPassTimestampWrites | undefined, tsEnd: GPURenderPassTimestampWrites | undefined;
  if (timestampWrites) {
    tsBegin = { querySet: timestampWrites.querySet, beginningOfPassWriteIndex: timestampWrites.beginningOfPassWriteIndex };
    tsEnd = { querySet: timestampWrites.querySet, endOfPassWriteIndex: timestampWrites.endOfPassWriteIndex };
  }
  const sys: ShadowSystem = {
    ...views, frame,
    device, mem,
    atlasView: live ? live.createView({ dimension: '2d-array' }) : dummyView, live, cache, bytes,
    pipelines, viewBuffer, currentBuffer, currentGroup, slotGroups,
    copyFrom, copyTo, copyExtent: { width: Math.max(1, pageSize), height: Math.max(1, pageSize), depthOrArrayLayers: 1 },
    liveAttach, liveDesc, cacheAttach, cacheDesc, pageCleared: new Uint8Array(Math.max(1, pages)),
    chunkList: new Int32Array(1), chunkCount: new Int32Array(Math.max(1, V)), chunkScratch: new Int32Array(1),
    orderBuffer: null, resources: [],
    dynGroup: null, dynRecords: null, dynTransforms: null, dynJoints: null, dynMorph: null,
    world: null, dyn: null, arena: null, drawLayout: null,
    tsBegin, tsEnd, tsBoth: timestampWrites,
  };
  return sys;
}
