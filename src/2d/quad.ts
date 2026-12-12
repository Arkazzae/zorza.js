// The stock WebGPU quad pipeline of the 2D renderer (webgpu.ts).
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { QUAD_WGSL } from './quad-webgpu-shaders.ts';
import { QUAD_BYTES } from './scene.ts';

export interface QuadPipeline2D {
  readonly pipeline: GPURenderPipeline;
  readonly layout: GPUPipelineLayout;
  readonly frameLayout: GPUBindGroupLayout;
  readonly textureLayout: GPUBindGroupLayout;
}

const quadBuffer: GPUVertexBufferLayout = {
  arrayStride: QUAD_BYTES, stepMode: 'instance',
  attributes: [
    { shaderLocation: 0, format: 'float32x4', offset: 0 },
    { shaderLocation: 1, format: 'float32x4', offset: 16 },
    { shaderLocation: 2, format: 'float32x2', offset: 32 },
    { shaderLocation: 3, format: 'float32x4', offset: 40 },
  ],
};

export const quadAlpha: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };

export function quadDescriptor(
  module: GPUShaderModule, layout: GPUPipelineLayout, format: GPUTextureFormat, blend: GPUBlendState,
  emission?: GPUVertexBufferLayout,
): GPURenderPipelineDescriptor {
  const buffers = emission ? [quadBuffer, emission] : [quadBuffer];
  return { layout, vertex: { module, entryPoint: 'vertex', buffers },
    fragment: { module, entryPoint: 'fragment', targets: [{ format, blend }] } };
}

export async function createQuadPipeline(cache: PipelineCache, format: GPUTextureFormat): Promise<QuadPipeline2D> {
  const frameLayout = bindGroupLayout(cache, '2d frame', [
    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 16 } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'non-filtering' } },
  ]);
  const textureLayout = bindGroupLayout(cache, '2d texture', [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
  ]);
  const layout = pipelineLayout(cache, '2d pipeline', [frameLayout, textureLayout]);
  const module = shaderModule(cache, '2d plain quads', QUAD_WGSL);
  const descriptor = quadDescriptor(module, layout, format, { color: quadAlpha, alpha: quadAlpha });
  const [pipeline] = await Promise.all([renderPipeline(cache, `2d quads ${format}`, descriptor), shaderChecks(cache)]);
  return { pipeline, layout, frameLayout, textureLayout };
}
