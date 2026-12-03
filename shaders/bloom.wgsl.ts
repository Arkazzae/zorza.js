// Bloom chain (after Jimenez, "Next Generation Post Processing in Call of
// Duty: Advanced Warfare", 2014): a 13-tap downsample per level, the first one
// luminance-weighted per 2×2 box (Karis average) so a sub-pixel highlight
// cannot flicker the whole chain, then a 3×3 tent upsample that the pipeline
// blends into the next level up with the blend constant:
//   up[i] = (1 − radius) · down[i] + radius · tent(up[i + 1])
// so the weights of all levels sum to one (energy-conserving).
//
// The chain lives in canvas space: only the first downsample reads the scene
// through the dynamic-resolution uv scale and clamp.

import downsample13 from './downsample13.wgsl.ts';
import fullscreen from './fullscreen.wgsl.ts';
import { POST_WGSL } from '../src/render/post-settings.ts';

export default /* wgsl */ `
${POST_WGSL}
${fullscreen}

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;
@group(0) @binding(2) var<uniform> post: Post;
${downsample13}
// Scene (rendered sub-rectangle) → bloom mip 0.
@fragment
fn fs_bloom_first(v: FullscreenOut) -> @location(0) vec4f {
  // Non-finite scene values (a NaN from a degenerate normal, say) would spread over the whole chain.
  let c = down13(v.uv * post.sceneUv.xy, post.bloom.zw, post.sceneUv.zw, true);
  let safe = select(vec3f(0.0), min(c, vec3f(65000.0)), (c == c) & (c >= vec3f(0.0)));
  return vec4f(safe, 1.0);
}

// Mip i − 1 → mip i.
@fragment
fn fs_bloom_down(v: FullscreenOut) -> @location(0) vec4f {
  let o = 1.0 / vec2f(textureDimensions(src));
  return vec4f(down13(v.uv, o, vec2f(1.0), false), 1.0);
}

// Mip i + 1 → blended into mip i (3×3 tent on the smaller level).
@fragment
fn fs_bloom_up(v: FullscreenOut) -> @location(0) vec4f {
  let o = 1.0 / vec2f(textureDimensions(src));
  let one = vec2f(1.0);
  var s = tap(v.uv, one) * 4.0;
  s += (tap(v.uv + vec2f(-o.x, 0.0), one) + tap(v.uv + vec2f(o.x, 0.0), one)
      + tap(v.uv + vec2f(0.0, -o.y), one) + tap(v.uv + vec2f(0.0, o.y), one)) * 2.0;
  s += tap(v.uv - o, one) + tap(v.uv + o, one) + tap(v.uv + vec2f(o.x, -o.y), one) + tap(v.uv + vec2f(-o.x, o.y), one);
  return vec4f(s * (1.0 / 16.0), 1.0);
}
` as string;
