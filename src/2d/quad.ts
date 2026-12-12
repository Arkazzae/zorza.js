// The WebGPU quad pipeline of the 2D renderer (webgpu.ts). The quad layout is QUAD_BYTES of scene.ts.
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { quadShader, type QuadRead2D } from './quad-webgpu-shaders.ts';
import { QUAD_BYTES } from './scene.ts';

/** A quad variant that reads its colour its own way: a colour map or a sprite hook (variants-webgpu.ts). */
export interface QuadKind2D {
  /** Names its shader modules and pipeline layout: `float`, `uint` or `hook <name>`. */
  readonly key: string;
  /** Ends its pipeline labels. */
  readonly label: string;
  read(emission: boolean): QuadRead2D;
  /** Its group 1 layout, made when its first pipeline is. */
  layout(): GPUBindGroupLayout;
}

export interface QuadPipeline2D {
  /** The stock quads on the canvas: alpha blending, no emission. */
  readonly pipeline: GPURenderPipeline;
  readonly frameLayout: GPUBindGroupLayout;
  readonly textureLayout: GPUBindGroupLayout;
  /** Starts compiling a variant off the main thread; only engine and scene creation may call it (lateCompiles). */
  variant(output: GPUTextureFormat, mode: number, emission: boolean, kind?: QuadKind2D): Promise<GPURenderPipeline>;
}

const alphaBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };

export function blend2D(mode: number): GPUBlendState {
  const color: GPUBlendComponent = mode === 1 ? { srcFactor: 'one', dstFactor: 'one' }
    : mode === 2 ? { srcFactor: 'dst', dstFactor: 'one-minus-src-alpha' } : alphaBlend;
  return { color, alpha: alphaBlend };
}

export async function createQuadPipeline(cache: PipelineCache, format: GPUTextureFormat): Promise<QuadPipeline2D> {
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
  function descriptor(output: GPUTextureFormat, mode: number, emission: boolean, kind?: QuadKind2D): GPURenderPipelineDescriptor {
    const key = kind?.key ?? 'plain';
    const module = shaderModule(cache, `2d ${key}${emission ? ' emissive' : ''} quads`, quadShader(emission, kind?.read(emission)));
    const layout = layouts[key] ??= pipelineLayout(cache, `2d ${key} pipeline`, [frameLayout, kind!.layout()]);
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
  return { pipeline, frameLayout, textureLayout, variant(output, mode, emission, kind) {
    const label = `2d quads ${output} blend ${mode}${emission ? ' emissive' : ''}${kind?.label ?? ''}`;
    return renderPipeline(cache, label, descriptor(output, mode, emission, kind));
  } };
}
