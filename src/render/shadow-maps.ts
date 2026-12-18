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
import { createBuffer, createTexture, replaceBuffer, textureBytes } from '../gpu/resources-webgpu.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { DrawResources, HookDrawStreams } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { DynamicSet, WebGpuDynamicStores } from './dynamic-draws.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import type { LightList } from './lights.ts';
import type { MeshArena } from './meshes.ts';
import type { QualityKnobs } from './quality.ts';
import type { ShadowPipelines } from './shadow-pipelines.ts';
import { createShadowViews, fitCasterLists, type ShadowFrame, VIEW_STRIDE, type ShadowViews } from './shadow-views.ts';

/** A view's uniform: viewProj, then the frame's time and the material stride for hooked casters (ShadowViews.animated; hooks.ts hookDepthWgsl). */
const VIEW_BYTES = HookShadowViewStruct.size;
import { cullChunks, type StaticWorld } from './static-world.ts';

export { SHADOW_CASCADE, SHADOW_DEFAULTS, SHADOW_POINT, SHADOW_SPOT } from './shadow-views.ts';

export interface ShadowSystem extends ShadowViews {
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
  timestampWrites: GPURenderPassTimestampWrites | undefined, frame: ShadowFrame | null,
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
    ...views,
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
  sys.hooks = {
    cullStatic: (v, local, lx, ly, lz, lr) => cullStaticChunks(sys, v, local, lx, ly, lz, lr),
    uploadOrder: (v, n) => {
      const base = v * sys.itemCapacity * 4;
      device.queue.writeBuffer(sys.orderBuffer!, base, sys.order.buffer, base, n * 4);
    },
    uploadViews: (first, end) => {
      const a = first * VIEW_STRIDE, bytes = (end - first) * VIEW_STRIDE;
      device.queue.writeBuffer(sys.viewBuffer!, a, sys.viewData.buffer, a, bytes);
    },
  };
  return sys;
}

/**
 * Connects the scene's static world and dynamic set (after they are built)
 * and sizes the per-view caster storage. Load time.
 */
export function bindShadowScene(
  sys: ShadowSystem, world: StaticWorld, dyn: DynamicSet<WebGpuDynamicStores>, arena: MeshArena<GPUBuffer>, materialBindGroups: GPUBindGroup[], drawLayout: GPUBindGroupLayout,
  hookStreams?: HookDrawStreams,
): void {
  sys.world = world; sys.dyn = dyn; sys.arena = arena; sys.drawLayout = drawLayout; sys.bounds = world.bounds;
  if (sys.viewCount === 0) return;
  dyn.trackMoves = true;
  sys.chunkList = new Int32Array(sys.viewCount * world.chunkCount);
  sys.chunkScratch = new Int32Array(world.chunkCount);
  for (let v = 0; v < sys.viewCount; v++) {
    sys.resources.push({
      pipelines: sys.pipelines!.depth, materialBindGroups, frameBindGroup: sys.slotGroups[v], drawBindGroup: null as unknown as GPUBindGroup,
      morphDrawBindGroup: null, geometry: arena.geometry, vertexBuffers: arena.vertexBuffers, indexBuffers: arena.indexBuffers,
      ...(hookStreams !== undefined ? { hookStreams } : {}),
    });
  }
  ensureCasterCapacity(sys);
}


/** Sizes per-view caster lists to the dynamic set and rebinds its buffers (load time, or the first frame after spawning grew them). */
function ensureCasterCapacity(sys: ShadowSystem): void {
  const dyn = sys.dyn!, V = sys.viewCount;
  if (fitCasterLists(sys)) {
    sys.orderBuffer = replaceBuffer(sys.device, sys.mem, sys.orderBuffer, 'shadow caster order', sys.order.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    sys.dynGroup = null;
  }
  const morph = dyn.stores.morph !== null ? dyn.stores.morph.store.buffer : null;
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
 * Per frame, before encoding: fits views, decides what each view needs,
 * culls casters and uploads view matrices and caster orders
 * (shadow-frame.ts prepareShadowViews). Writes the shadow fields of the frame
 * uniform `f`. `layers` are the scene's light-layer intensities;
 * `jointsDirty` is whether joints were written this frame. Allocation-free.
 */
export function prepareShadows(sys: ShadowSystem, lights: LightList, camera: Camera, layers: Float32Array, jointsDirty: boolean, f: Float32Array): void {
  if (sys.viewCount > 0) ensureCasterCapacity(sys);
  sys.frame?.prepareShadowViews(sys, lights, camera, layers, jointsDirty, f);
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
      encoder.copyBufferToBuffer(sys.viewBuffer!, v * VIEW_STRIDE, sys.currentBuffer!, 0, VIEW_BYTES);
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
    encoder.copyBufferToBuffer(sys.viewBuffer!, v * VIEW_STRIDE, sys.currentBuffer!, 0, VIEW_BYTES);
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
