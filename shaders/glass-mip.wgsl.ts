import { POST_WGSL } from '../src/render/post-settings.ts';
import downsample13 from './downsample13.wgsl.ts';
import fullscreen from './fullscreen.wgsl.ts';

export default /* wgsl */ `
${POST_WGSL}
${fullscreen}

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;
@group(0) @binding(2) var<uniform> post: Post;
${downsample13}
@fragment
fn fs_glass_down(v: FullscreenOut) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(src));
  // Only level 0 can have untouched texels outside the render rectangle. Fill all of the smaller levels,
  // extending the edge colour, so the same normalized UV works at every level of the glass sample.
  let uvMax = select(vec2f(1.0), post.sceneUv.zw, all(size == post.sceneSize.xy));
  return vec4f(down13(v.uv, 1.0 / size, uvMax, false), 1.0);
}
` as string;
