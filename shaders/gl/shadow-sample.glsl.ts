// Shadow lookups of the WebGL 2 forward programs: the GLSL ES 3.00 text of shaders/shadow-sample.wgsl.ts, function
// for function, against the same frame fields (shadowMatrices, shadowRects, shadowParams, shadowAtlas, cascadeSplits,
// cascadeInfo). The atlas is a DEPTH_COMPONENT32F array sampled through a sampler2DArrayShadow whose sampler compares
// GEQUAL with linear filtering (src/render/gl/shadows.ts), as WebGPU's comparison sampler does ('greater-equal'). The
// shadow pass draws each tile with clip y negated, so the atlas holds WebGPU's rows in the same texels and every
// sampling matrix and clamp rectangle is the WebGPU one.

import { LIGHT_POINT } from '../../src/render/lights.ts';

/** Needs the frame block and the forward fragment's declarations; declares the atlas sampler. */
export const SHADOW_SAMPLE_GLSL: string = `
uniform highp sampler2DArrayShadow shadowAtlas;

// shadow-sample.wgsl.ts shadowTap. The atlas has one level: texture() reads it wherever the light loops run.
float shadowTap(vec2 uv, vec4 rect, float page, float depth) {
  return texture(shadowAtlas, vec4(clamp(uv, rect.xy, rect.zw), page, depth));
}

// shadow-sample.wgsl.ts shadowPair: the separable three-texel tent [1, 2, 1] as linear taps, 2 × 2 compare taps.
const float SHADOW_KERNEL[5] = float[5](0.0, 1.0, 2.0, 1.0, 0.0);
vec4 shadowPair(int pair, vec2 fraction) {
  int i = pair * 2;
  vec2 left = mix(vec2(SHADOW_KERNEL[i + 1]), vec2(SHADOW_KERNEL[i]), fraction);
  vec2 right = mix(vec2(SHADOW_KERNEL[i + 2]), vec2(SHADOW_KERNEL[i + 1]), fraction);
  vec2 weight = left + right;
  return vec4(vec2(float(i) - 1.0) + right / weight, weight);
}

// shadow-sample.wgsl.ts shadowPcf.
float shadowPcf(uint view, vec3 P) {
  vec4 clip = frame.shadowMatrices[view] * vec4(P, 1.0);
  vec3 coord = clip.xyz / clip.w;
  vec2 grid = coord.xy * frame.shadowAtlas.x + 0.5;
  vec2 origin = floor(grid) - 0.5;
  vec2 phase = fract(grid);
  vec4 taps[2] = vec4[2](shadowPair(0, phase), shadowPair(1, phase));
  vec4 rect = frame.shadowRects[view];
  float page = frame.shadowParams[view].x;
  float result = 0.0;
  for (int y = 0; y < 2; y++) {
    for (int x = 0; x < 2; x++) {
      vec2 uv = (origin + vec2(taps[x].x, taps[y].y)) * frame.shadowAtlas.y;
      result += taps[x].z * taps[y].w * shadowTap(uv, rect, page, coord.z);
    }
  }
  return result / 16.0;
}

// shadow-sample.wgsl.ts cubeFaceOf: +X −X +Y −Y +Z −Z (shadow-math.ts cubeFace).
uint cubeFaceOf(vec3 d) {
  vec3 a = abs(d);
  if (a.x >= a.y && a.x >= a.z) { return d.x >= 0.0 ? 0u : 1u; }
  if (a.y >= a.z) { return d.y >= 0.0 ? 2u : 3u; }
  return d.z >= 0.0 ? 4u : 5u;
}

// shadow-sample.wgsl.ts offsetLookup: towards the light by depthBias texels times the depth slope, from 1 to 4.
float offsetLookup(uint view, vec3 P, vec3 ng, vec3 L, float texel) {
  vec4 par = frame.shadowParams[view];
  float nol = clamp(dot(ng, L), 0.05, 1.0);
  float slope = clamp(sqrt(1.0 - nol * nol) / nol, 1.0, 4.0);
  return shadowPcf(view, P + ng * (par.z * texel) + L * (par.w * texel * slope));
}

// shadow-sample.wgsl.ts localShadow: spot and point lights.
float localShadow(uvec4 info, vec3 P, vec3 ng, vec3 L, vec3 toLight, float dist) {
  uint view = (info.z & 63u) - 1u;
  if (info.x == ${LIGHT_POINT}u) { view += cubeFaceOf(-toLight); }
  return mix(offsetLookup(view, P, ng, L, frame.shadowParams[view].y * dist), 1.0, float(info.z >> 8u) / 255.0);
}

// shadow-sample.wgsl.ts cascadeShadow: the cascade by view depth, the last part of each cross-faded into the next.
float cascadeShadow(uint first, vec3 P, vec3 ng, vec3 L, float viewDepth) {
  uint count = uint(frame.cascadeInfo.x);
  uint i = 0u;
  for (; i < count; i++) {
    if (viewDepth < frame.cascadeSplits[i]) { break; }
  }
  if (i >= count) { return 1.0; }
  float s = offsetLookup(first + i, P, ng, L, frame.shadowParams[first + i].y);
  float start = frame.cascadeInfo.z;
  if (i > 0u) { start = frame.cascadeSplits[i - 1u]; }
  float end = frame.cascadeSplits[i];
  float band = max((end - start) * frame.cascadeInfo.y, 1e-4);
  float w = (viewDepth - (end - band)) / band;
  if (w > 0.0) {
    float next = 1.0;
    if (i + 1u < count) { next = offsetLookup(first + i + 1u, P, ng, L, frame.shadowParams[first + i + 1u].y); }
    s = mix(s, next, w);
  }
  return s;
}
`;
