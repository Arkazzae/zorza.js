import type { DrawTargets } from './draw-list.ts';
// Main scene pass: opaque + mask (visible static chunks' bundles, then dynamic
// draws), then blend (visible chunks' blend bundles far to near, then
// back-to-front dynamic draws), all in one MSAA pass that resolves into the
// HDR scene colour. The descriptor is built once; only views change on resize.
//
// The split (docs/design/20-custom-shaders.md#frame-slots-and-split-main-pass; knobs.opaqueColor 'exact') separates
// opaque draws from glass, blended items and readers of the opaque depth.
// Part A stores scene colour and depth. When opaque colour is requested, it
// also resolves into opaqueColor under MSAA or copies there after part A
// without MSAA. The depth resolve runs between the passes for a depth reader.
// Part B loads colour and depth, binds opaqueColor when captured, then draws
// glass and blended items before resolving the complete scene colour.
//
// A scene's points and lines (line-pass.ts) draw after the solids and before the blended items: in the one pass, or
// the opaque sets at the end of part A (so the glass shows them) and the translucent ones in part B after the glass.

import type { SceneDepth } from './scene-depth.ts';
import { DEFAULT_CLEAR_COLOR } from './content-defaults.ts';
import { setSceneViewport, ensureOpaqueColor, ensureSceneDepth, type RenderTargets } from './targets.ts';
import type { DrawResources } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import type { StaticWorld } from './static-world.ts';
import { bindGroupLayout, type PipelineCache } from '../gpu/pipeline-cache.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { layoutEntries, TARGETS_GROUP } from './bindings.ts';
import { bindDepthResolve, executeDepthResolve, type DepthResolvePass } from './post-depth-pass.ts';
import { PASS_GLASS, type PostChain } from './post-chain.ts';
import type { QualityKnobs } from './quality.ts';
import type { GpuVolumes } from './volume-pass.ts';
import { bindGlassMipChain, executeGlassMipChain, type GlassMipChain, type GlassMipPipeline } from './glass-mip-pass.ts';
import type { LineRenderer } from './line-pass.ts';
import type { WebGpuWater } from './water-webgpu.ts';

// The request is the renderers' shared record (environment.ts, which WebGL 2 code may import).
export { createSplitRequest, type SplitRequest } from './environment.ts';
import type { SplitRequest } from './environment.ts';

/**
 * What the main pass draws after the blended items, in the one pass or at the end of part B (ARCHITECTURE §18:
 * particles, src/fx). It sets every state it draws with. `depth`: part A's depth was made single-sampled this frame
 * (targets.sceneDepthView), so a reader of it may draw.
 */
export interface LateDraws {
  encode(p: GPURenderPassEncoder, t: RenderTargets, depth: boolean): void;
}

