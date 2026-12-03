// Build the opaque capture's smaller levels between the two forward passes.
import glassMipWgsl from '../../shaders/glass-mip.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { bloomLayoutEntries } from './bloom-pass.ts';

export interface GlassMipPipeline {
  readonly layout: GPUBindGroupLayout;
  readonly pipeline: GPURenderPipeline;
}

export interface GlassMipChain {
  readonly pipeline: GPURenderPipeline;
  readonly groups: GPUBindGroup[];
  readonly descs: GPURenderPassDescriptor[];
}

/** Compiled while the first scene with rough glass in this format loads. */
export async function initGlassMipPipeline(cache: PipelineCache, format: GPUTextureFormat): Promise<GlassMipPipeline> {
  const module = shaderModule(cache, 'glass.mip', glassMipWgsl);
  const layout = bindGroupLayout(cache, 'glass.mip.group0', bloomLayoutEntries());
  const pipeline = await renderPipeline(cache, `glass.mip.${format}`, {
    layout: pipelineLayout(cache, 'glass.mip', [layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_glass_down', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });
  return { layout, pipeline };
}

/** Builds the immutable views and pass descriptors once per opaque capture texture. */
export function bindGlassMipChain(
  device: GPUDevice, { layout, pipeline }: GlassMipPipeline, texture: GPUTexture, level0: GPUTextureView,
  sampler: GPUSampler, postBuffer: GPUBuffer,
): GlassMipChain {
  const groups: GPUBindGroup[] = [], descs: GPURenderPassDescriptor[] = [];
  let src = level0;
  for (let level = 1; level < texture.mipLevelCount; level++) {
    const label = `glass mip ${level}`;
    const view = texture.createView({ label, baseMipLevel: level, mipLevelCount: 1 });
    groups.push(device.createBindGroup({
      label, layout, entries: [{ binding: 0, resource: src }, { binding: 1, resource: sampler }, { binding: 2, resource: { buffer: postBuffer } }],
    }));
    descs.push({ label, colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    src = view;
  }
  return { pipeline, groups, descs };
}

export function executeGlassMipChain(chain: GlassMipChain, encoder: GPUCommandEncoder): void {
  for (let i = 0; i < chain.descs.length; i++) {
    const pass = encoder.beginRenderPass(chain.descs[i]);
    pass.setPipeline(chain.pipeline);
    pass.setBindGroup(0, chain.groups[i]);
    pass.draw(3);
    pass.end();
  }
}
