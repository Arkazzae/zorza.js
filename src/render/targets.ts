// Size-dependent targets: MSAA colour + depth (transient: never stored, the
// tile GPU resolves on chip) and the resolved HDR scene colour the output
// pass reads. Recreated on resize only; nothing in bind group 0 depends on
// them, so static render bundles survive a resize.
//
// Dynamic resolution: targets are allocated once at canvas × maxScale and the
// scene is drawn into the top-left sub-rectangle [0, renderWidth) ×
// [0, renderHeight). Every pass that draws the scene calls setSceneViewport;
// every reader maps uvs with the post uniform's sceneUv scale and clamp.
// Changing the scale therefore allocates nothing and invalidates no bind group.
//
// Shared scene depth: when depthReadable, sceneDepthView is a single-sample
// depth32float view of the scene depth (the nearest MSAA depth sample, resolved by
// post-depth-pass.ts; the depth target itself without MSAA). It is valid for a
// frame only when sceneDepthValid is set (a consumer asked for it this frame).
//
// opaqueColor (docs/design/20-custom-shaders.md#frame-slots-and-split-main-pass): the resolved colour of part A of
// a split main pass, in the scene colour format at the allocated size with
// every mip level. The first frame that splits allocates it (ensureOpaqueColor);
// a resize reallocates it once it exists. Level 0 is part A's resolve target, or
// without MSAA the destination of the copy of the scene colour; the levels above
// it are filled on frames with visible rough glass.

import { mipCount, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createTexture, textureBytes } from '../gpu/resources-webgpu.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import type { GlassMipChain } from './glass-mip-pass.ts';
import { allocatedSize } from './post-dynres.ts';

export interface RenderTargets {
  /** Allocated size (canvas × maxScale, rounded up). */
  width: number;
  height: number;
  readonly sampleCount: number;
  readonly colorFormat: GPUTextureFormat;
  /** Largest render scale; the targets are allocated for it. */
  readonly maxScale: number;
  /**
   * Depth is created with TEXTURE_BINDING so post effects can read it: depth of field where the tier has it, and
   * temporal antialiasing, which turns it on (and the targets are made again) the first frame it runs.
   */
  depthReadable: boolean;
  /** Opt-in view history needs to copy the single-sample depth after resolving. */
  copyDepth?: boolean;
  /** The scene colour is created with COPY_SRC: a camera view copies it into its texture target (views-webgpu.ts). */
  readonly copySource: boolean;
  /**
   * A screen hook that reads depth draws with these targets (screen-depth-pass.ts): the scene colour is created with
   * COPY_SRC and screenCopy, which the hook pass reads while it writes the scene colour, is made beside it.
   */
  screenHook?: boolean;
  /** A pass chain copies the scene colour of these targets (screen-chain.ts), so it is created with COPY_SRC. */
  sceneCopy?: boolean;
  /** The copy of the scene colour a depth hook's pass reads (scene format, allocated size), while screenHook. */
  screenCopy?: GPUTexture | null;
  screenCopyView?: GPUTextureView | null;
  /** Canvas size the targets were allocated for. */
  canvasWidth: number;
  canvasHeight: number;
  /**
   * Asked for while a frame is encoded, which keeps them and their size: the next frame makes them again. A later view
   * of the same frame does not (`frame`, the last one drawn with them), as an earlier one has drawn into them.
   */
  remake: boolean;
  frame: number;
  /** The rendered sub-rectangle this frame (≤ width × height). */
  renderWidth: number;
  renderHeight: number;
  msaa: GPUTexture | null;
  msaaView: GPUTextureView | null;
  depth: GPUTexture | null;
  depthView: GPUTextureView | null;
  scene: GPUTexture | null;
  sceneView: GPUTextureView | null;
  /** Single-sample scene depth (shared resource; see the header). */
  sceneDepth: GPUTexture | null;
  sceneDepthView: GPUTextureView | null;
  sceneDepthValid: boolean;
  /** Valid depth rectangle. The upscaler can enlarge the colour rectangle later in this frame. */
  sceneDepthWidth: number;
  sceneDepthHeight: number;
  /** Part A's colour when the main pass splits (see the header); null until a frame splits. */
  opaqueColor: GPUTexture | null;
  /** Every level of opaqueColor: what group 3 binds. */
  opaqueColorView: GPUTextureView | null;
  /** Level 0 of opaqueColor: part A's resolve target, or the copy's destination without MSAA. */
  opaqueColorLevel0: GPUTextureView | null;
  /** Per-mip views and bindings, kept while this capture texture lives. */
  glassMips: GlassMipChain | null;
  /** Bytes of opaqueColor (0 until allocated; also counted in the engine's targetBytes). */
  opaqueColorBytes: number;
  /** msaa, depth, scene, resolved depth, opaque colour. */
  descs: (GPUTextureDescriptor | null)[];
}