export interface ForwardPass {
  /** The one main pass of a frame that does not split; the renderer sets its depth store from the scene depth's readers. */
  readonly color: GPURenderPassColorAttachment;
  readonly depth: GPURenderPassDepthStencilAttachment;
  readonly desc: GPURenderPassDescriptor;
  /** Part A clears and stores colour and depth; MSAA resolves into opaqueColor when requested. */
  readonly colorA: GPURenderPassColorAttachment;
  readonly depthA: GPURenderPassDepthStencilAttachment;
  readonly descA: GPURenderPassDescriptor;
  /** Part B: loads them and resolves into the scene colour; keeps its depth when the scene depth is read. */
  readonly colorB: GPURenderPassColorAttachment;
  readonly depthB: GPURenderPassDepthStencilAttachment;
  readonly descB: GPURenderPassDescriptor;
  /** Without MSAA: part A's colour into opaqueColor, the rendered sub-rectangle. */
  readonly copySrc: GPUTexelCopyTextureInfo;
  readonly copyDst: GPUTexelCopyTextureInfo;
  readonly copySize: GPUExtent3DDict;
  /**
   * Bundle arrays of 1, 2, 4, … entries (index k holds 2^k): n visible chunk bundles run in as many
   * executeBundles calls as n has set bits, without allocating an array per frame.
   */
  readonly batches: GPURenderBundle[][];
  /** The bundles to run this frame, in order (scratch, grown at resize-free points: scene build). */
  pending: GPURenderBundle[];
  /** A camera view's post chain, which its split belongs to; unset for the canvas, whose chain is the renderer's. */
  post?: PostChain;
  /** This frame (prepareSplit): the main pass splits; part A's depth is made for part B; blended items are skipped. */
  split: boolean;
  captureOpaque: boolean;
  opaqueDepth: boolean;
  /** The frame builds mips only when it draws rough glass. */
  glassMips: GlassMipChain | null;
  skipBlended: boolean;
  /** Timer bits of this frame's split (PASS_GLASS on frames that split). */
  timerMask: number;
  /** Group 3: its layout and sampler (made by the first frame that splits), its bind group and the view it binds. */
  targetsLayout: GPUBindGroupLayout | null;
  targetsSampler: GPUSampler | null;
  targetsGroup: GPUBindGroup | null;
  drawTargets: DrawTargets;
  targetsView: GPUTextureView | null;
  /** The depth resolve run between the parts (the post chain's), on frames with opaqueDepth. */
  depthResolve: DepthResolvePass | null;
  /** What the output pass reads in place of the scene colour (SplitRequest.show), else null. */
  shown: GPUTextureView | null;
  /** Drawn after the blended items this frame (the scene's particles), set by the renderer; null: nothing. */
  late: LateDraws | null;
  /** The scene's waters (zorzajs/water), which draw between the parts of a split frame, else null. */
  water?: WebGpuWater | null;
  /** Set on a frame that draws a hook reading the scene depth, which then splits (scene-depth.ts). */
  reader?: SceneDepth | undefined;
  volumes: GpuVolumes | null;
  /**
   * The volume pass's temporal input, set with `volumes`: -1 on a frame without the temporal resolve (a camera
   * view's, whose renderer has a post chain of its own), else the TAA history frames (0: history starts afresh).
   */
  volumeHistoryFrames: number;
  /** Where the volume pass makes its targets for this pass's targets: a camera view's list scope, null for the canvas. */
  volumeMemory: GpuMemory | null;
  /** The visibility mask of the view being drawn (LineSetOptions.mask), signed; every bit (-1) without views. */
  lineMask: number;
  /** The scene's points and lines (SceneOptions.lines), set by the renderer each frame; null: none. */
  lines: LineRenderer | null;
  /** The line draws the last executeForwardPass encoded. */
  lineDraws: number;
}

