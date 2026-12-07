// Output pass of the WebGL 2 renderer: shaders/output.wgsl.ts fs_output, read from the same post uniform block
// (post-settings.ts PostStruct, written by writePostUniforms) and the frame block's exposure. The renderer sets the
// effect flags it draws: the upscaling tap with its sharpening, auto exposure, depth of field, the bloom mix, vignette,
// the colour LUT, grain, dither and the debug ramp, in WebGPU's order.
//
// Everything follows WebGPU's top-left convention: the full-screen triangle is fullscreen.wgsl.ts's, whose uv is (0, 0)
// at the top-left of the canvas (GL clip y +1 is its top row as well), and the pixel position the grain and dither hash
// is counted from the top, the canvas height minus gl_FragCoord.y, so both backends draw the same pattern on the same
// pixel. The scene target is the exception: GL draws the rendered sub-rectangle from the texture's first row, its
// bottom, where WebGPU draws it from its top, so the scene is sampled at (uv.x, 1 − uv.y) over the sub-rectangle. Drawn
// at the canvas's size, the pixel reads its own texel (texelFetch at gl_FragCoord, both GL origins bottom-left).

import { DEBUG_RAMP_BANDS, DEBUG_RAMP_DARK, DEBUG_RAMP_EV_MIN, DEBUG_RAMP_EV_SPAN, DEBUG_RAMP_HUES, wgslFloat } from '../../src/render/post-tonemap.ts';
import {
  FLAG_AUTO_EXPOSURE, FLAG_BLOOM, FLAG_DEBUG_RAMP, FLAG_DISPLAY_COLOR, FLAG_DITHER, FLAG_DOF, FLAG_GRAIN, FLAG_LUT, FLAG_SHARPEN, FLAG_VIGNETTE,
  PostStruct,
} from '../../src/render/post-settings.ts';
import { glslBlock } from '../../src/render/struct-layout.ts';
import { editText } from '../edit-text.ts';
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
 * RANGE_COMPRESSED: an 8-bit target), which the pass inverts first. `transparent`: the transparent canvas's variant,
 * output.wgsl.ts OUTPUT_TRANSPARENT_WGSL; a tap is made straight before it is decoded, since the compressed range
 * was premultiplied after compression.
 */
export function outputFragmentGlsl(rangeCompressed: boolean, transparent = false): string {
  const text = opaqueFragmentGlsl(rangeCompressed);
  return transparent ? editText(text, TRANSPARENT_EDITS, 'output.glsl.ts transparent') : text;
}

// Where a screen hook (src/render/gl/screen-hooks.ts) is composed into either variant of the fragment stage. Each
// occurs once in both; a change to one of these lines must keep the anchor, or composing fails at scene load.
/** main's first declaration: the hook's input, and a distort hook's uv, are made before it. */
export const GL_OUTPUT_MAIN_ANCHOR: string = '  vec3 hdr;\n';
/** The full-size test before the texel fetch: a distort hook that moves the pixel takes the filtered tap instead. */
export const GL_OUTPUT_FETCH_ANCHOR: string = 'all(equal(post.sceneSize.zw, frame.output_.xy))) {\n';
/** The scene, depth of field and bloom taps at the canvas uv (GL rows: 1 − y). */
export const GL_OUTPUT_SCENE_TAP: string = '    vec2 tc = vec2(v_uv.x, 1.0 - v_uv.y) * post.sceneUv.xy;\n';
export const GL_OUTPUT_DOF_TAP: string = '    vec2 u = vec2(v_uv.x, 1.0 - v_uv.y);\n';
export const GL_OUTPUT_BLOOM_TAP: string = 'textureLod(bloomTex, vec2(v_uv.x, 1.0 - v_uv.y), 0.0)';
/** After the bloom mix, before the debug ramp, vignette and exposure: grade. */
export const GL_OUTPUT_GRADE_ANCHOR: string = '  if (debugRampOn) { hdr = debugRamp(v_uv);';
/** After the LUT, before grain and dither: display. */
export const GL_OUTPUT_DISPLAY_ANCHOR: string = "  // The pixel's centre counted from the top row, as WebGPU's position is.\n";
/** main itself: the hook's text and its glue go before it. */
export const GL_OUTPUT_ENTRY_ANCHOR: string = '\nvoid main() {\n';