export function createTargets(colorFormat: GPUTextureFormat, sampleCount: number, maxScale = 1, depthReadable = false, copySource = false): RenderTargets {
  return {
    width: 0, height: 0, sampleCount, colorFormat, maxScale: Math.min(1, Math.max(0.1, maxScale)), depthReadable, copySource,
    canvasWidth: 0, canvasHeight: 0, remake: false, frame: -1, renderWidth: 0, renderHeight: 0,
    msaa: null, msaaView: null, depth: null, depthView: null, scene: null, sceneView: null,
    sceneDepth: null, sceneDepthView: null, sceneDepthValid: false, sceneDepthWidth: 0, sceneDepthHeight: 0,
    opaqueColor: null, opaqueColorView: null, opaqueColorLevel0: null, glassMips: null, opaqueColorBytes: 0, descs: [null, null, null, null, null],
  };
}

export { allocatedSize };

/**
 * The scene depth target's descriptor: the one place its format and usage are decided, for these targets
 * (resizeTargets) and for the depth a frame drawn straight into the canvas makes while it cannot draw with theirs
 * (direct-pass.ts resizeDirectPass), so the two ways' depth is always the same kind of texture and either can take
 * the other's place. Readable (TEXTURE_BINDING) when `t.depthReadable`. Resize time only.
 */
export function depthTargetDesc(t: RenderTargets, width: number, height: number, label = 'depth'): GPUTextureDescriptor {
  return {
    label, size: [width, height], format: DEPTH_FORMAT, sampleCount: t.sampleCount,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | (t.depthReadable ? GPUTextureUsage.TEXTURE_BINDING : 0)
      | ((t.depthReadable || t.copyDepth) && t.sampleCount === 1 ? GPUTextureUsage.COPY_SRC : 0),
  };
}

export function resizeTargets(device: GPUDevice, mem: GpuMemory, t: RenderTargets, canvasWidth: number, canvasHeight: number): void {
  canvasWidth = Math.max(1, canvasWidth | 0); canvasHeight = Math.max(1, canvasHeight | 0);
  if (canvasWidth === t.canvasWidth && canvasHeight === t.canvasHeight) return;
  const hadResolvedDepth = t.sceneDepth !== null && t.sceneDepth !== t.depth;
  const hadOpaqueColor = t.opaqueColor !== null;
  releaseTexture(mem, t.msaa);
  releaseTexture(mem, t.depth);
  releaseTexture(mem, t.scene);
  if (hadResolvedDepth) releaseTexture(mem, t.sceneDepth);
  releaseTexture(mem, t.opaqueColor);
  releaseTexture(mem, t.screenCopy ?? null);
  t.screenCopy = null; t.screenCopyView = null;
  t.sceneDepth = null; t.sceneDepthView = null; t.sceneDepthValid = false;
  t.opaqueColor = null; t.opaqueColorView = null; t.opaqueColorLevel0 = null; t.glassMips = null; t.opaqueColorBytes = 0;
  t.canvasWidth = canvasWidth; t.canvasHeight = canvasHeight; t.remake = false;
  const width = allocatedSize(canvasWidth, t.maxScale), height = allocatedSize(canvasHeight, t.maxScale);
  t.width = width; t.height = height;
  t.renderWidth = Math.min(t.renderWidth || width, width); t.renderHeight = Math.min(t.renderHeight || height, height);
  const msaa = t.sampleCount > 1;
  // Without MSAA a split main pass copies part A's colour into opaqueColor (a pass cannot sample what it draws into).
  const sceneDesc: GPUTextureDescriptor = {
    label: 'scene colour', size: [width, height], format: t.colorFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | (msaa && !t.copySource && !t.screenHook && !t.sceneCopy ? 0 : GPUTextureUsage.COPY_SRC),
  };
  const depthDesc = depthTargetDesc(t, width, height);
  const msaaDesc: GPUTextureDescriptor | null = msaa ? {
    label: 'scene colour msaa', size: [width, height], format: t.colorFormat, sampleCount: t.sampleCount,
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  } : null;
  t.scene = createTexture(device, mem, sceneDesc, true);
  t.sceneView = t.scene.createView();
  t.depth = createTexture(device, mem, depthDesc, true);
  t.depthView = t.depth.createView();
  t.msaa = msaaDesc ? createTexture(device, mem, msaaDesc, true) : null;
  t.msaaView = t.msaa ? t.msaa.createView() : null;
  if (t.screenHook) {
    t.screenCopy = createTexture(device, mem, {
      label: 'screen hook copy', size: [width, height], format: t.colorFormat, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    }, true);
    t.screenCopyView = t.screenCopy.createView();
  }
  t.descs = [msaaDesc, depthDesc, sceneDesc, null, null];
  if (hadResolvedDepth || (!msaa && t.depthReadable)) ensureSceneDepth(device, mem, t);
  if (hadOpaqueColor) ensureOpaqueColor(device, mem, t);
}

