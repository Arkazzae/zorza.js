// Output pass of the WebGL 2 renderer: shaders/output.wgsl.ts fs_output, read from the same post uniform block
// (post-settings.ts PostStruct, written by writePostUniforms) and the frame block's exposure. The renderer sets the
// effect flags it draws: vignette, the colour LUT, grain, dither and the debug ramp, in WebGPU's order. Bloom, depth of
// field, auto exposure and the upscaling tap (render scale, sharpening) are not drawn on WebGL 2 yet: their flags stay
// clear, and the renderer reports their settings as unused.
//
// The scene is drawn at the canvas's size, so the pixel at gl_FragCoord reads the scene texel at gl_FragCoord (both GL
// origins are bottom-left). Everything else follows WebGPU's top-left convention: the full-screen triangle is
// fullscreen.wgsl.ts's, whose uv is (0, 0) at the top-left of the canvas (GL clip y +1 is its top row as well), and the
// pixel position the grain and dither hash is counted from the top, the canvas height minus gl_FragCoord.y, so both
// backends draw the same pattern on the same pixel.

import { DEBUG_RAMP_BANDS, DEBUG_RAMP_DARK, DEBUG_RAMP_EV_MIN, DEBUG_RAMP_EV_SPAN, DEBUG_RAMP_HUES, wgslFloat } from '../../src/render/post-tonemap.ts';
import {
  FLAG_AUTO_EXPOSURE, FLAG_BLOOM, FLAG_DEBUG_RAMP, FLAG_DISPLAY_COLOR, FLAG_DITHER, FLAG_DOF, FLAG_GRAIN, FLAG_LUT, FLAG_SHARPEN, FLAG_VIGNETTE,
  PostStruct,
} from '../../src/render/post-settings.ts';
import { glslBlock } from '../../src/render/struct-layout.ts';
import { FRAME_GLSL, GLSL_HEADER } from './common.glsl.ts';
import TONEMAP_GLSL from './tonemap.glsl.ts';

const f = wgslFloat;
const hues = DEBUG_RAMP_HUES.map(h => `vec3(${h.map(f).join(', ')})`).join(', ');

export const OUTPUT_VERTEX_GLSL: string = `${GLSL_HEADER}
out vec2 v_uv;
// fullscreen.wgsl.ts vs_fullscreen: one triangle over the viewport, uv (0, 0) at its top-left.
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
  v_uv = p;
}
`;

/**
 * The output fragment stage. `rangeCompressed`: the scene target holds c / (1 + max(c)) (forward.glsl.ts
 * RANGE_COMPRESSED: an 8-bit target), which the pass inverts first.
 */
