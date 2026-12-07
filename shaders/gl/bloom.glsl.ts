// GLSL text of shaders/bloom.wgsl.ts (with downsample13.wgsl.ts) and shaders/post-exposure.wgsl.ts for the WebGL 2
// renderer (src/render/gl/bloom.ts): the same 13-tap downsample with the Karis average on the first level, the same
// 3×3 tent upsample blended into the level above with the blend constant, and the same metering and adaptation.
//
// Every GL texture here holds its rows from the bottom up, so the passes sample in GL texture coordinates: the
// full-screen triangle's uv (top-left origin, output.glsl.ts) with its y turned over. The scene's rendered
// sub-rectangle starts at its texture's first row as well, so the first downsample scales and clamps it as WebGPU does.
// The 13 taps, the tent and the metering grid are symmetric top to bottom, so the turned rows change nothing else.

import { editText } from '../edit-text.ts';
import { DOWN13_GLSL, POST_PASS_PREFIX as PREFIX } from './down13.glsl.ts';

export type BloomStage = 'first' | 'down' | 'up';

const MAIN: Record<BloomStage, string> = {
  // Scene (rendered sub-rectangle) → level 0. Non-finite or negative scene values would spread over the whole chain.
  first: `
float finite(float c, float m) { return !isnan(c) && c >= 0.0 ? m : 0.0; }

void main() {
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec3 c = down13(uv * post.sceneUv.xy, post.bloom.zw, post.sceneUv.zw, true);
  vec3 m = min(c, vec3(65000.0));
  fragColor = vec4(finite(c.r, m.r), finite(c.g, m.g), finite(c.b, m.b), 1.0);
}
`,
  // Level i − 1 → level i.
  down: `
void main() {
  vec2 o = 1.0 / vec2(textureSize(src, 0));
  fragColor = vec4(down13(vec2(v_uv.x, 1.0 - v_uv.y), o, vec2(1.0), false), 1.0);
}
`,
  // Level i + 1 → blended into level i (3×3 tent on the smaller level).
  up: `
void main() {
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec2 o = 1.0 / vec2(textureSize(src, 0));
  vec2 one = vec2(1.0);
  vec3 s = tap(uv, one) * 4.0;
  s += (tap(uv + vec2(-o.x, 0.0), one) + tap(uv + vec2(o.x, 0.0), one)
      + tap(uv + vec2(0.0, -o.y), one) + tap(uv + vec2(0.0, o.y), one)) * 2.0;
  s += tap(uv - o, one) + tap(uv + o, one) + tap(uv + vec2(o.x, -o.y), one) + tap(uv + vec2(-o.x, o.y), one);
  fragColor = vec4(s * (1.0 / 16.0), 1.0);
}
`,
};

/**
 * The fragment stage of one bloom pass. `transparent`: a transparent canvas's downsamples also carry the scene's coverage
 * in alpha (bloom.wgsl.ts BLOOM_TRANSPARENT_WGSL); its upsample is the opaque one.
 */
export function bloomFragmentGlsl(stage: BloomStage, transparent = false): string {
  const text = `${PREFIX}${DOWN13_GLSL}${MAIN[stage]}`;
  if (!transparent || stage === 'up') return text;
  return editText(text, [...TRANSPARENT_BLOOM_EDITS[stage]], `bloom.glsl.ts transparent ${stage}`);
}

const ALPHA_GLSL = `
// A transparent canvas: the scene's coverage with down13's box weights (bloom.wgsl.ts BLOOM_TRANSPARENT_WGSL).
float tapA(vec2 uv, vec2 uvMax) { return textureLod(src, min(uv, uvMax), 0.0).a; }

float down13Alpha(vec2 uv, vec2 o, vec2 uvMax) {
  float centre = tapA(uv + vec2(-1.0, -1.0) * o, uvMax) + tapA(uv + vec2(1.0, -1.0) * o, uvMax)
    + tapA(uv + vec2(-1.0, 1.0) * o, uvMax) + tapA(uv + vec2(1.0, 1.0) * o, uvMax);
  float corners = tapA(uv + vec2(-2.0, -2.0) * o, uvMax) + tapA(uv + vec2(2.0, -2.0) * o, uvMax)
    + tapA(uv + vec2(-2.0, 2.0) * o, uvMax) + tapA(uv + vec2(2.0, 2.0) * o, uvMax);
  float edges = tapA(uv + vec2(0.0, -2.0) * o, uvMax) + tapA(uv + vec2(-2.0, 0.0) * o, uvMax)
    + tapA(uv + vec2(2.0, 0.0) * o, uvMax) + tapA(uv + vec2(0.0, 2.0) * o, uvMax);
  return centre * 0.125 + corners * (1.0 / 32.0) + edges * (2.0 / 32.0) + tapA(uv, uvMax) * (4.0 / 32.0);
}
`;

