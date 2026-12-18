// Bloom: a downsample/upsample chain in one mip-mapped texture of the scene
// colour format (shaders/bloom.wgsl.ts). Mip 0 is the canvas divided by
// QualityKnobs.bloomDivisor (2 = half, 4 = quarter resolution), and the chain
// has up to QualityKnobs.bloomMips levels, so the cost scales with the knobs.
// It is sized from the canvas, not from the dynamic-resolution sub-rectangle:
// views, bind groups and descriptors stay fixed while the render scale moves.
// The texture is allocated the first time bloom (or auto exposure, which
// meters the smallest level) is switched on, and kept afterwards.

import bloomWgsl, { BLOOM_TRANSPARENT_WGSL } from '../../shaders/bloom.wgsl.ts';
import { bindGroupLayout, issueNow, pipelineLayout, renderPipeline, shaderModule, type Issue, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { bloomMipSizes } from './post-settings.ts';

const FRAGMENT = 2;

export interface BloomPass {
  readonly first: GPURenderPipeline;
  readonly down: GPURenderPipeline;
  readonly up: GPURenderPipeline;
  readonly layout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
  readonly postBuffer: GPUBuffer;
  readonly format: GPUTextureFormat;
  readonly maxMips: number;
  readonly divisor: number;
  texture: GPUTexture | null;
  desc: GPUTextureDescriptor | null;
  /** Mip 0 size and level count of the allocated chain. */
  width: number;
  height: number;
  mips: number;
  canvasWidth: number;
  canvasHeight: number;
  sceneView: GPUTextureView | null;
  /** One single-level view per mip. */
  views: GPUTextureView[];
  /** downGroups[i] reads the source of level i (the scene for 0); upGroups[i] reads level i + 1. */
  downGroups: GPUBindGroup[];
  upGroups: GPUBindGroup[];
  downDescs: GPURenderPassDescriptor[];
  upDescs: GPURenderPassDescriptor[];
  readonly blend: GPUColorDict;
}

export { bloomMipSizes };

export function bloomLayoutEntries(): GPUBindGroupLayoutEntry[] {
  return [
    { binding: 0, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 1, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 2, visibility: FRAGMENT, buffer: { type: 'uniform' } },
  ];
}

/** Compiles the three bloom pipelines; null when the tier has no bloom levels. */
export async function initBloomPass(
  cache: PipelineCache, format: GPUTextureFormat, maxMips: number, divisor: number, postBuffer: GPUBuffer, transparent = false, issue: Issue = issueNow,
): Promise<BloomPass | null> {
  if (maxMips <= 0) return null;
  const device = cache.device;
  // A transparent canvas's downsamples also carry the coverage its auto exposure meter weights by (BLOOM_TRANSPARENT_WGSL).
  const name = transparent ? 'bloom.transparent' : 'bloom';
  const layout = bindGroupLayout(cache, 'bloom.group0', bloomLayoutEntries());
  const plLayout = pipelineLayout(cache, 'bloom', [layout]);
  const blendUp: GPUBlendState = {
    color: { srcFactor: 'constant', dstFactor: 'one-minus-constant', operation: 'add' },
    alpha: { srcFactor: 'constant', dstFactor: 'one-minus-constant', operation: 'add' },
  };
  const make = (entry: string, blend?: GPUBlendState): Promise<GPURenderPipeline> => issue(() => {
    // The module with its first pipeline: an issue spread over frames spreads its text and module too.
    const module = shaderModule(cache, name, transparent ? BLOOM_TRANSPARENT_WGSL : bloomWgsl);
    return renderPipeline(cache, `${name}.${entry}.${format}`, {
      layout: plLayout,
      vertex: { module, entryPoint: 'vs_fullscreen' },
      fragment: { module, entryPoint: `fs_bloom_${entry}`, targets: [{ format, blend }] },
      primitive: { topology: 'triangle-list' },
    });
  });
  // Made with the pipelines' issue, not after they compile: an engine destroyed meanwhile has created nothing more.
  const sampler = device.createSampler({ label: 'bloom', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  const [first, down, up] = await Promise.all([make('first'), make('down'), make('up', blendUp)]);
  return {
    first, down, up, layout, postBuffer, format, maxMips, divisor, sampler,
    texture: null, desc: null, width: 0, height: 0, mips: 0, canvasWidth: 0, canvasHeight: 0, sceneView: null,
    views: [], downGroups: [], upGroups: [], downDescs: [], upDescs: [],
    blend: { r: 0, g: 0, b: 0, a: 0 },
  };
}

/** (Re)builds the chain for a canvas size and scene view. Load/resize time only; no-op when nothing changed. */
export function resizeBloomPass(device: GPUDevice, mem: GpuMemory, pass: BloomPass, canvasWidth: number, canvasHeight: number, sceneView: GPUTextureView): boolean {
  const sizeChanged = canvasWidth !== pass.canvasWidth || canvasHeight !== pass.canvasHeight || pass.texture === null;
  if (!sizeChanged && sceneView === pass.sceneView) return false;
  if (sizeChanged) {
    releaseTexture(mem, pass.texture);
    const sizes = bloomMipSizes(canvasWidth, canvasHeight, pass.divisor, pass.maxMips);
    pass.canvasWidth = canvasWidth; pass.canvasHeight = canvasHeight;
    pass.width = sizes[0][0]; pass.height = sizes[0][1]; pass.mips = sizes.length;
    pass.desc = {
      label: 'bloom chain', size: [pass.width, pass.height], format: pass.format, mipLevelCount: pass.mips,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    };
    pass.texture = createTexture(device, mem, pass.desc, true);
    pass.views = [];
    for (let i = 0; i < pass.mips; i++) pass.views.push(pass.texture.createView({ label: `bloom mip ${i}`, baseMipLevel: i, mipLevelCount: 1 }));
    pass.downDescs = []; pass.upDescs = [];
    for (let i = 0; i < pass.mips; i++) {
      pass.downDescs.push({ label: `bloom down ${i}`, colorAttachments: [{ view: pass.views[i], loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] });
      pass.upDescs.push({ label: `bloom up ${i}`, colorAttachments: [{ view: pass.views[i], loadOp: 'load', storeOp: 'store' }] });
    }
  }
  pass.sceneView = sceneView;
  const group = (src: GPUTextureView, label: string): GPUBindGroup => device.createBindGroup({
    label, layout: pass.layout,
    entries: [{ binding: 0, resource: src }, { binding: 1, resource: pass.sampler }, { binding: 2, resource: { buffer: pass.postBuffer } }],
  });
  pass.downGroups = []; pass.upGroups = [];
  for (let i = 0; i < pass.mips; i++) {
    pass.downGroups.push(group(i === 0 ? sceneView : pass.views[i - 1], `bloom down ${i}`));
    pass.upGroups.push(group(pass.views[Math.min(i + 1, pass.mips - 1)], `bloom up ${i}`));
  }
  return true;
}

/** Downsample chain: scene → mip 0 → … → last mip. */
export function executeBloomDown(pass: BloomPass, encoder: GPUCommandEncoder): void {
  for (let i = 0; i < pass.mips; i++) {
    const p = encoder.beginRenderPass(pass.downDescs[i]);
    p.setPipeline(i === 0 ? pass.first : pass.down);
    p.setBindGroup(0, pass.downGroups[i]);
    p.draw(3);
    p.end();
  }
}

/** Upsample chain: blends tent(mip i + 1) into mip i with weight `radius`, from the smallest level up to mip 0. */
export function executeBloomUp(pass: BloomPass, encoder: GPUCommandEncoder, radius: number): void {
  const b = pass.blend;
  b.r = radius; b.g = radius; b.b = radius; b.a = radius;
  for (let i = pass.mips - 2; i >= 0; i--) {
    const p = encoder.beginRenderPass(pass.upDescs[i]);
    p.setPipeline(pass.up);
    p.setBindGroup(0, pass.upGroups[i]);
    p.setBlendConstant(b);
    p.draw(3);
    p.end();
  }
}

/** Index of the pass descriptor that ends the chain (for the timestamp end write). */
export function lastBloomDesc(pass: BloomPass, upsample: boolean): GPURenderPassDescriptor {
  return upsample && pass.mips > 1 ? pass.upDescs[0] : pass.downDescs[pass.mips - 1];
}
