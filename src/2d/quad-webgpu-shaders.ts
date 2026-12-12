// The WGSL of the 2D quad pipeline (quad.ts): the stock sprite shader, with or without the emission stream, around
// how a variant reads its colour. The colour-mapped and hooked reads come with the variants (variants-webgpu.ts), so
// the stock renderer loads neither. webgl2.ts writes their GLSL twins; each backend loads only its own shading language.

/** How a quad shader reads an item's colour. */
export interface QuadRead2D {
  /** Group 1 bindings and the functions `color` calls. */
  readonly source: string;
  /** Declares `color`: linear colour with straight alpha, tinted. */
  readonly color: string;
  /** Whether it samples through group 0's nearest sampler. */
  readonly sampler: boolean;
  /** What scales the item's emission strength besides `in.emission`. */
  readonly glow: string;
}

/** The stock read: the item's texture through the nearest sampler. */
const TEXTURE_READ: QuadRead2D = {
  source: '@group(1) @binding(0) var source: texture_2d<f32>;',
  color: 'let color = textureSample(source, nearest, in.uv) * in.tint;',
  sampler: true,
  glow: '',
};

export function quadShader(emission: boolean, read: QuadRead2D = TEXTURE_READ): string {
  return /* wgsl */ `
@group(0) @binding(0) var<uniform> camera: vec4f;
${read.sampler ? '@group(0) @binding(1) var nearest: sampler;' : ''}
${read.source}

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
  ${read.color}
  return vec4f(color.rgb * color.a${emission ? ` * (1.0 + in.emission${read.glow})` : ''}, color.a);
}
`;
}