const TRANSPARENT_BLOOM_EDITS: Record<'first' | 'down', readonly (readonly [string, string, number])[]> = {
  first: [
    ['\nvoid main() {', `${ALPHA_GLSL}\nvoid main() {`, 1],
    ['  fragColor = vec4(finite(c.r, m.r), finite(c.g, m.g), finite(c.b, m.b), 1.0);',
      '  fragColor = vec4(finite(c.r, m.r), finite(c.g, m.g), finite(c.b, m.b), down13Alpha(uv * post.sceneUv.xy, post.bloom.zw, post.sceneUv.zw));', 1],
  ],
  down: [
    ['\nvoid main() {', `${ALPHA_GLSL}\nvoid main() {`, 1],
    ['  fragColor = vec4(down13(vec2(v_uv.x, 1.0 - v_uv.y), o, vec2(1.0), false), 1.0);',
      '  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);\n  fragColor = vec4(down13(uv, o, vec2(1.0), false), down13Alpha(uv, o, vec2(1.0)));', 1],
  ],
};

/**
 * Auto exposure: one fragment into a 1×1 RGBA32F state texture, reading the previous one (`state`, the WebGPU storage
 * buffer's four floats as one texel: adapted log2 luminance, multiplier, 1 once initialised, metered log2 luminance)
 * and the smallest bloom level (`src`).
 */
export const EXPOSURE_FRAGMENT_GLSL: string = `${PREFIX}
uniform highp sampler2D state;
const uint GRID = 16u;

void main() {
  float sum = 0.0;
  float wsum = 0.0;
  for (uint y = 0u; y < GRID; y++) {
    for (uint x = 0u; x < GRID; x++) {
      vec2 uv = (vec2(float(x), float(y)) + 0.5) / float(GRID);
      vec3 c = textureLod(src, uv, 0.0).rgb;
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      float r = length(uv - 0.5) * 2.0;
      float w = 1.0 + 2.0 * clamp(1.0 - r, 0.0, 1.0);
      sum += log2(clamp(l, 1e-5, 6e4)) * w;
      wsum += w;
    }
  }
  float metered = sum / wsum;
  vec4 s = texelFetch(state, ivec2(0), 0);
  float prev = s.x;
  bool snap = post.exposure.w > 0.5 || s.z < 0.5;
  float rate = metered > prev ? post.adapt.x : post.adapt.y;
  float k = 1.0 - exp(-post.adapt.z * rate);
  float adapted = snap ? metered : prev + (metered - prev) * k;
  fragColor = vec4(adapted, clamp(post.exposure.x / exp2(adapted), post.exposure.y, post.exposure.z), 1.0, metered);
}
`;

/** The meter of a transparent canvas: post-exposure.wgsl.ts EXPOSURE_TRANSPARENT_WGSL. */
export const EXPOSURE_TRANSPARENT_GLSL: string = editText(EXPOSURE_FRAGMENT_GLSL, [
  ['      vec3 c = textureLod(src, uv, 0.0).rgb;\n', '      vec4 texel = textureLod(src, uv, 0.0);\n      vec3 c = texel.rgb;\n', 1],
  ['      sum += log2(clamp(l, 1e-5, 6e4)) * w;\n      wsum += w;\n',
    '      if (texel.a > 0.0) {\n        sum += log2(clamp(l / texel.a, 1e-5, 6e4)) * w * texel.a;\n        wsum += w * texel.a;\n      }\n', 1],
  ['  float metered = sum / wsum;\n  vec4 s = texelFetch(state, ivec2(0), 0);\n',
    '  vec4 s = texelFetch(state, ivec2(0), 0);\n  float metered = wsum > 0.0 ? sum / wsum : s.x;\n', 1],
], 'bloom.glsl.ts transparent exposure');
