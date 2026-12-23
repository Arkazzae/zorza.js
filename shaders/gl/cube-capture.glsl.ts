// The GLSL twin of shaders/cube-capture.wgsl.ts (src/render/gl/cube-capture.ts).

import { GLSL_HEADER } from './common.glsl.ts';

export const CUBE_CAPTURE_FRAGMENT_GLSL: string = `${GLSL_HEADER}
uniform sampler2D face;
uniform float limit;
out vec4 color_out;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 c = texelFetch(face, ivec2(textureSize(face, 0).x - 1 - p.x, p.y), 0).rgb;
  color_out = vec4(clamp(c, vec3(0.0), vec3(limit)), 1.0);
}
`;
