// WebGPU work for scenes with shadow-casting lights. The renderer requests this
// module alongside texture uploads, with the shared camera fitting and culling.
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture, replaceBuffer, textureBytes } from '../gpu/resources-webgpu.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { HookDrawStreams } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { DynamicSet, WebGpuDynamicStores } from './dynamic-draws.ts';
import type { LightList } from './lights.ts';
import type { MeshArena } from './meshes.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import { HookShadowViewStruct } from './material-layout.ts';
import type { ShadowPipelines } from './shadow-pipelines.ts';
import type { ShadowSystem } from './shadow-maps.ts';
import { VIEW_STRIDE } from './shadow-views.ts';
import { fitCasterLists } from './shadow-frame.ts';
import { cullChunks, type StaticWorld } from './static-world.ts';

export * from './shadow-frame.ts';

/** A view's uniform: viewProj, then the frame's time and the material stride for hooked casters (ShadowViews.animated; hooks.ts hookDepthWgsl). */
const VIEW_BYTES = HookShadowViewStruct.size;

/** Allocate the live depth atlas, its static cache and the bind groups for their views. */
export function createShadowResources(
  device: GPUDevice, mem: GpuMemory, pipelines: ShadowPipelines, V: number, pages: number, pageSize: number,
  timestampWrites: GPURenderPassTimestampWrites | undefined,
) {
  const liveAttach: GPURenderPassDepthStencilAttachment[] = [], liveDesc: GPURenderPassDescriptor[] = [];
  const copyFrom: GPUTexelCopyTextureInfo[] = [], copyTo: GPUTexelCopyTextureInfo[] = [];
  const cacheAttach: GPURenderPassDepthStencilAttachment[] = [], cacheDesc: GPURenderPassDescriptor[] = [];
  const slotGroups: GPUBindGroup[] = [];
  const desc: GPUTextureDescriptor = {
    label: 'shadow atlas', size: [pageSize, pageSize, pages], format: DEPTH_FORMAT,
    // Cache pages are copied into live pages; tools also read pages back (debug views).
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
  };
  const live = createTexture(device, mem, desc, true);
  const cache = createTexture(device, mem, { ...desc, label: 'shadow atlas (static cache)' }, true);
  const bytes = textureBytes(desc) * 2;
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
  const viewBuffer = createBuffer(device, mem, 'shadow views', V * VIEW_STRIDE, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const currentBuffer = createBuffer(device, mem, 'shadow current view', VIEW_STRIDE, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const currentGroup = device.createBindGroup({ label: 'shadow.current', layout: pipelines.viewLayout, entries: [{ binding: 0, resource: { buffer: currentBuffer, size: VIEW_BYTES } }] });
  for (let v = 0; v < V; v++) {
    slotGroups.push(device.createBindGroup({ label: `shadow.view${v}`, layout: pipelines.viewLayout, entries: [{ binding: 0, resource: { buffer: viewBuffer, offset: v * VIEW_STRIDE, size: VIEW_BYTES } }] }));
  }
  let tsBegin: GPURenderPassTimestampWrites | undefined, tsEnd: GPURenderPassTimestampWrites | undefined;
  if (timestampWrites) {
    tsBegin = { querySet: timestampWrites.querySet, beginningOfPassWriteIndex: timestampWrites.beginningOfPassWriteIndex };
    tsEnd = { querySet: timestampWrites.querySet, endOfPassWriteIndex: timestampWrites.endOfPassWriteIndex };
  }
  return {
    atlasView: live.createView({ dimension: '2d-array' }), live, cache, bytes,
    viewBuffer, currentBuffer, currentGroup, slotGroups, copyFrom, copyTo,
    liveAttach, liveDesc, cacheAttach, cacheDesc, tsBegin, tsEnd,
  };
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
  const device = sys.device;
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
 * [jointFirst, jointEnd) are the joints written this frame. Allocation-free.
 */
export function prepareShadows(sys: ShadowSystem, lights: LightList, camera: Camera, layers: Float32Array, jointFirst: number, jointEnd: number, f: Float32Array): void {
  if (sys.viewCount > 0) ensureCasterCapacity(sys);
  sys.frame?.prepareShadowViews(sys, lights, camera, layers, jointFirst, jointEnd, f);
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
      // The copy took an unseen view's casters off its tile. They go back only for the other cameras of a view list.
      if (sys.away[v] > sys.others) { sys.liveValid[v] = 0; continue; }
      setTile(pass, sys, v);
      encodeDraws(pass, sys.lists[v], 0, sys.lists[v].count, sys.resources[v]);
      sys.draws += sys.lists[v].count;
    }
    pass.end();
  }
  sys.passes = index;
  return index;
}
