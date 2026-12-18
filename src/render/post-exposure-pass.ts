// Auto-exposure pass (shaders/post-exposure.wgsl.ts): reads the smallest
// level of the bloom chain and updates a 16-byte storage buffer that the
// output pass binds read-only. Adaptation happens on the GPU, so there is no
// readback, latency or garbage. The buffer exists even without the pass so
// the output layout never changes.

import exposureWgsl, { EXPOSURE_TRANSPARENT_WGSL } from '../../shaders/post-exposure.wgsl.ts';
import { bindGroupLayout, issueNow, pipelineLayout, renderPipeline, shaderModule, type Issue, type PipelineCache } from '../gpu/pipeline-cache.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';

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

/**
 * The meter's 1×1 attachment: a render pass needs one, the shader writes the storage buffer only. Made with the post
 * chain, so the engine's memory does not grow when the meter's pipeline is issued later.
 */
export function createExposureTarget(device: GPUDevice, mem: GpuMemory): GPUTexture {
  return createTexture(device, mem, { label: 'exposure (dummy target)', size: [1, 1], format: 'r8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT }, true);
}

/** `transparent`: a transparent canvas's meter, which leaves out what nothing covered (EXPOSURE_TRANSPARENT_WGSL). */
export async function initExposurePass(cache: PipelineCache, target: GPUTexture, transparent = false, issue: Issue = issueNow): Promise<ExposurePass> {
  const device = cache.device;
  // Made with the pipeline's issue, not after it compiles: an engine destroyed meanwhile has created nothing more.
  const sampler = device.createSampler({ label: 'exposure', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  const name = transparent ? 'post.exposure.transparent' : 'post.exposure';
  const layout = bindGroupLayout(cache, 'post.exposure.group0', [
    { binding: 0, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 1, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 2, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 3, visibility: FRAGMENT, buffer: { type: 'storage' } },
  ]);
  const plLayout = pipelineLayout(cache, 'post.exposure', [layout]);
  const pipeline = await issue(() => {
    const module = shaderModule(cache, name, transparent ? EXPOSURE_TRANSPARENT_WGSL : exposureWgsl);
    return renderPipeline(cache, name, {
      layout: plLayout,
      vertex: { module, entryPoint: 'vs_fullscreen' },
      // The shader writes the storage buffer only; the 1×1 target exists because a render pass needs an attachment.
      fragment: { module, entryPoint: 'fs_exposure', targets: [{ format: 'r8unorm', writeMask: 0 }] },
      primitive: { topology: 'triangle-list' },
    });
  });
  return {
    pipeline, layout, sampler,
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
