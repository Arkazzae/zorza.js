// Output pass: grades the resolved HDR scene colour to the canvas in one
// full-screen triangle (shaders/output.wgsl.ts). Its bind group holds every
// post input; it is rebuilt only when one of them is (re)allocated: resize,
// an effect switched on for the first time, or a new LUT size.

import outputWgsl, { OUTPUT_TRANSPARENT_WGSL } from '../../shaders/output.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { layoutEntries } from './bindings.ts';
import { OUTPUT_GROUP } from './output-bindings.ts';
import type { RenderTargets } from './targets.ts';

export interface OutputPass {
  readonly pipeline: GPURenderPipeline;
  readonly layout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
  readonly frameBuffer: GPUBuffer;
  bindGroup: GPUBindGroup | null;
  readonly color: GPURenderPassColorAttachment;
  readonly desc: GPURenderPassDescriptor;
}

/** The post resources the output pass reads (dummies when an effect has never run). */
export interface OutputInputs {
  readonly postBuffer: GPUBuffer;
  readonly bloomView: GPUTextureView;
  readonly lutView: GPUTextureView;
  readonly dofView: GPUTextureView;
  readonly exposureState: GPUBuffer;
}

export async function initOutputPass(
  cache: PipelineCache, canvasFormat: GPUTextureFormat, frameBuffer: GPUBuffer,
  timestampWrites: GPURenderPassTimestampWrites | undefined, transparent = false,
): Promise<OutputPass> {
  const device = cache.device;
  // A transparent canvas's variant writes premultiplied colour and the scene's coverage (OUTPUT_TRANSPARENT_WGSL).
  const module = transparent ? shaderModule(cache, 'output.transparent', OUTPUT_TRANSPARENT_WGSL) : shaderModule(cache, 'output', outputWgsl);
  const layout = bindGroupLayout(cache, 'output.group0', layoutEntries(OUTPUT_GROUP));
  const pipeline = await renderPipeline(cache, `output${transparent ? '.transparent' : ''}.${canvasFormat}`, {
    layout: pipelineLayout(cache, 'output', [layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_output', targets: [{ format: canvasFormat }] },
    primitive: { topology: 'triangle-list' },
  });
  const color: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 },
  };
  const desc: GPURenderPassDescriptor = { label: 'output', colorAttachments: [color] };
  if (timestampWrites) desc.timestampWrites = timestampWrites;
  return {
    pipeline, layout, frameBuffer, bindGroup: null, color, desc,
    sampler: device.createSampler({ label: 'output', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' }),
  };
}

/** `scene` replaces the scene colour as what the pass reads (a test view of opaqueColor, forward-pass.ts). */
export function resizeOutputPass(device: GPUDevice, pass: OutputPass, t: RenderTargets, inputs: OutputInputs, scene: GPUTextureView | null = null): void {
  pass.bindGroup = device.createBindGroup({
    label: 'output', layout: pass.layout,
    entries: [
      { binding: 0, resource: { buffer: pass.frameBuffer } },
      { binding: 1, resource: scene ?? t.sceneView! },
      { binding: 2, resource: pass.sampler },
      { binding: 3, resource: inputs.bloomView },
      { binding: 4, resource: { buffer: inputs.postBuffer } },
      { binding: 5, resource: inputs.lutView },
      { binding: 6, resource: inputs.dofView },
      { binding: 7, resource: { buffer: inputs.exposureState } },
    ],
  });
}

export function executeOutputPass(pass: OutputPass, encoder: GPUCommandEncoder, target: GPUTextureView): void {
  pass.color.view = target;
  const p = encoder.beginRenderPass(pass.desc);
  p.setPipeline(pass.pipeline);
  p.setBindGroup(0, pass.bindGroup!);
  p.draw(3);
  p.end();
}
