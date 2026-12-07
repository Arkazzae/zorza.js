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
import { editText } from './edit-text.ts';
import fullscreen from './fullscreen.wgsl.ts';
import { POST_WGSL } from '../src/render/post-settings.ts';

const BLOOM_WGSL: string = /* wgsl */ `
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
`;
export default BLOOM_WGSL;

/**
 * The bloom chain of a transparent canvas (EngineOptions.transparent): the downsamples also carry the scene's coverage in
 * alpha, for the auto exposure meter (post-exposure.wgsl.ts EXPOSURE_TRANSPARENT_WGSL). The colour is unchanged.
 */
export const BLOOM_TRANSPARENT_WGSL: string = editText(BLOOM_WGSL, [
  ['// Scene (rendered sub-rectangle) → bloom mip 0.', `// A transparent canvas: the scene's coverage with down13's box weights (no Karis average), kept in alpha so the auto
// exposure meter can weight each texel of the premultiplied chain by what covers it.
fn tapA(uv: vec2f, uvMax: vec2f) -> f32 { return textureSampleLevel(src, srcSampler, min(uv, uvMax), 0.0).a; }

fn down13Alpha(uv: vec2f, o: vec2f, uvMax: vec2f) -> f32 {
  let centre = tapA(uv + vec2f(-1.0, -1.0) * o, uvMax) + tapA(uv + vec2f(1.0, -1.0) * o, uvMax)
    + tapA(uv + vec2f(-1.0, 1.0) * o, uvMax) + tapA(uv + vec2f(1.0, 1.0) * o, uvMax);
  let corners = tapA(uv + vec2f(-2.0, -2.0) * o, uvMax) + tapA(uv + vec2f(2.0, -2.0) * o, uvMax)
    + tapA(uv + vec2f(-2.0, 2.0) * o, uvMax) + tapA(uv + vec2f(2.0, 2.0) * o, uvMax);
  let edges = tapA(uv + vec2f(0.0, -2.0) * o, uvMax) + tapA(uv + vec2f(-2.0, 0.0) * o, uvMax)
    + tapA(uv + vec2f(2.0, 0.0) * o, uvMax) + tapA(uv + vec2f(0.0, 2.0) * o, uvMax);
  return centre * 0.125 + corners * (1.0 / 32.0) + edges * (2.0 / 32.0) + tapA(uv, uvMax) * (4.0 / 32.0);
}

// Scene (rendered sub-rectangle) → bloom mip 0.`, 1],
  ['  return vec4f(safe, 1.0);', '  return vec4f(safe, down13Alpha(v.uv * post.sceneUv.xy, post.bloom.zw, post.sceneUv.zw));', 1],
  ['  return vec4f(down13(v.uv, o, vec2f(1.0), false), 1.0);', '  return vec4f(down13(v.uv, o, vec2f(1.0), false), down13Alpha(v.uv, o, vec2f(1.0)));', 1],
], 'bloom.wgsl.ts transparent');
