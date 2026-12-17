// The 13-tap downsample of shaders/gl/bloom.glsl.ts (downsample13.wgsl.ts) and the glass mip pass built on it, apart
// from the bloom chain: the forward programs' rough glass (gl/programs.ts) draws the glass mip pass, and the bloom chain
// (gl/bloom.ts) loads only when a scene or a frame turns bloom or auto exposure on.

import { PostStruct } from '../../src/render/post-settings.ts';
import { glslBlock } from '../../src/render/gl/struct-glsl.ts';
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
 * level i. Level zero holds the rendered rectangle at bottom left. Level one resamples it to fill the texture.
 */
export const GLASS_MIP_FRAGMENT_GLSL: string = `${POST_PASS_PREFIX}${DOWN13_GLSL}
void main() {
  vec2 size = vec2(textureSize(src, 0));
  vec4 rect = all(equal(size, post.sceneSize.xy)) ? post.sceneUv : vec4(1.0);
  fragColor = vec4(down13(vec2(v_uv.x, 1.0 - v_uv.y) * rect.xy, rect.xy / size, rect.zw, false), 1.0);
}
`;
