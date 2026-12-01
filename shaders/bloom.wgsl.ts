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

import fullscreen from './fullscreen.wgsl.ts';
import { POST_WGSL } from '../src/render/post-settings.ts';

export default /* wgsl */ `
${POST_WGSL}
${fullscreen}

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;
@group(0) @binding(2) var<uniform> post: Post;

fn lumaOf(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

fn tap(uv: vec2f, uvMax: vec2f) -> vec3f {
  return textureSampleLevel(src, srcSampler, min(uv, uvMax), 0.0).rgb;
}

// Five overlapping 2×2 boxes: the centre box (weight 1/2) and four corner boxes (1/8 each).
// With a tap spacing of one source texel the footprint is 6×6 texels.
fn down13(uv: vec2f, o: vec2f, uvMax: vec2f, karis: bool) -> vec3f {
  let a = tap(uv + vec2f(-2.0, -2.0) * o, uvMax);
  let b = tap(uv + vec2f( 0.0, -2.0) * o, uvMax);
  let c = tap(uv + vec2f( 2.0, -2.0) * o, uvMax);
  let d = tap(uv + vec2f(-2.0,  0.0) * o, uvMax);
  let e = tap(uv, uvMax);
  let f = tap(uv + vec2f( 2.0,  0.0) * o, uvMax);
  let g = tap(uv + vec2f(-2.0,  2.0) * o, uvMax);
  let h = tap(uv + vec2f( 0.0,  2.0) * o, uvMax);
  let i = tap(uv + vec2f( 2.0,  2.0) * o, uvMax);
  let j = tap(uv + vec2f(-1.0, -1.0) * o, uvMax);
  let k = tap(uv + vec2f( 1.0, -1.0) * o, uvMax);
  let l = tap(uv + vec2f(-1.0,  1.0) * o, uvMax);
  let m = tap(uv + vec2f( 1.0,  1.0) * o, uvMax);
  let b0 = (j + k + l + m) * 0.25;
  let b1 = (a + b + d + e) * 0.25;
  let b2 = (b + c + e + f) * 0.25;
  let b3 = (d + e + g + h) * 0.25;
  let b4 = (e + f + h + i) * 0.25;
  if (!karis) { return b0 * 0.5 + (b1 + b2 + b3 + b4) * 0.125; }
  let w0 = 0.5 / (1.0 + lumaOf(b0));
  let w1 = 0.125 / (1.0 + lumaOf(b1));
  let w2 = 0.125 / (1.0 + lumaOf(b2));
  let w3 = 0.125 / (1.0 + lumaOf(b3));
  let w4 = 0.125 / (1.0 + lumaOf(b4));
  return (b0 * w0 + b1 * w1 + b2 * w2 + b3 * w3 + b4 * w4) / (w0 + w1 + w2 + w3 + w4);
}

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