/** Sets the rendered sub-rectangle, clamped to the allocation. Allocation-free. */
export function setRenderSize(t: RenderTargets, width: number, height: number): void {
  t.renderWidth = Math.min(t.width, Math.max(1, width | 0));
  t.renderHeight = Math.min(t.height, Math.max(1, height | 0));
}

/** Restricts drawing to the rendered sub-rectangle. Call right after beginRenderPass for scene-space passes. */
export function setSceneViewport(pass: GPURenderPassEncoder, t: RenderTargets): void {
  pass.setViewport(0, 0, t.renderWidth, t.renderHeight, 0, 1);
  pass.setScissorRect(0, 0, t.renderWidth, t.renderHeight);
}

/**
 * Makes sceneDepth/sceneDepthView exist (allocating the single-sample copy for MSAA). Returns
 * false when the depth target was not created readable. Enable/resize time only.
 */
export function ensureSceneDepth(device: GPUDevice, mem: GpuMemory, t: RenderTargets): boolean {
  if (!t.depthReadable || !t.depth) return false;
  if (t.sceneDepth) return true;
  if (t.sampleCount === 1) {
    t.sceneDepth = t.depth; t.sceneDepthView = t.depthView;
    return true;
  }
  const desc: GPUTextureDescriptor = {
    label: 'scene depth (resolved)', size: [t.width, t.height], format: DEPTH_FORMAT,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | (t.copyDepth ? GPUTextureUsage.COPY_SRC : 0),
  };
  t.sceneDepth = createTexture(device, mem, desc, true);
  t.sceneDepthView = t.sceneDepth.createView();
  t.descs[3] = desc;
  return true;
}

/**
 * Makes opaqueColor exist at the allocated size, in the scene colour format, with every mip level
 * (ARCHITECTURE §20, The engine's glass: 11 MB at 1920×1080 in rg11b10ufloat). Returns true when it
 * was allocated now (the caller rebinds what reads it). The first frame that splits the main pass,
 * and resize; never otherwise.
 */
export function ensureOpaqueColor(device: GPUDevice, mem: GpuMemory, t: RenderTargets): boolean {
  if (t.opaqueColor !== null || t.width === 0) return false;
  const desc: GPUTextureDescriptor = {
    label: 'opaque colour', size: [t.width, t.height], format: t.colorFormat, mipLevelCount: mipCount(t.width, t.height),
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  };
  t.opaqueColor = createTexture(device, mem, desc, true);
  t.opaqueColorView = t.opaqueColor.createView({ label: 'opaque colour' });
  t.opaqueColorLevel0 = t.opaqueColor.createView({ label: 'opaque colour level 0', baseMipLevel: 0, mipLevelCount: 1 });
  t.opaqueColorBytes = textureBytes(desc);
  t.descs[4] = desc;
  return true;
}
