// shaders/decals.wgsl.ts for WebGL 2: the same walk over the same records, which lie in an RGBA32F texture of
// DECAL_DATA_WIDTH texels a row, one vec4 a texel. It changes the surface in main(), after sampleSurface and the alpha
// test, so the lighting text is untouched. Blended and glass programs declare nothing of it.

import { editText } from '../edit-text.ts';
import { MIN_ROUGHNESS } from '../../src/render/material-layout.ts';
import { CLUSTER_X, CLUSTER_Y, CLUSTER_Z, DECAL_GRID_AT, DECAL_LIST_AT, DECAL_VEC4 } from '../../src/render/decal-layout.ts';

/** Texels of a row of the data texture. */
export const DECAL_DATA_WIDTH = 256;
export const DECAL_DATA_UNIFORM = 'decalData';
export const DECAL_MAPS_UNIFORM = 'decalMaps';

const MAIN = 'void main() {\n  Surface s = sampleSurface(gl_FrontFacing);';
const UNLIT = '#ifdef UNLIT\n  // Unlit:';
const GUARD = '#if ALPHA != 2 && !defined(GLASS)';

/** The samplers and functions; the records' place comes in the data's header (pool.ts). */
export function decalFunctionsGlsl(): string {
  return `uniform highp sampler2D ${DECAL_DATA_UNIFORM};
uniform highp sampler2DArray ${DECAL_MAPS_UNIFORM};

vec4 decalRead(int at) { return texelFetch(${DECAL_DATA_UNIFORM}, ivec2(at % ${DECAL_DATA_WIDTH}, at / ${DECAL_DATA_WIDTH}), 0); }

// A surface layer's bytes back from what the sRGB sampler decoded.
vec3 decalBytes(vec3 c) {
  return mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, vec3(lessThanEqual(c, vec3(0.0031308))));
}

void decalApply(inout Surface s) {
  vec4 header = decalRead(0);
  if (header.z == 0.0) { return; }
  vec3 P = v_world;
  float depth = -(frame.view * vec4(P, 1.0)).z;
  int slice = int(clamp(floor(log2(max(depth, 1e-6)) * header.x + header.y), 0.0, ${CLUSTER_Z - 1}.0));
  vec4 clip = frame.viewProj * vec4(P, 1.0);
  vec2 ndc = clip.xy / clip.w;
  int tx = int(clamp((ndc.x * 0.5 + 0.5) * ${CLUSTER_X}.0, 0.0, ${CLUSTER_X - 1}.0));
  int ty = int(clamp((0.5 - ndc.y * 0.5) * ${CLUSTER_Y}.0, 0.0, ${CLUSTER_Y - 1}.0));
  int cell = (slice * ${CLUSTER_Y} + ty) * ${CLUSTER_X} + tx;
  vec4 pair = decalRead(${DECAL_GRID_AT} + cell / 2);
  vec2 range = (cell & 1) == 1 ? pair.zw : pair.xy;
  int first = int(range.x);
  int count = int(range.y);
  if (count == 0) { return; }
  float pixel = (frame.proj[3][3] != 0.0 ? 1.0 : depth) * 2.0 / (frame.proj[1][1] * frame.viewport.y);
  // shaders/view.wgsl.ts viewDirection, which an unlit text does not declare.
  vec3 V = frame.proj[3][3] != 0.0 ? vec3(frame.view[0][2], frame.view[1][2], frame.view[2][2]) : normalize(frame.camera.xyz - P);
  vec3 ng = s.ng;
  float footprint = pixel / sqrt(max(dot(ng, V), 0.05));
  float mapSize = float(textureSize(${DECAL_MAPS_UNIFORM}, 0).x);
  float lastLevel = log2(mapSize);
  for (int i = 0; i < count; i++) {
    int k = first + i;
    int index = int(decalRead(${DECAL_LIST_AT} + k / 4)[k % 4]);
    int o = int(header.w) + index * ${DECAL_VEC4};
    vec4 ids = decalRead(o + 7);
    if (((uint(ids.z) | (uint(ids.w) << 16u)) & v_ids.z) == 0u) { continue; }
    vec4 r0 = decalRead(o);
    vec4 r1 = decalRead(o + 1);
    vec4 r2 = decalRead(o + 2);
    vec3 q = vec3(dot(r0.xyz, P) + r0.w, dot(r1.xyz, P) + r1.w, dot(r2.xyz, P) + r2.w);
    if (any(greaterThan(abs(q), vec3(1.0)))) { continue; }
    vec4 axis = decalRead(o + 3);
    vec4 limits = decalRead(o + 8);
    // Faded by the angle between the surface and the box's axis, and towards the box's two faces along it.
    float facing = clamp((dot(ng, axis.xyz) - limits.y) / max(limits.x - limits.y, 1e-4), 0.0, 1.0);
    float fade = facing * facing * (3.0 - 2.0 * facing) * clamp((1.0 - abs(q.z)) * 4.0, 0.0, 1.0);
    if (fade <= 0.0) { continue; }
    vec2 uv = vec2(q.x * 0.5 + 0.5, 0.5 - q.y * 0.5);
    float lod = clamp(log2(max(footprint * limits.z, 1.0)), 0.0, lastLevel);
    vec4 texel = vec4(1.0);
    if (ids.x >= 0.0) { texel = textureLod(${DECAL_MAPS_UNIFORM}, vec3(uv, ids.x), lod); }
    vec4 color = decalRead(o + 4);
    vec4 emissive = decalRead(o + 5);
    vec4 factors = decalRead(o + 6);
    // The record's alpha and the fades; the picture's coverage is in texel.a, and its colour is premultiplied by it.
    float strength = color.a * fade;
    float coverage = texel.a * strength;
    s.base = s.base * (1.0 - coverage * emissive.w) + texel.rgb * color.rgb * (strength * emissive.w);
    s.emissive = s.emissive * (1.0 - coverage * emissive.w) + emissive.rgb * coverage;
    vec4 bytes = vec4(128.0 / 255.0, 128.0 / 255.0, 1.0, 1.0);
    if (ids.y >= 0.0) {
      vec4 t = textureLod(${DECAL_MAPS_UNIFORM}, vec3(uv, ids.y), lod);
      bytes = vec4(decalBytes(t.rgb), t.a);
    }
    s.roughness = mix(s.roughness, clamp(factors.x * bytes.z, ${MIN_ROUGHNESS}, 1.0), coverage * factors.z);
    s.metallic = mix(s.metallic, factors.y * bytes.w, coverage * factors.w);
    if (axis.w > 0.0) {
      // The box's right and up, laid into the surface.
      vec3 n = s.n;
      vec3 right = r0.xyz - n * dot(n, r0.xyz);
      vec3 T = right * inversesqrt(max(dot(right, right), 1e-8));
      vec3 B = cross(n, T);
      vec2 xy = (bytes.xy - vec2(128.0 / 255.0)) * 2.0;
      float z = sqrt(max(1.0 - dot(xy, xy), 0.0));
      vec3 mapped = normalize(T * (xy.x * axis.w) + B * (xy.y * axis.w) + n * z);
      s.n = normalize(mix(n, mapped, coverage));
    }
  }
}
`;
}

/** `text` (a composed forward fragment text) with the decals applied to its surface. */
export function decalsGlsl(text: string): string {
  return editText(text, [
    [MAIN, `${GUARD}\n${decalFunctionsGlsl()}#endif\n\n${MAIN}`, 1],
    [UNLIT, `${GUARD}\n  decalApply(s);\n#endif\n${UNLIT}`, 1],
  ], 'decals');
}
