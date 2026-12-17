// GLSL text of shaders/post-dof.wgsl.ts for the WebGL 2 renderer (src/render/gl/dof.ts): the same prefilter, 16 × 16
// tile reach and golden-angle gather at half the canvas resolution, from the same post uniform block.
//
// Every GL texture holds its rows from the bottom up, and the scene's rendered sub-rectangle starts at its texture's
// first row. The tiles and the gather do not read symmetrically (a tile grid starts at the top row on WebGPU, so its
// last row of tiles is the partial one; the gather's offsets and its noise depend on the pixel), so these passes work
// in WebGPU's coordinates, rows counted from the top, and turn a row over only to address a texel: row y of a texture
// h rows high is GL row h − 1 − y. The half-resolution textures are then WebGPU's images upright in GL, which the
// output pass samples as it samples bloom.
//
// WGSL's round() rounds halves to even; GLSL's round() may round them either way, so the gather uses roundEven().

import { DOF_TILE, PostStruct } from '../../src/render/post-settings.ts';
import { glslBlock } from '../../src/render/gl/struct-glsl.ts';
import { GLSL_HEADER } from './common.glsl.ts';

export type DofStage = 'prefilter' | 'tiles' | 'gather';

const PREFIX = `${GLSL_HEADER}
${glslBlock(PostStruct, 'post')}
in vec2 v_uv;
layout(location = 0) out vec4 fragColor;

const int TILE = ${DOF_TILE};
const float GOLDEN_ANGLE = 2.39996323;

// Row y counted from the top of a texture h rows high, as a GL texel (and back: the map is its own inverse).
ivec2 turned(ivec2 p, int h) {
  return ivec2(p.x, h - 1 - p.y);
}

float cocOf(float d) {
  return clamp(post.dof.x * (1.0 - post.dof.y * d), -post.dof.z, post.dof.z);
}
`;

const PREFILTER_GLSL = `${PREFIX}
// Filtered linearly (the renderer's scene sampler).
uniform highp sampler2D sceneColor;
// The single-sample copy of the scene depth (gl/dof.ts), read with texelFetch.
uniform highp sampler2D sceneDepth;

float depthAt(ivec2 p) {
  return texelFetch(sceneDepth, turned(p, int(post.sceneSize.w)), 0).r;
}

void main() {
  // v_uv counts from the top-left, as WebGPU's uv does; t is turned over the rendered rows to sample.
  vec2 suv = v_uv * post.sceneUv.xy;
  vec2 t = min(suv, post.sceneUv.zw);
  vec3 color = textureLod(sceneColor, vec2(t.x, post.sceneUv.y - t.y), 0.0).rgb;
  ivec2 hi = ivec2(post.sceneSize.zw) - 1;
  ivec2 p = ivec2(floor(suv * post.sceneSize.xy - 0.5));
  float d0 = depthAt(clamp(p, ivec2(0), hi));
  float d1 = depthAt(clamp(p + ivec2(1, 0), ivec2(0), hi));
  float d2 = depthAt(clamp(p + ivec2(0, 1), ivec2(0), hi));
  float d3 = depthAt(clamp(p + ivec2(1, 1), ivec2(0), hi));
  // Reverse-Z: the largest depth is the nearest surface.
  fragColor = vec4(color, cocOf(max(max(d0, d1), max(d2, d3))));
}
`;

const TILES_GLSL = `${PREFIX}
uniform highp sampler2D cocTex;

void main() {
  ivec2 size = textureSize(cocTex, 0);
  int tilesHigh = (size.y + TILE - 1) / TILE;
  ivec2 base = turned(ivec2(gl_FragCoord.xy), tilesHigh) * TILE;
  float reach = 0.0;
  for (int y = 0; y < TILE; y++) {
    for (int x = 0; x < TILE; x++) {
      reach = max(reach, -texelFetch(cocTex, turned(min(base + ivec2(x, y), size - 1), size.y), 0).a);
    }
  }
  fragColor = vec4(reach, 0.0, 0.0, 1.0);
}
`;

const GATHER_GLSL = `${PREFIX}
uniform highp sampler2D cocTex;
uniform highp sampler2D tileTex;

float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

vec4 cocAt(ivec2 p, int h) {
  return texelFetch(cocTex, turned(p, h), 0);
}

void main() {
  ivec2 size = textureSize(cocTex, 0);
  ivec2 p = turned(ivec2(gl_FragCoord.xy), size.y);
  vec4 c = cocAt(p, size.y);
  float cAbs = abs(c.a);
  ivec2 tiles = textureSize(tileTex, 0);
  ivec2 tp = p / TILE;
  float reach = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      reach = max(reach, texelFetch(tileTex, turned(clamp(tp + ivec2(i, j), ivec2(0), tiles - 1), tiles.y), 0).r);
    }
  }
  float radius = max(cAbs, reach);
  if (radius < 0.5) { fragColor = vec4(0.0); return; }
  vec3 sum = c.rgb;
  float wsum = 1.0;
  float nearW = 0.0;
  uint n = clamp(uint(ceil(radius * radius * 1.5)), 8u, max(post.mode.w, 8u));
  float invN = 1.0 / float(n);
  // WebGPU's pixel position: its centre, rows counted from the top.
  float rot = ign(vec2(gl_FragCoord.x, float(size.y) - gl_FragCoord.y)) * 6.2831853;
  for (uint k = 0u; k < n; k++) {
    float fk = float(k) + 0.5;
    float r = radius * sqrt(fk * invN);
    float a = fk * GOLDEN_ANGLE + rot;
    ivec2 q = clamp(p + ivec2(roundEven(vec2(cos(a), sin(a)) * r)), ivec2(0), size - 1);
    vec4 s = cocAt(q, size.y);
    float sAbs = abs(s.a);
    if (s.a > c.a) { sAbs = min(sAbs, cAbs); }
    // Half-pixel ramp: an in-focus neighbour one pixel away must not count (it would speckle edges).
    float w = clamp(sAbs - r + 0.5, 0.0, 1.0);
    sum += s.rgb * w;
    wsum += w;
    if (s.a < 0.0 && s.a < c.a) { nearW += w; }
  }
  float blend = max(smoothstep(0.5, 1.5, cAbs), clamp(2.0 * nearW / wsum, 0.0, 1.0));
  fragColor = vec4(sum / wsum * blend, blend);
}
`;

/** The fragment stage of one depth of field pass (post-dof.wgsl.ts fs_dof_*), drawn with OUTPUT_VERTEX_GLSL. */
export function dofFragmentGlsl(stage: DofStage): string {
  return stage === 'prefilter' ? PREFILTER_GLSL : stage === 'tiles' ? TILES_GLSL : GATHER_GLSL;
}
