// The WebGPU quad pipeline of the 2D renderer (webgpu.ts). The quad layout is QUAD_BYTES of scene.ts.
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { quadShader, type MapSample2D } from './quad-webgpu-shaders.ts';
import type { SpriteHookDef2D } from './sprite-hook-record.ts';
import { QUAD_BYTES } from './scene.ts';

export type { MapSample2D };

export interface GpuHookPipeline2D { readonly definition: SpriteHookDef2D; readonly layout: GPUBindGroupLayout }

const alphaBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };

export function blend2D(mode: number): GPUBlendState {
  const color: GPUBlendComponent = mode === 1 ? { srcFactor: 'one', dstFactor: 'one' }
    : mode === 2 ? { srcFactor: 'dst', dstFactor: 'one-minus-src-alpha' } : alphaBlend;
  return { color, alpha: alphaBlend };
}

export async function createQuadPipeline(
  cache: PipelineCache, format: GPUTextureFormat, colorMaps: { floatLayout: GPUBindGroupLayout; uintLayout: GPUBindGroupLayout },
): Promise<{
  pipeline: GPURenderPipeline;
  frameLayout: GPUBindGroupLayout;
  textureLayout: GPUBindGroupLayout;
  /** Starts compiling a variant off the main thread; only engine and scene creation may call it (lateCompiles). */
  variant(output: GPUTextureFormat, mode: number, emission: boolean, map?: MapSample2D, hook?: GpuHookPipeline2D): Promise<GPURenderPipeline>;
}> {
  const frameLayout = bindGroupLayout(cache, '2d frame', [
    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 16 } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'non-filtering' } },
  ]);
  const textureLayout = bindGroupLayout(cache, '2d texture', [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
  ]);
  const layouts: Partial<Record<string, GPUPipelineLayout>> = {
    plain: pipelineLayout(cache, '2d pipeline', [frameLayout, textureLayout]),
  };
  function descriptor(output: GPUTextureFormat, mode: number, emission: boolean, map?: MapSample2D, hook?: GpuHookPipeline2D): GPURenderPipelineDescriptor {
    const key = hook ? `hook ${hook.definition.name}` : map ?? 'plain';
    const module = shaderModule(cache, `2d ${key}${emission ? ' emissive' : ''} quads`, quadShader(emission, map, hook?.definition));
    const layout = layouts[key] ??= pipelineLayout(cache, `2d ${key} pipeline`, [
      frameLayout, hook?.layout ?? (map === 'uint' ? colorMaps.uintLayout : colorMaps.floatLayout),
    ]);
    const buffers: GPUVertexBufferLayout[] = [{
      arrayStride: QUAD_BYTES, stepMode: 'instance',
      attributes: [
        { shaderLocation: 0, format: 'float32x4', offset: 0 },
        { shaderLocation: 1, format: 'float32x4', offset: 16 },
        { shaderLocation: 2, format: 'float32x2', offset: 32 },
        { shaderLocation: 3, format: 'float32x4', offset: 40 },
      ],
    }];
    if (emission) buffers.push({ arrayStride: 4, stepMode: 'instance', attributes: [
      { shaderLocation: 4, format: 'float32', offset: 0 },
    ] });
    return { layout, vertex: { module, entryPoint: 'vertex', buffers },
      fragment: { module, entryPoint: 'fragment', targets: [{ format: output, blend: blend2D(mode) }] } };
  }
  const [pipeline] = await Promise.all([renderPipeline(cache, `2d quads ${format}`, descriptor(format, 0, false)), shaderChecks(cache)]);
  return { pipeline, frameLayout, textureLayout, variant(output, mode, emission, map, hook) {
    const label = `2d quads ${output} blend ${mode}${emission ? ' emissive' : ''}${hook ? ` hook ${hook.definition.name}` : map ? ` ${map} colour map` : ''}`;
    return renderPipeline(cache, label, descriptor(output, mode, emission, map, hook));
  } };
}
