// Auto exposure: one fragment invocation (1×1 target, colour writes masked
// off) meters the smallest bloom level on a 16×16 grid, centre-weighted, as an
// average of log2 luminance, adapts the stored value towards it with separate
// rates for brighter and darker scenes, and stores the exposure multiplier the
// output pass reads. State lives in a 4-float storage buffer:
//   [0] adapted log2 luminance, [1] multiplier, [2] 1 once initialised, [3] metered log2 luminance.

import { editText } from './edit-text.ts';
import fullscreen from './fullscreen.wgsl.ts';
import { POST_WGSL } from '../src/render/post-settings.ts';

const EXPOSURE_WGSL: string = /* wgsl */ `
${POST_WGSL}
${fullscreen}

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;
@group(0) @binding(2) var<uniform> post: Post;
@group(0) @binding(3) var<storage, read_write> state: array<f32, 4>;

const GRID: u32 = 16u;

@fragment
fn fs_exposure(v: FullscreenOut) -> @location(0) vec4f {
  var sum = 0.0;
  var wsum = 0.0;
  for (var y = 0u; y < GRID; y++) {
    for (var x = 0u; x < GRID; x++) {
      let uv = (vec2f(f32(x), f32(y)) + 0.5) / f32(GRID);
      let c = textureSampleLevel(src, srcSampler, uv, 0.0).rgb;
      let l = dot(c, vec3f(0.2126, 0.7152, 0.0722));
      let r = length(uv - 0.5) * 2.0;
      let w = 1.0 + 2.0 * clamp(1.0 - r, 0.0, 1.0);
      sum += log2(clamp(l, 1e-5, 6e4)) * w;
      wsum += w;
    }
  }
  let metered = sum / wsum;
  let prev = state[0];
  let snap = post.exposure.w > 0.5 || state[2] < 0.5;
  let rate = select(post.adapt.y, post.adapt.x, metered > prev);
  let k = 1.0 - exp(-post.adapt.z * rate);
  let adapted = select(prev + (metered - prev) * k, metered, snap);
  state[0] = adapted;
  state[1] = clamp(post.exposure.x / exp2(adapted), post.exposure.y, post.exposure.z);
  state[2] = 1.0;
  state[3] = metered;
  return vec4f(0.0);
}
`;
export default EXPOSURE_WGSL;

/**
 * The meter of a transparent canvas (EngineOptions.transparent): the bloom chain holds premultiplied colour with the
 * scene's coverage in alpha (bloom.wgsl.ts BLOOM_TRANSPARENT_WGSL), so each texel meters its straight luminance,
 * weighted by its coverage: what nothing covered does not count. With nothing drawn, the adapted value holds.
 */
export const EXPOSURE_TRANSPARENT_WGSL: string = editText(EXPOSURE_WGSL, [
  ['      let c = textureSampleLevel(src, srcSampler, uv, 0.0).rgb;\n',
    '      let texel = textureSampleLevel(src, srcSampler, uv, 0.0);\n      let c = texel.rgb;\n', 1],
  ['      sum += log2(clamp(l, 1e-5, 6e4)) * w;\n      wsum += w;\n',
    '      if (texel.a > 0.0) {\n        sum += log2(clamp(l / texel.a, 1e-5, 6e4)) * w * texel.a;\n        wsum += w * texel.a;\n      }\n', 1],
  ['  let metered = sum / wsum;', '  let metered = select(state[0], sum / wsum, wsum > 0.0);', 1],
], 'post-exposure.wgsl.ts transparent');