const TRANSPARENT_EDITS: readonly (readonly [string, string, number])[] = [
  [`vec3 sceneTap(vec2 tc) {
  return decodeScene(textureLod(sceneColor, min(tc, post.sceneUv.zw), 0.0).rgb);
}`, `// Premultiplied scene colour made straight; black where nothing was drawn.
vec3 straight(vec4 c) { return c.a > 0.0 ? c.rgb / c.a : vec3(0.0); }

vec3 sceneTap(vec2 tc) {
  return decodeScene(straight(textureLod(sceneColor, min(tc, post.sceneUv.zw), 0.0)));
}`, 1],
  ['  vec3 hdr;\n', '  vec3 hdr;\n  float alpha;\n', 1],
  ['    hdr = decodeScene(texelFetch(sceneColor, ivec2(gl_FragCoord.xy) - outputOrigin, 0).rgb);\n',
    '    vec4 texel = texelFetch(sceneColor, ivec2(gl_FragCoord.xy) - outputOrigin, 0);\n    hdr = decodeScene(straight(texel));\n    alpha = texel.a;\n', 1],
  ['    if ((flags & FLAG_SHARPEN) != 0u) { hdr = sharpenedTap(tc, expo); } else { hdr = sceneTap(tc); }\n',
    '    if ((flags & FLAG_SHARPEN) != 0u) { hdr = sharpenedTap(tc, expo); } else { hdr = sceneTap(tc); }\n' +
    '    alpha = textureLod(sceneColor, min(tc, post.sceneUv.zw), 0.0).a;\n', 1],
  ['  if (debugRampOn) { hdr = debugRamp(v_uv); }', '  if (debugRampOn) { hdr = debugRamp(v_uv); alpha = 1.0; }', 1],
  ['  fragColor = vec4(srgb, 1.0);', '  fragColor = vec4(clamp(srgb, 0.0, 1.0) * alpha, alpha);', 1],
];

