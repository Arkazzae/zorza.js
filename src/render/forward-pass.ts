// Main scene pass: opaque + mask (visible static chunks' bundles, then dynamic
// draws), then blend (visible chunks' blend bundles far to near, then
// back-to-front dynamic draws), all in one MSAA pass that resolves into the
// HDR scene colour. The descriptor is built once; only views change on resize.

import { setSceneViewport, type RenderTargets } from './targets.ts';
import { encodeDraws, type DrawResources } from './draw-list.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import type { StaticWorld } from './static-world.ts';

export interface ForwardPass {
  readonly color: GPURenderPassColorAttachment;
  readonly depth: GPURenderPassDepthStencilAttachment;
  readonly desc: GPURenderPassDescriptor;
}

export function initForwardPass(timestampWrites: GPURenderPassTimestampWrites | undefined): ForwardPass {
  const color: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView,
    resolveTarget: undefined,
    clearValue: { r: 0.012, g: 0.010, b: 0.009, a: 1 },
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
  return { color, depth, desc };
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

/** Visible static chunks for this frame (filled by the renderer's cull step). */
export interface ChunkVisibility {
  readonly visible: Int32Array;
  visibleCount: number;
  /** Visible chunks with blended draws, far to near. */
  readonly blend: Int32Array;
  blendCount: number;
}

/** Returns the dynamic triangles drawn (static ones are counted from the visible chunks). */
export function executeForwardPass(
  pass: ForwardPass, encoder: GPUCommandEncoder, world: StaticWorld, vis: ChunkVisibility, dyn: DynamicSet, dynResources: DrawResources,
  t: RenderTargets,
): number {
  const p = encoder.beginRenderPass(pass.desc);
  setSceneViewport(p, t); // dynamic resolution: draw into the rendered sub-rectangle (targets.ts)
  for (let i = 0; i < vis.visibleCount; i++) {
    const bundles = world.opaqueBundles[vis.visible[i]];
    if (bundles !== null) p.executeBundles(bundles);
  }
  let triangles = encodeDraws(p, dyn.list, 0, dyn.opaqueEnd, dynResources);
  for (let i = 0; i < vis.blendCount; i++) p.executeBundles(world.blendBundles[vis.blend[i]]!);
  triangles += encodeDraws(p, dyn.list, dyn.opaqueEnd, dyn.list.count, dynResources);
  p.end();
  return triangles;
}
