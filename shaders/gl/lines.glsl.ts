// GLSL text of shaders/lines.wgsl.ts for the WebGL 2 renderer (src/render/gl/lines.ts): the same quads, sizes in
// output pixels, coverage at the edges and near-plane clipping, computed in WebGPU's clip space and turned into GL's
// at the end (CLIP_GLSL glClip); frame.output is frame.output_ in GLSL, where output is a reserved word. GLSL ES 3.00 has no screen-linear varyings: the offset from the mark's centre
// travels multiplied by w, with w beside it, so their perspective-correct quotient is linear on screen. A fog program
// (a set of a scene with fog) declares the fog frame block in both stages and mixes the colour as lines.wgsl.ts does
// with applyFog over its premultiplied colour.

import { editText } from '../edit-text.ts';
import { glslBlock } from '../../src/render/gl/struct-glsl.ts';
import { LineSetStruct } from '../../src/render/bindings.ts';
import { CLIP_GLSL, FOG_GLSL, FRAME_FOG_GLSL, FRAME_GLSL, GLSL_HEADER, VIEW_GLSL } from './common.glsl.ts';
import TONEMAP_GLSL from './tonemap.glsl.ts';

export type GlLineShape = 'segment' | 'round' | 'square';

/**
 * The vertex texts' position lines a line hook rewrites (src/render/gl/hooks.ts hookLineGlsl; line-hooks.ts's WGSL
 * anchors): a point's centre, a segment's two ends, and the entry, before which the hook's text goes.
 */
export const GL_LINE_POINT_ANCHOR: string = 'vec4 clip = frame.viewProj * (lineSet.world * vec4(a0.xyz, 1.0));';
export const GL_LINE_SEGMENT_A_ANCHOR: string = 'vec4 p0 = frame.viewProj * (lineSet.world * vec4(a0.xyz, 1.0));';
export const GL_LINE_SEGMENT_B_ANCHOR: string = 'vec4 p1 = frame.viewProj * (lineSet.world * vec4(a1.xyz, 1.0));';
export const GL_LINE_ENTRY_ANCHOR: string = '\nvoid main() {';

const SHARED = `
${FRAME_GLSL}
${glslBlock(LineSetStruct, 'lineSet')}
`;

const VERTEX_COMMON = `${GLSL_HEADER}${SHARED}${CLIP_GLSL}
layout(location = 0) in vec4 a0;
layout(location = 1) in vec4 a1;
layout(location = 2) in vec4 a2;
layout(location = 3) in vec4 a3;
out vec4 v_color;
// The offset from the mark's centre in internal pixels, times w, and w (see above).
out vec3 v_offsetW;
flat out float v_half;

vec2 quadCorner(int k) {
  return vec2((k & 1) != 0 ? 1.0 : -1.0, (k & 2) != 0 ? 1.0 : -1.0);
}
float halfSize() { return lineSet.size.x * frame.exposure.w * 0.5; }
vec2 pixelsToClip() { return 2.0 * frame.output_.zw / frame.exposure.w; }
const vec4 NOWHERE = vec4(0.0, 0.0, -1.0, 1.0);
`;

const POINT_VERTEX = `${VERTEX_COMMON}
void main() {
  vec2 c = quadCorner(gl_VertexID);
  vec4 clip = frame.viewProj * (lineSet.world * vec4(a0.xyz, 1.0));
  bool inside = clip.w > 0.0 && clip.z <= clip.w && clip.z >= 0.0;
  float h = halfSize();
  float reach = h + 0.5;
  clip.xy += c * reach * pixelsToClip() * clip.w;
  vec4 p = inside ? clip : NOWHERE;
  gl_Position = glClip(p);
  v_color = a1;
  v_offsetW = vec3(c * reach * p.w, p.w);
  v_half = h;
}
`;