function opaqueFragmentGlsl(rangeCompressed: boolean): string {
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
// Bound with a linear sampler: the upscaling tap filters it; texelFetch ignores the filter.
uniform highp sampler2D sceneColor;
// Colour grading LUT, display-encoded in and out (post-lut.ts), filtered linearly and clamped on every axis.
uniform highp sampler3D lutTex;
// Bloom level 0 (canvas space, gl/bloom.ts), filtered linearly.
uniform highp sampler2D bloomTex;
// Auto exposure state (gl/bloom.ts): one texel, y the exposure multiplier.
uniform highp sampler2D exposureState;
// Depth of field's half-resolution result (gl/dof.ts), premultiplied by its blend weight, filtered linearly.
uniform highp sampler2D dofTex;
${TONEMAP_GLSL}
in vec2 v_uv;
// A camera view (gl/views-gl.ts) draws in a rectangle of the canvas: where it starts in the window, which a full-size
// view's texel reads subtract, and the canvas height its pixel positions count from. 0 for a single-camera frame.
uniform ivec2 outputOrigin;
uniform float outputTop;
layout(location = 0) out vec4 fragColor;

// The scene colour as written, scene-linear.
vec3 decodeScene(vec3 c) {
#ifdef RANGE_COMPRESSED
  // The inverse of c / (1 + max(c)): y / (1 − max(y)), at most 256 at the top code.
  c /= max(1.0 - max(c.r, max(c.g, c.b)), 1.0 / 256.0);
#endif
  return c;
}

// tc: scene texture coordinates (GL rows), clamped to the centre of the last rendered texel as on WebGPU.
vec3 sceneTap(vec2 tc) {
  return decodeScene(textureLod(sceneColor, min(tc, post.sceneUv.zw), 0.0).rgb);
}

float maxOf(vec3 c) { return max(c.r, max(c.g, c.b)); }

// Upscaling tap: bilinear samples on the scene grid with contrast-adaptive sharpening (after AMD FidelityFX CAS), on
// exposed values in the reversible tone-mapped space c / (1 + max(c)), clamped to the min/max of the cross
// neighbourhood (output.wgsl.ts sharpenedTap; its cross is symmetric, so GL's rows counted upwards change nothing).
vec3 sharpenedTap(vec2 tc, float expo) {
  vec2 t = 1.0 / post.sceneSize.xy;
  float k = max(expo, 1e-8);
  vec3 c = sceneTap(tc) * k;
  vec3 n = sceneTap(tc - vec2(0.0, t.y)) * k;
  vec3 w = sceneTap(tc - vec2(t.x, 0.0)) * k;
  vec3 e = sceneTap(tc + vec2(t.x, 0.0)) * k;
  vec3 s = sceneTap(tc + vec2(0.0, t.y)) * k;
  c /= 1.0 + maxOf(c); n /= 1.0 + maxOf(n); w /= 1.0 + maxOf(w); e /= 1.0 + maxOf(e); s /= 1.0 + maxOf(s);
  vec3 mn = min(c, min(min(n, w), min(e, s)));
  vec3 mx = max(c, max(max(n, w), max(e, s)));
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-5)), vec3(0.0), vec3(1.0)));
  vec3 lobe = amp * post.misc.z;
  vec3 r = clamp((c + (n + w + e + s) * lobe) / (1.0 + 4.0 * lobe), mn, mx);
  return r / max(1.0 - maxOf(r), 1e-4) / k;
}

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
  if ((flags & FLAG_AUTO_EXPOSURE) != 0u) { expo *= texelFetch(exposureState, ivec2(0), 0).y; }
  vec3 hdr;
  if (all(equal(post.sceneSize.zw, post.sceneSize.xy)) && all(equal(post.sceneSize.zw, frame.output_.xy))) {
    hdr = decodeScene(texelFetch(sceneColor, ivec2(gl_FragCoord.xy) - outputOrigin, 0).rgb);
  } else {
    vec2 tc = vec2(v_uv.x, 1.0 - v_uv.y) * post.sceneUv.xy;
    if ((flags & FLAG_SHARPEN) != 0u) { hdr = sharpenedTap(tc, expo); } else { hdr = sceneTap(tc); }
  }
  if ((flags & FLAG_DOF) != 0u) {
    // 4 bilinear taps half a texel apart: a 3×3 tent over the half-resolution result (symmetric, so its rows turned
    // over change nothing). Premultiplied, so averaging cannot leak colour.
    vec2 o = 0.5 / vec2(textureSize(dofTex, 0));
    vec2 u = vec2(v_uv.x, 1.0 - v_uv.y);
    vec4 d = 0.25 * (textureLod(dofTex, u + vec2(-o.x, -o.y), 0.0) + textureLod(dofTex, u + vec2(o.x, -o.y), 0.0)
      + textureLod(dofTex, u + vec2(-o.x, o.y), 0.0) + textureLod(dofTex, u + vec2(o.x, o.y), 0.0));
    hdr = hdr * (1.0 - d.a) + d.rgb;
  }
  if ((flags & FLAG_BLOOM) != 0u) {
    hdr = mix(hdr, textureLod(bloomTex, vec2(v_uv.x, 1.0 - v_uv.y), 0.0).rgb, post.bloom.x);
  }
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
  vec2 p = vec2(gl_FragCoord.x, (outputTop > 0.0 ? outputTop : frame.output_.y) - gl_FragCoord.y);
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
