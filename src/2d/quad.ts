// The WebGPU quad pipeline of the 2D renderer (webgpu.ts). The quad layout is QUAD_BYTES of scene.ts.
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { QUAD_BYTES } from './scene.ts';

const QUAD_SHADER = /* wgsl */ `
@group(0) @binding(0) var<uniform> camera: vec4f;
@group(0) @binding(1) var nearest: sampler;
@group(1) @binding(0) var source: texture_2d<f32>;

const corners = array<vec2f, 6>(
  vec2f(0, 0), vec2f(1, 0), vec2f(0, 1),
  vec2f(0, 1), vec2f(1, 0), vec2f(1, 1),
);

struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) tint: vec4f,
}

@vertex
fn vertex(
  @builtin(vertex_index) index: u32,
  @location(0) originAndX: vec4f,
  @location(1) yAndUv: vec4f,
  @location(2) uvSize: vec2f,
  @location(3) tint: vec4f,
) -> Vertex {
  let corner = corners[index];
  let world = originAndX.xy + originAndX.zw * corner.x + yAndUv.xy * corner.y;
  return Vertex(vec4f(world * camera.xy + camera.zw, 0, 1), yAndUv.zw + uvSize * corner, tint);
}

@fragment
fn fragment(in: Vertex) -> @location(0) vec4f {
  let color = textureSample(source, nearest, in.uv) * in.tint;
  return vec4f(color.rgb * color.a, color.a);
}
`;

export async function createQuadPipeline(cache: PipelineCache, format: GPUTextureFormat): Promise<{
  pipeline: GPURenderPipeline;
  targetPipeline: GPURenderPipeline;
  frameLayout: GPUBindGroupLayout;
  textureLayout: GPUBindGroupLayout;
}> {
  const frameLayout = bindGroupLayout(cache, '2d frame', [
    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 16 } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'non-filtering' } },
  ]);
  const textureLayout = bindGroupLayout(cache, '2d texture', [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
  ]);
  const layout = pipelineLayout(cache, '2d pipeline', [frameLayout, textureLayout]);
  const module = shaderModule(cache, '2d quads', QUAD_SHADER);
  const blend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };
  function forFormat(output: GPUTextureFormat) {
    return renderPipeline(cache, `2d quads ${output}`, {
      layout,
      vertex: {
        module, entryPoint: 'vertex', buffers: [{
          arrayStride: QUAD_BYTES, stepMode: 'instance',
          attributes: [
            { shaderLocation: 0, format: 'float32x4', offset: 0 },
            { shaderLocation: 1, format: 'float32x4', offset: 16 },
            { shaderLocation: 2, format: 'float32x2', offset: 32 },
            { shaderLocation: 3, format: 'float32x4', offset: 40 },
          ],
        }],
      },
      fragment: { module, entryPoint: 'fragment', targets: [{ format: output, blend: { color: blend, alpha: blend } }] },
    });
  }
  const [pipeline, targetPipeline] = await Promise.all([forFormat(format), forFormat('rgba8unorm-srgb'), shaderChecks(cache)]);
  return { pipeline, targetPipeline, frameLayout, textureLayout };
}
