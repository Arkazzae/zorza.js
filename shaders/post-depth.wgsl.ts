// MSAA depth → single-sample depth (WebGPU has no depth resolve). Keeps the
// nearest sample of each pixel (reverse-Z: the largest value), not sample 0:
// the resolved colour of an edge pixel contains the foreground, so the depth
// that labels it must be the foreground's too, or a bright in-focus edge is
// treated as background and smeared by depth of field. Drawn over the rendered
// sub-rectangle only.

import fullscreen from './fullscreen.wgsl.ts';

export default /* wgsl */ `
${fullscreen}

@group(0) @binding(0) var depthMs: texture_depth_multisampled_2d;

@fragment
fn fs_resolve_depth(v: FullscreenOut) -> @builtin(frag_depth) f32 {
  let p = vec2i(v.position.xy);
  var d = textureLoad(depthMs, p, 0);
  for (var i = 1; i < i32(textureNumSamples(depthMs)); i++) { d = max(d, textureLoad(depthMs, p, i)); }
  return d;
}
` as string;
