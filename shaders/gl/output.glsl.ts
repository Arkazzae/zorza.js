// Output pass of the WebGL 2 renderer: shaders/output.wgsl.ts fs_output at full render scale with its exposure,
// tone mapping, sRGB encoding and dither stages; the other stages (sharpening, depth of field, bloom, vignette,
// LUT, grain, auto exposure) are not drawn on WebGL 2 yet, and the renderer reports their settings as unused.
//
// The scene target and the canvas have the same size and both GL origins are bottom-left, so the pixel at
// gl_FragCoord reads the scene texel at gl_FragCoord. The dither noise is a function of the pixel position,
// which WebGPU counts from the top: the y it is given here is the canvas height minus gl_FragCoord.y, so both
// backends add the same noise to the same pixel.

import { GLSL_HEADER } from './common.glsl.ts';
import TONEMAP_GLSL from './tonemap.glsl.ts';

export const OUTPUT_VERTEX_GLSL: string = `${GLSL_HEADER}
// fullscreen.wgsl.ts vs_fullscreen: one triangle over the viewport.
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p.x * 2.0 - 1.0, p.y * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const OUTPUT_FRAGMENT_GLSL: string = `${GLSL_HEADER}
uniform highp sampler2D sceneColor;
// x exposure, y dither amplitude (LSB), z canvas height in pixels, w 1 when the scene target holds compressed range
// (forward.glsl.ts RANGE_COMPRESSED: an 8-bit target), 0 when it holds scene-linear values.
uniform vec4 outputParams;
// The tone mapper (post-tonemap.ts TONEMAP_*).
uniform uint toneMapper;
${TONEMAP_GLSL}
layout(location = 0) out vec4 fragColor;

// Interleaved gradient noise (Jimenez 2014), in [0, 1).
float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  vec3 hdr = texelFetch(sceneColor, ivec2(gl_FragCoord.xy), 0).rgb;
  // The inverse of c / (1 + max(c)): y / (1 − max(y)), at most 256 at the top code.
  if (outputParams.w > 0.0) { hdr /= max(1.0 - max(hdr.r, max(hdr.g, hdr.b)), 1.0 / 256.0); }
  vec3 srgb = sceneToDisplay(hdr, outputParams.x, toneMapper);
  if (outputParams.y > 0.0) {
    vec2 p = vec2(gl_FragCoord.x, outputParams.z - gl_FragCoord.y);
    float noise = ign(p) + ign(p + vec2(37.0, 17.0)) - 1.0;
    srgb += noise * (outputParams.y / 255.0);
  }
  fragColor = vec4(srgb, 1.0);
}
`;
