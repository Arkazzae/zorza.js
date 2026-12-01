// Mip chain downsample: each level is a bilinear 2×2 box of the level above.
// sRGB textures are filtered in linear space because sampling decodes and the
// render target encodes.

import fullscreen from './fullscreen.wgsl.ts';

export default /* wgsl */ `
${fullscreen}

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;

@fragment
fn fs_downsample(v: FullscreenOut) -> @location(0) vec4f {
  return textureSampleLevel(src, srcSampler, v.uv, 0.0);
}
` as string;
