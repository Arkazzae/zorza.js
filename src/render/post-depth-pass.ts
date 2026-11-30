// Scene depth resolve: copies the nearest MSAA depth sample into the shared
// single-sample depth texture in RenderTargets (targets.ts), over the
// rendered sub-rectangle only. Without MSAA the depth target itself is the
// shared texture and this pass does not exist.

import depthWgsl from '../../shaders/post-depth.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import { setSceneViewport, type RenderTargets } from './targets.ts';

const FRAGMENT = 2;

export interface DepthResolvePass {
  readonly pipeline: GPURenderPipeline;
  readonly layout: GPUBindGroupLayout;
  readonly depth: GPURenderPassDepthStencilAttachment;
  readonly desc: GPURenderPassDescriptor;
  bindGroup: GPUBindGroup | null;
  source: GPUTextureView | null;
}

export async function initDepthResolve(cache: PipelineCache): Promise<DepthResolvePass> {
  const module = await shaderModule(cache, 'post.depth', depthWgsl);
  const layout = bindGroupLayout(cache, 'post.depth.group0', [
    { binding: 0, visibility: FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d', multisampled: true } },
  ]);
  const pipeline = await renderPipeline(cache, 'post.depth', {
    layout: pipelineLayout(cache, 'post.depth', [layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_resolve_depth', targets: [] },
    primitive: { topology: 'triangle-list' },
    depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'always' },
  });
  const depth: GPURenderPassDepthStencilAttachment = {
    view: undefined as unknown as GPUTextureView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store',
  };
  return { pipeline, layout, depth, desc: { label: 'depth resolve', colorAttachments: [], depthStencilAttachment: depth }, bindGroup: null, source: null };
}

/** Rebinds after the targets were reallocated. */
export function bindDepthResolve(device: GPUDevice, pass: DepthResolvePass, t: RenderTargets): void {
  if (pass.source === t.depthView && pass.depth.view === t.sceneDepthView) return;
  pass.source = t.depthView;
  pass.bindGroup = device.createBindGroup({ label: 'depth resolve', layout: pass.layout, entries: [{ binding: 0, resource: t.depthView! }] });
  pass.depth.view = t.sceneDepthView!;
}

export function executeDepthResolve(pass: DepthResolvePass, encoder: GPUCommandEncoder, t: RenderTargets): void {
  const p = encoder.beginRenderPass(pass.desc);
  setSceneViewport(p, t);
  p.setPipeline(pass.pipeline);
  p.setBindGroup(0, pass.bindGroup!);
  p.draw(3);
  p.end();
}
