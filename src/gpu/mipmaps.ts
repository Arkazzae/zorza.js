// GPU mip generation for uploaded textures. Pipelines for every format the
// material system uploads are issued during engine init and not awaited there:
// an upload or a bake waits for them (MipGenerator.ready), so loading a scene
// never compiles anything.

import { EngineError } from '../core/assert.ts';
import mipmapWgsl from '../../shaders/mipmap.wgsl.ts';
import { mipRegions } from './mip-regions.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from './pipeline-cache.ts';

export const MIP_FORMATS: readonly GPUTextureFormat[] = ['rgba8unorm', 'rgba8unorm-srgb', 'rg8unorm', 'rgba16float'];

export interface MipGenerator {
  readonly device: GPUDevice;
  readonly layout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
  readonly pipelines: Map<GPUTextureFormat, GPURenderPipeline>;
  /** Settles when every format's pipeline is in `pipelines`; generateMips may run only after. Absent: already there. */
  readonly ready?: Promise<void>;
}

export function createMipGenerator(cache: PipelineCache): MipGenerator {
  const device = cache.device;
  const module = shaderModule(cache, 'mipmap', mipmapWgsl);
  const layout = bindGroupLayout(cache, 'mipmap.group0', [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
  ]);
  const plLayout = pipelineLayout(cache, 'mipmap', [layout]);
  const pipelines = new Map<GPUTextureFormat, GPURenderPipeline>();
  const ready = Promise.all(MIP_FORMATS.map(async format => {
    pipelines.set(format, await renderPipeline(cache, `mipmap.${format}`, {
      layout: plLayout,
      vertex: { module, entryPoint: 'vs_fullscreen' },
      fragment: { module, entryPoint: 'fs_downsample', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    }));
  })).then(() => {});
  ready.catch(() => {}); // awaited by each upload and bake, and by createScene (renderer.ts)
  const sampler = device.createSampler({ label: 'mipmap', minFilter: 'linear', magFilter: 'linear' });
  return { device, layout, sampler, pipelines, ready };
}

/** Fills levels 1..mipLevelCount−1 of every layer from level 0. Load time only. */
export function generateMips(gen: MipGenerator, texture: GPUTexture, encoder: GPUCommandEncoder): void {
  const pipeline = gen.pipelines.get(texture.format);
  if (!pipeline) throw new EngineError(`no mip pipeline for ${texture.format}`);
  for (let layer = 0; layer < texture.depthOrArrayLayers; layer++) {
    for (let level = 1; level < texture.mipLevelCount; level++) {
      const src = texture.createView({ dimension: '2d', baseMipLevel: level - 1, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });
      const dst = texture.createView({ dimension: '2d', baseMipLevel: level, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });
      const bindGroup = gen.device.createBindGroup({
        layout: gen.layout,
        entries: [{ binding: 0, resource: src }, { binding: 1, resource: gen.sampler }],
      });
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: dst, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
    }
  }
}

/**
 * Refreshes the mip texels that a write of w × h texels at (x, y) of level 0 changed (mip-regions.ts), in layer 0: each
 * level's region is drawn again under a scissor and the rest of the level is kept. For scene edits that write a
 * rectangle to a texture; it allocates views and bind groups, as an edit may.
 */
export function refreshMipRegion(gen: MipGenerator, texture: GPUTexture, encoder: GPUCommandEncoder, x: number, y: number, w: number, h: number): void {
  const pipeline = gen.pipelines.get(texture.format);
  if (!pipeline) throw new EngineError(`no mip pipeline for ${texture.format}`);
  const regions = mipRegions(texture.width, texture.height, texture.mipLevelCount, x, y, w, h);
  for (let level = 1; level < texture.mipLevelCount; level++) {
    const r = level * 4;
    const src = texture.createView({ dimension: '2d', baseMipLevel: level - 1, mipLevelCount: 1, baseArrayLayer: 0, arrayLayerCount: 1 });
    const dst = texture.createView({ dimension: '2d', baseMipLevel: level, mipLevelCount: 1, baseArrayLayer: 0, arrayLayerCount: 1 });
    const bindGroup = gen.device.createBindGroup({
      layout: gen.layout,
      entries: [{ binding: 0, resource: src }, { binding: 1, resource: gen.sampler }],
    });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: dst, loadOp: 'load', storeOp: 'store' }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setScissorRect(regions[r], regions[r + 1], regions[r + 2] - regions[r], regions[r + 3] - regions[r + 1]);
    pass.draw(3);
    pass.end();
  }
}
