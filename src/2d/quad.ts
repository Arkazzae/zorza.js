// The stock WebGPU quad pipeline of the 2D renderer (webgpu.ts).
import { EngineError } from '../core/assert.ts';
import { checkShader, compilePipeline } from '../gpu/pipeline-compile.ts';
import { QUAD_WGSL } from './quad-webgpu-shaders.ts';
import { QUAD_BYTES } from './scene.ts';

export interface QuadPipeline2D {
  readonly pipeline: GPURenderPipeline;
  readonly module: GPUShaderModule;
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
    primitive: { topology: 'triangle-strip' },
    fragment: { module, entryPoint: 'fragment', targets: [{ format, blend }] } };
}

export async function createQuadPipeline(device: GPUDevice, format: GPUTextureFormat): Promise<QuadPipeline2D> {
  const frameLayout = device.createBindGroupLayout({ label: '2d frame', entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 16 } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'non-filtering' } },
  ] });
  const textureLayout = device.createBindGroupLayout({ label: '2d texture', entries: [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
  ] });
  const layout = device.createPipelineLayout({ label: '2d pipeline', bindGroupLayouts: [frameLayout, textureLayout] });
  const label = '2d plain quads', module = device.createShaderModule({ label, code: QUAD_WGSL });
  const descriptor = quadDescriptor(module, layout, format, { color: quadAlpha, alpha: quadAlpha });
  const [pipeline] = await Promise.all([compilePipeline(device, `2d quads ${format}`, descriptor), checkShader(module, label, QUAD_WGSL)]);
  return { pipeline, module, layout, frameLayout, textureLayout };
}

/**
 * Runs `fn` inside validation + out-of-memory error scopes and throws the
 * first error. Load-time only: it allocates promises.
 */
export async function withErrorScope<T>(device: GPUDevice, what: string, fn: () => T | Promise<T>): Promise<T> {
  device.pushErrorScope('out-of-memory');
  device.pushErrorScope('validation');
  let value: T;
  try {
    value = await fn();
  } finally {
    const validation = await device.popErrorScope();
    const oom = await device.popErrorScope();
    const err = validation ?? oom;
    if (err) throw new EngineError(`${what}: ${err.message}`);
  }
  return value;
}
