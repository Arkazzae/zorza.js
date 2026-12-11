// The WGSL of the 2D quad pipeline (quad.ts): the stock, colour-mapped and hooked sprite shaders, with or without the
// emission stream. webgl2.ts writes their GLSL twins; each backend loads only its own shading language.
import { colorMapWgsl } from './color-map-webgpu-shaders.ts';
import { spriteHookArguments, type SpriteHookDef2D } from './sprite-hook-record.ts';

export type MapSample2D = 'float' | 'uint';

export function quadShader(emission: boolean, map?: MapSample2D, hook?: SpriteHookDef2D): string {
  const color = hook ? `let color = sprite(${spriteHookArguments(hook, 'in.uv', 'in.tint', emission ? 'in.emission' : '0.0')}) * in.tint;`
    : map ? 'let sample = samplePalette(in.uv);\n  let color = sample.color * in.tint;'
      : 'let color = textureSample(source, nearest, in.uv) * in.tint;';
  return /* wgsl */ `
@group(0) @binding(0) var<uniform> camera: vec4f;
${hook ? '' : '@group(0) @binding(1) var nearest: sampler;'}
${hook?.wgsl ?? (map ? colorMapWgsl(map === 'uint') : '@group(1) @binding(0) var source: texture_2d<f32>;')}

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
  ${color}
  return vec4f(color.rgb * color.a${emission ? ` * (1.0 + in.emission${map ? ' * sample.emission' : ''})` : ''}, color.a);
}
`;
}
