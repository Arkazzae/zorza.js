// A captured face, mirrored into the work cube (src/render/cube-capture-webgpu.ts). A camera looking along a cube axis
// draws its right where the cube map's face has its left, so the face is the rendered picture mirrored left to right.

export const CUBE_CAPTURE_WGSL: string = /* wgsl */ `
@group(0) @binding(0) var face: texture_2d<f32>;
@group(0) @binding(1) var<uniform> limit: vec4f;

@vertex
fn vs_mirror(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs_mirror(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let p = vec2i(position.xy);
  let c = textureLoad(face, vec2i(i32(textureDimensions(face).x) - 1 - p.x, p.y), 0).rgb;
  return vec4f(clamp(c, vec3f(0.0), vec3f(limit.x)), 1.0);
}
`;
