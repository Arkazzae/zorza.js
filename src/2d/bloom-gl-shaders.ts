import { DOWN13_GLSL } from '../../shaders/gl/down13-kernel.glsl.ts';
import { UP9_GLSL } from '../../shaders/gl/up9.glsl.ts';

export const BLOOM_VERTEX_2D_GLSL: string = /* glsl */ `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  uv = p;
}
`;

const filterHeader = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D src;
in vec2 uv;
out vec4 outColor;
${DOWN13_GLSL}
`;

const finiteFirst = /* glsl */ `
float finiteChannel(float c) { return !isnan(c) && c >= 0.0 ? min(c, 65000.0) : 0.0; }
vec3 firstLevel() {
  vec3 c = down13(uv, 1.0 / vec2(textureSize(src, 0)), vec2(1.0), true);
  return vec3(finiteChannel(c.r), finiteChannel(c.g), finiteChannel(c.b));
}
`;

/** SDR: the chain sees only the emission target, so all of it feeds the bloom. */
export const BLOOM_FIRST_2D_GLSL: string = /* glsl */ `
${filterHeader}${finiteFirst}
void main() {
  outColor = vec4(firstLevel(), 1.0);
}
`.trimStart();

/**
 * HDR: the chain sees the whole linear scene, so only light above display white may feed it, as in the WebGPU filter
 * (bloom-webgpu-shaders.ts): nothing at or below a peak of 1.0, a quadratic knee over [1, 2], the excess past 1.5 above.
 */
export const BLOOM_FIRST_HDR_2D_GLSL: string = /* glsl */ `
${filterHeader}${finiteFirst}
void main() {
  vec3 c = firstLevel();
  float peak = max(c.r, max(c.g, c.b));
  float knee = clamp(peak - 1.0, 0.0, 1.0);
  outColor = vec4(c * (max(knee * knee * 0.5, peak - 1.5) / max(peak, 1e-4)), 1.0);
}
`.trimStart();

export const BLOOM_DOWN_2D_GLSL: string = /* glsl */ `
${filterHeader}
void main() {
  outColor = vec4(down13(uv, 1.0 / vec2(textureSize(src, 0)), vec2(1.0), false), 1.0);
}
`.trimStart();

export const BLOOM_UP_2D_GLSL: string = /* glsl */ `
${filterHeader}
${UP9_GLSL}
void main() {
  outColor = vec4(up9(uv, 1.0 / vec2(textureSize(src, 0))), 1.0);
}
`.trimStart();

export const BLOOM_PRESENT_2D_GLSL: string = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D src;
uniform highp sampler2D bloom;
uniform float strength;
uniform bool encodeSrgb;
in vec2 uv;
out vec4 outColor;
void main() {
  vec3 base = texelFetch(src, ivec2(gl_FragCoord.xy), 0).rgb;
  vec3 color = clamp(base + textureLod(bloom, uv, 0.0).rgb * strength, 0.0, 1.0);
  if (encodeSrgb) {
    color = mix(color * 12.92, 1.055 * pow(color, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), color));
  }
  outColor = vec4(color, 1.0);
}
`;
