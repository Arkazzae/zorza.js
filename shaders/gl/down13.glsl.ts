// The 13-tap downsample of shaders/gl/bloom.glsl.ts (downsample13.wgsl.ts) and the glass mip pass built on it, apart
// from the bloom chain: the forward programs' rough glass (gl/programs.ts) draws the glass mip pass, and the bloom chain
// (gl/bloom.ts) loads only when a scene or a frame turns bloom or auto exposure on.

import { PostStruct } from '../../src/render/post-settings.ts';
import { glslBlock } from '../../src/render/struct-layout.ts';
import { GLSL_HEADER } from './common.glsl.ts';
import { DOWN13_GLSL } from './down13-kernel.glsl.ts';

/** A post pass's fragment stage head: the post block, the source texture and the full-screen triangle's uv. */
export const POST_PASS_PREFIX: string = `${GLSL_HEADER}
${glslBlock(PostStruct, 'post')}
uniform highp sampler2D src;
in vec2 v_uv;
layout(location = 0) out vec4 fragColor;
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