export function outputFragmentGlsl(rangeCompressed: boolean): string {
  return `${GLSL_HEADER}${rangeCompressed ? '#define RANGE_COMPRESSED\n' : ''}
${FRAME_GLSL}
${glslBlock(PostStruct, 'post')}
const uint FLAG_BLOOM = ${FLAG_BLOOM}u;
const uint FLAG_LUT = ${FLAG_LUT}u;
const uint FLAG_VIGNETTE = ${FLAG_VIGNETTE}u;
const uint FLAG_GRAIN = ${FLAG_GRAIN}u;
const uint FLAG_DITHER = ${FLAG_DITHER}u;
const uint FLAG_SHARPEN = ${FLAG_SHARPEN}u;
const uint FLAG_DOF = ${FLAG_DOF}u;
const uint FLAG_AUTO_EXPOSURE = ${FLAG_AUTO_EXPOSURE}u;
const uint FLAG_DEBUG_RAMP = ${FLAG_DEBUG_RAMP}u;
const uint FLAG_DISPLAY_COLOR = ${FLAG_DISPLAY_COLOR}u;
uniform highp sampler2D sceneColor;
// Colour grading LUT, display-encoded in and out (post-lut.ts), filtered linearly and clamped on every axis.
uniform highp sampler3D lutTex;
${TONEMAP_GLSL}
in vec2 v_uv;
layout(location = 0) out vec4 fragColor;

vec3 debugRamp(vec2 uv) {
  uint band = min(uint(uv.y * ${DEBUG_RAMP_BANDS}.0), ${DEBUG_RAMP_BANDS - 1}u);
  if (band == ${DEBUG_RAMP_BANDS - 1}u) { return vec3(uv.x * ${f(DEBUG_RAMP_DARK)}); }
  vec3 hues[${DEBUG_RAMP_HUES.length}] = vec3[${DEBUG_RAMP_HUES.length}](${hues});
  return hues[band] * exp2(${f(DEBUG_RAMP_EV_MIN)} + ${f(DEBUG_RAMP_EV_SPAN)} * uv.x);
}

// Interleaved gradient noise (Jimenez 2014), in [0, 1).
float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// pcg3d (Jarzynski & Olano 2020) → [0, 1). GLSL's uint arithmetic wraps as WGSL's u32 does.
float hash01(uvec3 p) {
  uvec3 v = p * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> uvec3(16u);
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return float(v.x >> 8u) * (1.0 / 16777216.0);
}

void main() {
  uint flags = post.mode.y;
  bool debugRampOn = (flags & FLAG_DEBUG_RAMP) != 0u;
  bool displayColor = (flags & FLAG_DISPLAY_COLOR) != 0u && !debugRampOn;
  float expo = displayColor ? 1.0 : frame.exposure.x;
  vec3 hdr = texelFetch(sceneColor, ivec2(gl_FragCoord.xy), 0).rgb;
#ifdef RANGE_COMPRESSED
  // The inverse of c / (1 + max(c)): y / (1 − max(y)), at most 256 at the top code.
  hdr /= max(1.0 - max(hdr.r, max(hdr.g, hdr.b)), 1.0 / 256.0);
#endif
  if (debugRampOn) { hdr = debugRamp(v_uv); }
  if ((flags & FLAG_VIGNETTE) != 0u) {
    // 1 at the centre, 1 − vignette in the corners, quartic in the aspect-corrected radius.
    vec2 d = (v_uv - 0.5) * vec2(post.misc.y, 1.0);
    float r2 = dot(d, d) / (0.25 * (post.misc.y * post.misc.y + 1.0));
    hdr *= 1.0 - post.grade.y * r2 * r2;
  }
  vec3 srgb = hdr;
  if (!displayColor) { srgb = sceneToDisplay(hdr, expo, post.mode.x); }
  if ((flags & FLAG_LUT) != 0u) {
    float n = post.misc.x;
    vec3 graded = textureLod(lutTex, srgb * ((n - 1.0) / n) + 0.5 / n, 0.0).rgb;
    srgb = mix(srgb, graded, post.grade.x);
  }
  // The pixel's centre counted from the top row, as WebGPU's position is.
  vec2 p = vec2(gl_FragCoord.x, frame.output_.y - gl_FragCoord.y);
  if ((flags & FLAG_GRAIN) != 0u) {
    // Monochrome, triangular-distributed grain, strongest in the midtones like film.
    uvec2 q = uvec2(p);
    float g = hash01(uvec3(q, post.mode.z)) + hash01(uvec3(q, post.mode.z ^ 0x9e3779b9u)) - 1.0;
    float l = dot(srgb, vec3(0.2126, 0.7152, 0.0722));
    srgb += g * post.grade.z * mix(0.35, 1.0, 4.0 * l * (1.0 - l));
  }
  if ((flags & FLAG_DITHER) != 0u) {
    // Triangular-PDF dither of ±amplitude LSB, static in screen space.
    float noise = ign(p) + ign(p + vec2(37.0, 17.0)) - 1.0;
    srgb += noise * (post.grade.w / 255.0);
  }
  fragColor = vec4(srgb, 1.0);
}
`;
}
