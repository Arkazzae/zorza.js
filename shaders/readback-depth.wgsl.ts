// The depth resolve of post-depth.wgsl.ts for zorzajs/readback, whole in one file: importing that one, or the fullscreen
// triangle it shares, would change how the published package splits and cost every first frame files. Loaded only for
// a depth read of a scene whose renderer has not made its own resolve. Nearest sample: the largest, in reverse-Z.

export default /* wgsl */ `
@vertex
fn vs_fullscreen(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}

@group(0) @binding(0) var depthMs: texture_depth_multisampled_2d;

@fragment
fn fs_resolve_depth(@builtin(position) at: vec4f) -> @builtin(frag_depth) f32 {
  let p = vec2i(at.xy);
  var d = textureLoad(depthMs, p, 0);
  for (var i = 1; i < i32(textureNumSamples(depthMs)); i++) { d = max(d, textureLoad(depthMs, p, i)); }
  return d;
}
` as string;
