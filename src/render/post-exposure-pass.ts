// Auto-exposure pass (shaders/post-exposure.wgsl.ts): reads the smallest
// level of the bloom chain and updates a 16-byte storage buffer that the
// output pass binds read-only. Adaptation happens on the GPU, so there is no
// readback, latency or garbage. The buffer exists even without the pass so
// the output layout never changes.

import exposureWgsl from '../../shaders/post-exposure.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createBuffer, createTexture, type GpuMemory } from '../gpu/resources.ts';

const FRAGMENT = 2;

export interface ExposurePass {
  readonly pipeline: GPURenderPipeline;
  readonly layout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
  readonly desc: GPURenderPassDescriptor;
  bindGroup: GPUBindGroup | null;
  /** The source view the bind group was built for. */
  source: GPUTextureView | null;
}

/** [adapted log2 luminance, multiplier, initialised, metered log2 luminance]. */
export function createExposureState(device: GPUDevice, mem: GpuMemory): GPUBuffer {
  return createBuffer(device, mem, 'exposure state', 16, GPUBufferUsage.STORAGE);
}

export async function initExposurePass(cache: PipelineCache, mem: GpuMemory): Promise<ExposurePass> {
  const device = cache.device;
  const module = await shaderModule(cache, 'post.exposure', exposureWgsl);
  const layout = bindGroupLayout(cache, 'post.exposure.group0', [
    { binding: 0, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 1, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 2, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 3, visibility: FRAGMENT, buffer: { type: 'storage' } },
  ]);
  const pipeline = await renderPipeline(cache, 'post.exposure', {
    layout: pipelineLayout(cache, 'post.exposure', [layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    // The shader writes the storage buffer only; the 1×1 target exists because a render pass needs an attachment.
    fragment: { module, entryPoint: 'fs_exposure', targets: [{ format: 'r8unorm', writeMask: 0 }] },
    primitive: { topology: 'triangle-list' },
  });
  const target = createTexture(device, mem, { label: 'exposure (dummy target)', size: [1, 1], format: 'r8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT }, true);
  return {
    pipeline, layout,
    sampler: device.createSampler({ label: 'exposure', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' }),
    desc: { label: 'auto exposure', colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'discard', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] },
    bindGroup: null, source: null,
  };
}

export function bindExposurePass(device: GPUDevice, pass: ExposurePass, source: GPUTextureView, postBuffer: GPUBuffer, state: GPUBuffer): void {
  if (pass.source === source) return;
  pass.source = source;
  pass.bindGroup = device.createBindGroup({
    label: 'auto exposure', layout: pass.layout,
    entries: [
      { binding: 0, resource: source }, { binding: 1, resource: pass.sampler },
      { binding: 2, resource: { buffer: postBuffer } }, { binding: 3, resource: { buffer: state } },
    ],
  });
}

export function executeExposurePass(pass: ExposurePass, encoder: GPUCommandEncoder): void {
  const p = encoder.beginRenderPass(pass.desc);
  p.setPipeline(pass.pipeline);
  p.setBindGroup(0, pass.bindGroup!);
  p.draw(3);
  p.end();
}
