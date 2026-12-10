// The WebGPU quad pipeline of the 2D renderer (webgpu.ts). The quad layout is QUAD_BYTES of scene.ts.
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { colorMapWgsl } from './color-map-shaders.ts';
import { QUAD_BYTES } from './scene.ts';

export type MapSample2D = 'float' | 'uint';

function quadShader(emission: boolean, map?: MapSample2D): string {
  return /* wgsl */ `
@group(0) @binding(0) var<uniform> camera: vec4f;
@group(0) @binding(1) var nearest: sampler;
${map ? colorMapWgsl(map === 'uint') : '@group(1) @binding(0) var source: texture_2d<f32>;'}

const corners = array<vec2f, 6>(
  vec2f(0, 0), vec2f(1, 0), vec2f(0, 1),
  vec2f(0, 1), vec2f(1, 0), vec2f(1, 1),
);

struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) tint: vec4f,${emission ? '\n  @location(2) @interpolate(flat) emission: f32,' : ''}
}

@vertex
fn vertex(
  @builtin(vertex_index) index: u32,
  @location(0) originAndX: vec4f,
  @location(1) yAndUv: vec4f,
  @location(2) uvSize: vec2f,
  @location(3) tint: vec4f,${emission ? '\n  @location(4) emission: f32,' : ''}
) -> Vertex {
  let corner = corners[index];
  let world = originAndX.xy + originAndX.zw * corner.x + yAndUv.xy * corner.y;
  return Vertex(vec4f(world * camera.xy + camera.zw, 0, 1), yAndUv.zw + uvSize * corner, tint${emission ? ', emission' : ''});
}

@fragment
fn fragment(in: Vertex) -> @location(0) vec4f {
  ${map ? 'let sample = samplePalette(in.uv);\n  let color = sample.color * in.tint;' : 'let color = textureSample(source, nearest, in.uv) * in.tint;'}
  return vec4f(color.rgb * color.a${emission ? ` * (1.0 + in.emission${map ? ' * sample.emission' : ''})` : ''}, color.a);
}
`;
}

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
  variant(output: GPUTextureFormat, mode: number, emission: boolean, map?: MapSample2D): GPURenderPipeline;
}> {
  const frameLayout = bindGroupLayout(cache, '2d frame', [
    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 16 } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'non-filtering' } },
  ]);
  const textureLayout = bindGroupLayout(cache, '2d texture', [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
  ]);
  const layouts: Partial<Record<MapSample2D | 'plain', GPUPipelineLayout>> = {
    plain: pipelineLayout(cache, '2d pipeline', [frameLayout, textureLayout]),
  };
  function descriptor(output: GPUTextureFormat, mode: number, emission: boolean, map?: MapSample2D): GPURenderPipelineDescriptor {
    const key = map ?? 'plain';
    const module = shaderModule(cache, `2d ${key}${emission ? ' emissive' : ''} quads`, quadShader(emission, map));
    const layout = layouts[key] ??= pipelineLayout(cache, `2d ${key} colour map pipeline`, [
      frameLayout, map === 'uint' ? colorMaps.uintLayout : colorMaps.floatLayout,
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
  return { pipeline, frameLayout, textureLayout, variant(output, mode, emission, map) {
    cache.pipelineCount++;
    return cache.device.createRenderPipeline({ ...descriptor(output, mode, emission, map),
      label: `2d quads ${output} blend ${mode}${emission ? ' emissive' : ''}${map ? ` ${map} colour map` : ''}` });
  } };
}