/** `clearAlpha`: 0 for a transparent canvas, whose scene starts uncovered. */
export function initForwardPass(timestampWrites: GPURenderPassTimestampWrites | undefined, clearAlpha = 1): ForwardPass {
  const clearValue: GPUColorDict = { r: DEFAULT_CLEAR_COLOR[0], g: DEFAULT_CLEAR_COLOR[1], b: DEFAULT_CLEAR_COLOR[2], a: clearAlpha };
  const color: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView,
    resolveTarget: undefined,
    clearValue,
    loadOp: 'clear',
    storeOp: 'store',
  };
  const depth: GPURenderPassDepthStencilAttachment = {
    view: undefined as unknown as GPUTextureView,
    depthClearValue: 0,
    depthLoadOp: 'clear',
    depthStoreOp: 'discard',
  };
  const desc: GPURenderPassDescriptor = { label: 'forward', colorAttachments: [color], depthStencilAttachment: depth };
  if (timestampWrites) desc.timestampWrites = timestampWrites;
  // Part A shares the clear colour record, so setClearColor writes both.
  const colorA: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, resolveTarget: undefined, clearValue, loadOp: 'clear', storeOp: 'store' };
  const depthA: GPURenderPassDepthStencilAttachment = { view: undefined as unknown as GPUTextureView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' };
  const colorB: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, resolveTarget: undefined, loadOp: 'load', storeOp: 'store' };
  const depthB: GPURenderPassDepthStencilAttachment = { view: undefined as unknown as GPUTextureView, depthLoadOp: 'load', depthStoreOp: 'discard' };
  const descA: GPURenderPassDescriptor = { label: 'forward A', colorAttachments: [colorA], depthStencilAttachment: depthA };
  const descB: GPURenderPassDescriptor = { label: 'forward B', colorAttachments: [colorB], depthStencilAttachment: depthB };
  if (timestampWrites) {
    // Slot 0 spans part A's beginning to part B's end, as it spans the one pass; slot PASS_GLASS the gap between them.
    const q = timestampWrites.querySet;
    descA.timestampWrites = { querySet: q, beginningOfPassWriteIndex: timestampWrites.beginningOfPassWriteIndex, endOfPassWriteIndex: PASS_GLASS * 2 };
    descB.timestampWrites = { querySet: q, beginningOfPassWriteIndex: PASS_GLASS * 2 + 1, endOfPassWriteIndex: timestampWrites.endOfPassWriteIndex };
  }
  return {
    color, depth, desc, colorA, depthA, descA, colorB, depthB, descB,
    copySrc: { texture: undefined as unknown as GPUTexture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    copyDst: { texture: undefined as unknown as GPUTexture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    copySize: { width: 1, height: 1, depthOrArrayLayers: 1 },
    batches: [], pending: [],
    split: false, captureOpaque: false, opaqueDepth: false, glassMips: null, skipBlended: false, timerMask: 0,
    targetsLayout: null, targetsSampler: null, targetsGroup: null, drawTargets: { opaque: null, glass: null, fade: null }, targetsView: null, depthResolve: null, shown: null, late: null,
    lines: null, lineMask: -1, volumes: null, volumeHistoryFrames: -1, volumeMemory: null, lineDraws: 0,
  };
}

/**
 * Sizes the bundle batches for a world of `chunks` chunks (scene build). `filler` fills the slots
 * so the arrays hold only bundles from the start.
 */
export function prepareBundleBatches(pass: ForwardPass, chunks: number, filler: GPURenderBundle): void {
  while (pass.pending.length < chunks) pass.pending.push(filler);
  for (let k = pass.batches.length; (1 << k) <= chunks; k++) pass.batches.push(new Array<GPURenderBundle>(1 << k).fill(filler));
}

/**
 * Drops the bundles the batch arrays still hold (fillers and last frame's), so a released scene's
 * bundles are not reachable from the pass. The arrays keep their lengths: every frame writes the
 * entries it will execute with the active scene's bundles.
 */
export function releaseBundleBatches(pass: ForwardPass): void {
  const none = null as unknown as GPURenderBundle;
  pass.pending.fill(none);
  for (const batch of pass.batches) batch.fill(none);
}

/** Runs pending[0, n) in order, in one executeBundles call per set bit of n. Allocation-free. */
export function executeBatched(p: GPURenderPassEncoder, pass: ForwardPass, n: number): void {
  let at = 0;
  for (let k = pass.batches.length - 1; k >= 0; k--) {
    const size = 1 << k;
    if ((n & size) === 0) continue;
    const list = pass.batches[k];
    for (let j = 0; j < size; j++) list[j] = pass.pending[at++];
    p.executeBundles(list);
  }
}

export function resizeForwardPass(pass: ForwardPass, t: RenderTargets): void {
  if (t.msaaView) {
    pass.color.view = t.msaaView;
    pass.color.resolveTarget = t.sceneView!;
    // MSAA samples only live in tile memory; only the resolve is written out.
    pass.color.storeOp = 'discard';
  } else {
    pass.color.view = t.sceneView!;
    pass.color.resolveTarget = undefined;
    pass.color.storeOp = 'store';
  }
  pass.depth.view = t.depthView!;
}

/**
 * Per frame, after preparePost (which sets the render size and whether the scene depth is read) and
 * before the output pass is rebound: decides whether this frame splits the main pass and points the
 * two parts at the targets. The first opaque colour capture allocates opaqueColor and makes group 3;
 * a resize remakes allocated targets. A steady frame allocates nothing. A change of
 * what the output pass reads sets post.outputDirty. Never splits under knobs.opaqueColor 'previous'. `readerDepth`: an
 * item in view this frame reads part A's depth (a soft particle, ARCHITECTURE §18), as SplitRequest.depth asks.
 * `overVolume`: something may draw over the volumes this frame (part B's items or a coverage reader). Without it the
 * volumes do not split the pass: they composite onto the resolved colour after it (volume-pass.ts draw), as one
 * fragment blended over every sample and then resolved equals that fragment blended over the resolve. `picture`: a
 * screen pass reads the opaque picture (input 'beforeVolumes'), so it is captured.
 */
export function prepareSplit(
  device: GPUDevice, cache: PipelineCache, mem: GpuMemory, pass: ForwardPass, t: RenderTargets, post: PostChain,
  req: SplitRequest, knobs: QualityKnobs, readerDepth = false, glassInView = false, glassMipPipeline: GlassMipPipeline | null = null,
  overVolume = true, picture = false,
): void {
  const wantsDepth = req.depth || readerDepth || !!pass.reader;
  // Soft particles sample part A's depth. Only a colour reader or an explicit split request needs its colour resolve.
  const capture = req.force || req.depth || req.show || picture || (glassInView && !req.skipBlended);
  const split = !!pass.reader || knobs.opaqueColor === 'exact' && (capture || readerDepth || (pass.volumes !== null && overVolume));
  pass.split = split;
  pass.captureOpaque = split && capture;
  pass.skipBlended = req.skipBlended;
  pass.timerMask = 0;
  pass.opaqueDepth = false;
  pass.glassMips = null;
  let shown: GPUTextureView | null = null;
  if (split) {
    if (capture) ensureOpaqueColor(device, mem, t);
    if (capture && pass.targetsView !== t.opaqueColorView) {
      pass.targetsLayout ??= bindGroupLayout(cache, 'forward.targets', layoutEntries(TARGETS_GROUP));
      pass.targetsSampler ??= device.createSampler({
        label: 'opaque colour', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
        magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
      });
      pass.targetsGroup = device.createBindGroup({
        label: 'forward.targets', layout: pass.targetsLayout,
        entries: [{ binding: 0, resource: t.opaqueColorView! }, { binding: 1, resource: pass.targetsSampler }],
      });
      pass.targetsView = t.opaqueColorView;
    }
    if (glassMipPipeline !== null && !req.skipBlended) {
      t.glassMips ??= bindGlassMipChain(device, glassMipPipeline, t.opaqueColor!, t.opaqueColorLevel0!, pass.targetsSampler!, post.buffer);
      pass.glassMips = t.glassMips;
    }
    const a = pass.colorA, b = pass.colorB;
    if (t.msaaView) {
      // Part A keeps its samples for part B and resolves the opaque picture; part B resolves the frame.
      a.view = t.msaaView; a.resolveTarget = capture ? t.opaqueColorLevel0! : undefined;
      b.view = t.msaaView; b.resolveTarget = t.sceneView!; b.storeOp = 'discard';
    } else {
      a.view = t.sceneView!; a.resolveTarget = undefined;
      b.view = t.sceneView!; b.resolveTarget = undefined; b.storeOp = 'store';
      pass.copySrc.texture = t.scene!;
      if (capture) pass.copyDst.texture = t.opaqueColor!;
      pass.copySize.width = t.renderWidth; pass.copySize.height = t.renderHeight;
    }
    pass.depthA.view = t.depthView!;
    pass.depthB.view = t.depthView!;
    pass.depthB.depthStoreOp = post.needsDepth ? 'store' : 'discard';
    // Part A's depth for a part-B reader, where the tier has scene depth: under MSAA the nearest-sample
    // resolve into the shared scene depth (post-depth-pass.ts), which depth of field resolves again after part B.
    if (wantsDepth && t.depthReadable && t.sampleCount > 1 && post.depth !== null) {
      ensureSceneDepth(device, mem, t);
      bindDepthResolve(device, post.depth, t);
      pass.depthResolve = post.depth;
      pass.opaqueDepth = true;
    }
    pass.timerMask = 1 << PASS_GLASS;
    if (req.show) shown = t.opaqueColorLevel0;
  }
  if (shown !== pass.shown) {
    pass.shown = shown;
    post.outputDirty = true;
  }
}

/** Visible static chunks for this frame (filled by the renderer's cull step). */
export interface ChunkVisibility {
  readonly visible: Int32Array;
  visibleCount: number;
  /** Visible chunks with blended draws, far to near. */
  readonly blend: Int32Array;
  blendCount: number;
}

/** Sets the colour the scene target is cleared to (allocation-free: the descriptor's own record is written). */
export function setClearColor(pass: ForwardPass, rgb: ArrayLike<number> | null): void {
  const r = rgb ? rgb[0] : 0, g = rgb ? rgb[1] : 0, b = rgb ? rgb[2] : 0;
  const c = pass.color.clearValue as GPUColorDict;
  // Rewriting an unchanged fractional channel in this WebGPU record can box a number per view on V8,
  // even when the caller has inlined this setter.
  if (c.r !== r) c.r = r;
  if (c.g !== g) c.g = g;
  if (c.b !== b) c.b = b;
}

/** Returns the dynamic triangles drawn (static ones are counted from the visible chunks). */
export function executeForwardPass(
  pass: ForwardPass, encoder: GPUCommandEncoder, world: StaticWorld, vis: ChunkVisibility, dyn: DynamicSet, dynResources: DrawResources,
  t: RenderTargets,
): number {
  pass.lineDraws = 0;
  if (pass.split) return executeSplit(pass, encoder, world, vis, dyn, dynResources, t);
  const p = encoder.beginRenderPass(pass.desc);
  setSceneViewport(p, t); // dynamic resolution: draw into the rendered sub-rectangle (targets.ts)
  let triangles = encodeSolids(p, pass, world, vis, dyn, dynResources, pass.skipBlended ? dyn.glassStart : dyn.opaqueEnd);
  // Translucent sets are blended items: a frame that skips those skips them.
  if (pass.lines !== null) pass.lineDraws += pass.lines.ops.encodeLines(pass.lines, p, pass.skipBlended ? 'opaque' : 'all', pass.lineMask);
  if (!pass.skipBlended) {
    const pending = pass.pending;
    for (let i = 0; i < vis.blendCount; i++) pending[i] = world.blendBundles[vis.blend[i]]![0];
    executeBatched(p, pass, vis.blendCount);
    triangles += encodeDraws(p, dyn.list, dyn.opaqueEnd, dyn.list.count, dynResources);
    if (pass.late !== null) pass.late.encode(p, t, false);
  }
  if (pass.lines !== null) pass.lineDraws += pass.lines.ops.encodeTopLines(pass.lines, p, t, pass.lineMask, pass.skipBlended);
  p.end();
  pass.volumes?.draw(encoder, t, false, pass.volumeHistoryFrames, pass.volumeMemory);
  return triangles;
}

/**
 * Opaque and mask: the visible chunks' bundles, then the dynamic solids up to draw `end`: all of them in the one pass
 * (DynamicSet.opaqueEnd), those before the glass in part A (DynamicSet.glassStart).
 */
function encodeSolids(
  p: GPURenderPassEncoder, pass: ForwardPass, world: StaticWorld, vis: ChunkVisibility, dyn: DynamicSet, dynResources: DrawResources, end: number,
): number {
  const pending = pass.pending;
  let n = 0;
  for (let i = 0; i < vis.visibleCount; i++) {
    const bundles = world.opaqueBundles[vis.visible[i]];
    if (bundles !== null) pending[n++] = bundles[0];
  }
  executeBatched(p, pass, n);
  // The background, at the far depth, writes none: the dynamic solids drawn after it cover it.
  dyn.sky?.encode!(p);
  return encodeDraws(p, dyn.list, 0, end, dynResources);
}

/** Part A, what lies between the parts, part B (see the header). Allocation-free. */
function executeSplit(
  pass: ForwardPass, encoder: GPUCommandEncoder, world: StaticWorld, vis: ChunkVisibility, dyn: DynamicSet, dynResources: DrawResources,
  t: RenderTargets,
): number {
  const a = encoder.beginRenderPass(pass.descA);
  setSceneViewport(a, t);
  // Part A ends where the glass begins: the glass reads opaqueColor, which part A makes.
  let triangles = encodeSolids(a, pass, world, vis, dyn, dynResources, dyn.glassStart);
  if (pass.lines !== null) pass.lineDraws += pass.lines.ops.encodeLines(pass.lines, a, 'opaque', pass.lineMask);
  a.end();
  if (pass.captureOpaque && t.sampleCount === 1) encoder.copyTextureToTexture(pass.copySrc, pass.copyDst, pass.copySize);
  if (pass.glassMips !== null) executeGlassMipChain(pass.glassMips, encoder);
  if (pass.opaqueDepth) {
    const resolve = pass.depthResolve!;
    resolve.desc.timestampWrites = undefined; // timed with the gap (PASS_GLASS); the post chain times its own run
    executeDepthResolve(resolve, encoder, t);
  }
  pass.water?.encode(encoder, pass, t, dyn);
  pass.volumes?.draw(encoder, t, true, pass.volumeHistoryFrames, pass.volumeMemory);
  pass.reader?.encode(encoder, t, pass);
  const b = encoder.beginRenderPass(pass.descB);
  setSceneViewport(b, t);
  const bindings = pass.drawTargets;
  bindings.opaque = pass.captureOpaque ? pass.targetsGroup : null;
  bindings.glass = pass.captureOpaque ? pass.volumes?.glassGroup?.(pass.targetsView!, pass.targetsSampler!) ?? null : null;
  bindings.fade = pass.volumes?.fadeGroup?.() ?? null;
  const group = bindings.glass ?? bindings.opaque;
  if (group !== null) b.setBindGroup(3, group);
  if (!pass.skipBlended) {
    // The glass first: solids that read opaqueColor and write depth, so a blended item behind a pane is hidden.
    triangles += encodeDraws(b, dyn.list, dyn.glassStart, dyn.opaqueEnd, dynResources, bindings);
    if (pass.lines !== null) pass.lineDraws += pass.lines.ops.encodeLines(pass.lines, b, 'translucent', pass.lineMask);
    const pending = pass.pending;
    for (let i = 0; i < vis.blendCount; i++) pending[i] = world.blendBundles[vis.blend[i]]![0];
    executeBatched(b, pass, vis.blendCount);
    // Executing bundles clears the pass's bindings.
    if (vis.blendCount > 0 && group !== null) b.setBindGroup(3, group);
    triangles += encodeDraws(b, dyn.list, dyn.opaqueEnd, dyn.list.count, dynResources, bindings);
    if (pass.late !== null) pass.late.encode(b, t, pass.opaqueDepth);
  }
  if (pass.lines !== null) pass.lineDraws += pass.lines.ops.encodeTopLines(pass.lines, b, t, pass.lineMask, pass.skipBlended);
  b.end();
  return triangles;
}
