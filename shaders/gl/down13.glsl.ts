// The 13-tap downsample of shaders/gl/bloom.glsl.ts (downsample13.wgsl.ts) and the glass mip pass built on it, apart
// from the bloom chain: the forward programs' rough glass (gl/programs.ts) draws the glass mip pass, and the bloom chain
// (gl/bloom.ts) loads only when a scene or a frame turns bloom or auto exposure on.

import { PostStruct } from '../../src/render/post-settings.ts';
import { glslBlock } from '../../src/render/struct-layout.ts';
import { GLSL_HEADER } from './common.glsl.ts';

/** A post pass's fragment stage head: the post block, the source texture and the full-screen triangle's uv. */
export const POST_PASS_PREFIX: string = `${GLSL_HEADER}
${glslBlock(PostStruct, 'post')}
uniform highp sampler2D src;
in vec2 v_uv;
layout(location = 0) out vec4 fragColor;
`;

// downsample13.wgsl.ts.
export const DOWN13_GLSL: string = `
float lumaOf(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec3 tap(vec2 uv, vec2 uvMax) {
  return textureLod(src, min(uv, uvMax), 0.0).rgb;
}

// Five overlapping 2×2 boxes: the centre box (weight 1/2) and four corner boxes (1/8 each).
vec3 down13(vec2 uv, vec2 o, vec2 uvMax, bool karis) {
  vec3 a = tap(uv + vec2(-2.0, -2.0) * o, uvMax);
  vec3 b = tap(uv + vec2( 0.0, -2.0) * o, uvMax);
  vec3 c = tap(uv + vec2( 2.0, -2.0) * o, uvMax);
  vec3 d = tap(uv + vec2(-2.0,  0.0) * o, uvMax);
  vec3 e = tap(uv, uvMax);
  vec3 f = tap(uv + vec2( 2.0,  0.0) * o, uvMax);
  vec3 g = tap(uv + vec2(-2.0,  2.0) * o, uvMax);
  vec3 h = tap(uv + vec2( 0.0,  2.0) * o, uvMax);
  vec3 i = tap(uv + vec2( 2.0,  2.0) * o, uvMax);
  vec3 j = tap(uv + vec2(-1.0, -1.0) * o, uvMax);
  vec3 k = tap(uv + vec2( 1.0, -1.0) * o, uvMax);
  vec3 l = tap(uv + vec2(-1.0,  1.0) * o, uvMax);
  vec3 m = tap(uv + vec2( 1.0,  1.0) * o, uvMax);
  vec3 b0 = (j + k + l + m) * 0.25;
  vec3 b1 = (a + b + d + e) * 0.25;
  vec3 b2 = (b + c + e + f) * 0.25;
  vec3 b3 = (d + e + g + h) * 0.25;
  vec3 b4 = (e + f + h + i) * 0.25;
  if (!karis) { return b0 * 0.5 + (b1 + b2 + b3 + b4) * 0.125; }
  float w0 = 0.5 / (1.0 + lumaOf(b0));
  float w1 = 0.125 / (1.0 + lumaOf(b1));
  float w2 = 0.125 / (1.0 + lumaOf(b2));
  float w3 = 0.125 / (1.0 + lumaOf(b3));
  float w4 = 0.125 / (1.0 + lumaOf(b4));
  return (b0 * w0 + b1 * w1 + b2 * w2 + b3 * w3 + b4 * w4) / (w0 + w1 + w2 + w3 + w4);
}
`;

/**
 * glass-mip.wgsl.ts fs_glass_down: level i − 1 of opaqueColor (the texture's base level while the pass draws) into
 * level i. Only level 0 has texels past the rendered rectangle (bottom-left here), so its taps are clamped to it and
 * every smaller level is filled, the edge colour extended, so one uv reads every level of the glass's tap alike.
 */
export const GLASS_MIP_FRAGMENT_GLSL: string = `${POST_PASS_PREFIX}${DOWN13_GLSL}
void main() {
  vec2 size = vec2(textureSize(src, 0));
  vec2 uvMax = all(equal(size, post.sceneSize.xy)) ? post.sceneUv.zw : vec2(1.0);
  fragColor = vec4(down13(vec2(v_uv.x, 1.0 - v_uv.y), 1.0 / size, uvMax, false), 1.0);
}
`;
