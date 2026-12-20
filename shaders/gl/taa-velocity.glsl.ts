// The camera's motion for the temporal resolve on WebGL 2 (src/render/gl/taa.ts): shaders/taa-velocity.wgsl.ts
// fs_camera_velocity line for line. For each pixel of the render rectangle the single-sample scene depth gives its
// point, which last frame's unjittered view-projection puts where the pixel was; the target holds current minus
// previous in pixels of the scene target, y down, and TAA_INVALID_VELOCITY where no previous position exists. The
// background (depth 0, reverse-Z) is left to the resolve, which reprojects it through its own matrix.
//
// Rows: as in gl/taa.glsl.ts, a GL target holds its rendered rectangle in rows [0, height) from the bottom, so the
// top-down pixel of a fragment is (gl_FragCoord.x, rect.y − gl_FragCoord.y) and the depth and the velocity sit in the
// fragment's own row. Every value is WebGPU's (velocities y down, depth reverse-Z z / w, NDC y up), so the resolve and
// the CPU twin (src/render/taa-math.ts) serve both backends. Drawn with OUTPUT_VERTEX_GLSL over the render rectangle.
//
// Inputs: the VelocityParams block (TAA_VELOCITY_PARAMS, the bytes WebGPU's uniform holds), sceneDepth (texelFetch
// .r). Output: RG velocity.

import { TAA_INVALID_VELOCITY, TAA_VELOCITY_PARAMS } from '../../src/render/taa-math.ts';
import { glslBlock } from '../../src/render/gl/struct-glsl.ts';
import { GLSL_HEADER } from './common.glsl.ts';

const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** The samplers the velocity pass reads, by uniform name. */
export const TAA_VELOCITY_GL_SAMPLERS = ['sceneDepth'] as const;

export const TAA_VELOCITY_FRAGMENT_GLSL: string = `${GLSL_HEADER}
${glslBlock(TAA_VELOCITY_PARAMS, 'vel')}uniform highp sampler2D sceneDepth;
layout(location = 0) out vec4 fragColor;

void main() {
  float d = texelFetch(sceneDepth, ivec2(gl_FragCoord.xy), 0).r;
  if (d <= 0.0) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 size = vel.rect.xy;
  // The pixel's centre, top-down, and in NDC with the jitter it was drawn with taken out.
  vec2 p = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
  vec2 ndc = vec2(p.x / size.x * 2.0 - 1.0, 1.0 - p.y / size.y * 2.0) - vel.rect.zw;
  vec4 world = vel.invViewProj * vec4(ndc, d, 1.0);
  vec4 prev = vel.prevViewProj * vec4(world.xyz / world.w, 1.0);
  if (prev.w <= 0.0) {
    fragColor = vec4(${float(TAA_INVALID_VELOCITY)}, 0.0, 0.0, 0.0);
    return;
  }
  vec2 q = prev.xy / prev.w;
  vec2 was = vec2((q.x * 0.5 + 0.5) * size.x, (0.5 - q.y * 0.5) * size.y);
  vec2 motion = p - was - vec2(vel.rect.z * 0.5 * size.x, -vel.rect.w * 0.5 * size.y);
  fragColor = vec4(min(motion.x, ${float(TAA_INVALID_VELOCITY)}), motion.y, 0.0, 0.0);
}
`;