const SEGMENT_VERTEX = `${VERTEX_COMMON}
void main() {
  vec4 p0 = frame.viewProj * (lineSet.world * vec4(a0.xyz, 1.0));
  vec4 p1 = frame.viewProj * (lineSet.world * vec4(a1.xyz, 1.0));
  vec4 c0 = a2;
  vec4 c1 = a3;
  bool visible = true;
  for (int plane = 0; plane < 2; plane++) {
    float d0 = plane == 0 ? p0.w - p0.z : p0.z;
    float d1 = plane == 0 ? p1.w - p1.z : p1.z;
    if (d0 < 0.0 && d1 < 0.0) {
      visible = false;
    } else if (d0 < 0.0) {
      float t = d0 / (d0 - d1);
      p0 = mix(p0, p1, t);
      c0 = mix(c0, c1, t);
    } else if (d1 < 0.0) {
      float t = d1 / (d1 - d0);
      p1 = mix(p1, p0, t);
      c1 = mix(c1, c0, t);
    }
  }
  vec2 s0 = p0.xy / p0.w * frame.output_.xy;
  vec2 s1 = p1.xy / p1.w * frame.output_.xy;
  vec2 along = s1 - s0;
  float len = length(along);
  vec2 dir = len > 1e-6 ? along / len : vec2(1.0, 0.0);
  vec2 c = quadCorner(gl_VertexID);
  bool end = c.y > 0.0;
  float h = halfSize();
  float reach = h + 0.5;
  vec4 p = end ? p1 : p0;
  p.xy += vec2(-dir.y, dir.x) * c.x * reach * pixelsToClip() * p.w;
  p = visible ? p : NOWHERE;
  gl_Position = glClip(p);
  v_color = end ? c1 : c0;
  v_offsetW = vec3(c.x * reach * p.w, 0.0, p.w);
  v_half = h;
}
`;

function fragment(round: boolean, rangeCompressed: boolean, fog: boolean, display: boolean): string {
  return `${GLSL_HEADER}${fog || display ? `
${FRAME_FOG_GLSL}
${VIEW_GLSL}
${FOG_GLSL}` : ''}${display ? `
${TONEMAP_GLSL}` : ''}
in vec4 v_color;
in vec3 v_offsetW;
flat in float v_half;
layout(location = 0) out vec4 fragColor;

float band(float x, float half_) {
  float d = abs(x);
  return clamp(min(d + 0.5, half_) - max(d - 0.5, -half_), 0.0, 1.0);
}

void main() {
  vec2 offset = v_offsetW.xy / v_offsetW.z;
  float cover;
  ${round
    ? 'cover = clamp(v_half + 0.5 - length(offset), 0.0, 1.0) * min(2.0 * v_half, 1.0);'
    : 'cover = band(offset.x, v_half) * (offset.y == 0.0 ? 1.0 : band(offset.y, v_half));'}
  if (cover <= 0.0) { discard; }
  float a = max(v_color.a, 0.0) * cover;
  vec3 color = v_color.rgb;${display ? `
  // lines.wgsl.ts DISPLAY_COLOR: the colour exposed and tone-mapped, and the fog mixed in display RGB.
  color = sceneToDisplay(color, frame.exposure.x, uint(frame.post.z));${fog ? `
  color = mix(color, frame.fog.rgb, fogFactor());` : ''}` : fog ? `
  // applyFog over (rgb · a, a): a times the colour mixed with the fog.
  color = mix(color, frame.fog.rgb, fogFactor());` : ''}${rangeCompressed ? `
  // The 8-bit scene target holds c / (1 + max(c)), as the forward text writes it (forward.glsl.ts RANGE_COMPRESSED).
  color /= 1.0 + max(color.r, max(color.g, color.b));` : ''}
  fragColor = vec4(color * a, a);
}
`;
}

/**
 * The vertex and fragment text of a shape's program. `rangeCompressed`: the scene target is 8-bit and holds
 * c / (1 + max(c)) (no EXT_color_buffer_float), so the colour is written in that range before it is premultiplied.
 * `fog`: the program of a set that takes the scene's fog. `display`: a scene with display-space fog, whose sets are
 * written in display RGB, fogged or not.
 */
export function linesGlsl(shape: GlLineShape, rangeCompressed = false, fog = false, display = false): { vertex: string; fragment: string } {
  const vertex = shape === 'segment' ? SEGMENT_VERTEX : POINT_VERTEX;
  return {
    vertex: fog || display ? editText(vertex, [[FRAME_GLSL, FRAME_FOG_GLSL, 1]], 'line fog') : vertex,
    fragment: fragment(shape === 'round', rangeCompressed, fog, display),
  };
}
