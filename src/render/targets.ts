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

import { createTexture, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';

export interface RenderTargets {
  /** Allocated size (canvas × maxScale, rounded up). */
  width: number;
  height: number;
  readonly sampleCount: number;
  readonly colorFormat: GPUTextureFormat;
  /** Largest render scale; the targets are allocated for it. */
  readonly maxScale: number;
  /** Depth is created with TEXTURE_BINDING so post effects can read it. */
  readonly depthReadable: boolean;
  /** Canvas size the targets were allocated for. */
  canvasWidth: number;
  canvasHeight: number;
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
  /** msaa, depth, scene, resolved depth. */
  descs: (GPUTextureDescriptor | null)[];
}

export function createTargets(colorFormat: GPUTextureFormat, sampleCount: number, maxScale = 1, depthReadable = false): RenderTargets {
  return {
    width: 0, height: 0, sampleCount, colorFormat, maxScale: Math.min(1, Math.max(0.1, maxScale)), depthReadable,
    canvasWidth: 0, canvasHeight: 0, renderWidth: 0, renderHeight: 0,
    msaa: null, msaaView: null, depth: null, depthView: null, scene: null, sceneView: null,
    sceneDepth: null, sceneDepthView: null, sceneDepthValid: false, descs: [null, null, null, null],
  };
}

/** Allocated size for a canvas: canvas × maxScale, rounded up, at least 1. */
export function allocatedSize(canvas: number, maxScale: number): number {
  return Math.max(1, Math.ceil(canvas * maxScale - 1e-6));
}

export function resizeTargets(device: GPUDevice, mem: GpuMemory, t: RenderTargets, canvasWidth: number, canvasHeight: number): void {
  canvasWidth = Math.max(1, canvasWidth | 0); canvasHeight = Math.max(1, canvasHeight | 0);
  if (canvasWidth === t.canvasWidth && canvasHeight === t.canvasHeight) return;
  const hadResolvedDepth = t.sceneDepth !== null && t.sceneDepth !== t.depth;
  releaseTexture(mem, t.msaa, t.descs[0], true);
  releaseTexture(mem, t.depth, t.descs[1], true);
  releaseTexture(mem, t.scene, t.descs[2], true);
  if (hadResolvedDepth) releaseTexture(mem, t.sceneDepth, t.descs[3], true);
  t.sceneDepth = null; t.sceneDepthView = null; t.sceneDepthValid = false;
  t.canvasWidth = canvasWidth; t.canvasHeight = canvasHeight;
  const width = allocatedSize(canvasWidth, t.maxScale), height = allocatedSize(canvasHeight, t.maxScale);
  t.width = width; t.height = height;
  t.renderWidth = Math.min(t.renderWidth || width, width); t.renderHeight = Math.min(t.renderHeight || height, height);
  const msaa = t.sampleCount > 1;
  const sceneDesc: GPUTextureDescriptor = {
    label: 'scene colour', size: [width, height], format: t.colorFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  };
  const depthDesc: GPUTextureDescriptor = {
    label: 'depth', size: [width, height], format: DEPTH_FORMAT, sampleCount: t.sampleCount,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | (t.depthReadable ? GPUTextureUsage.TEXTURE_BINDING : 0),
  };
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
  t.descs = [msaaDesc, depthDesc, sceneDesc, null];
  if (hadResolvedDepth || (!msaa && t.depthReadable)) ensureSceneDepth(device, mem, t);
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
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  };
  t.sceneDepth = createTexture(device, mem, desc, true);
  t.sceneDepthView = t.sceneDepth.createView();
  t.descs[3] = desc;
  return true;
}
