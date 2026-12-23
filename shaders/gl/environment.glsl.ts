// GLSL ES 3.00 text of shaders/environment.wgsl.ts for the WebGL 2 renderer (src/render/gl/environment-bake.ts):
// the face renders that reproject a custom environment's linear radiance into a cube, prefilter its GGX mips and its
// irradiance, and integrate the engine-wide environment BRDF table, with the same arithmetic.
//
// WebGL 2 draws one cube face at a time (a framebuffer on that face and level), so the face is a uniform, not an
// instance index. A face is drawn with NDC y up along its rows (rows 0 at y −1), so its memory rows are those the
// WebGPU pass writes and the same cube layout serves both. GLSL ES 3.00 cannot view a cube as a 2-D array: the
// integration grid is the radiance cube's 32² level read at each texel's centre direction, where linear filtering
// gives the texel itself. It has no bit reversal either: radicalInverse does it with shifts and masks.

import { ENVIRONMENT_BRDF_SIZE, MIN_ROUGHNESS } from '../../src/render/material-layout.ts';
import { GLSL_HEADER } from './common.glsl.ts';

/** Side of the integration grid (environment.wgsl.ts ENV_GRID_SIZE, test/render/gl-environment.test.ts compares them). */
export const ENV_GRID_SIZE = 32;

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** The face renders' vertex stage: a triangle over the face, and the direction of each pixel (ambient.wgsl.ts faceDirection). */
export const ENVIRONMENT_VERTEX_GLSL = `${GLSL_HEADER}
uniform int face;
out vec3 v_dir;

vec3 faceDirection(int k, float sc, float tc) {
  if (k == 0) return vec3(1.0, -tc, -sc);
  if (k == 1) return vec3(-1.0, -tc, sc);
  if (k == 2) return vec3(sc, 1.0, tc);
  if (k == 3) return vec3(sc, -1.0, -tc);
  if (k == 4) return vec3(sc, -tc, 1.0);
  return vec3(-sc, -tc, -1.0);
}

void main() {
  vec2 uv = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  // Row 0 of the face at NDC y −1: the face's memory rows run as WebGPU's.
  gl_Position = vec4(uv.x * 2.0 - 1.0, uv.y * 2.0 - 1.0, 0.0, 1.0);
  v_dir = faceDirection(face, uv.x * 2.0 - 1.0, uv.y * 2.0 - 1.0);
}
`;

const COMMON = `${GLSL_HEADER}
const float PI = 3.141592653589793;
// Reprojection: cos(yaw), sin(yaw), source LOD, radiance limit. Filtering: perceptual roughness, average source texel
// solid angle, the grid's level in the radiance cube, unused.
uniform vec4 params;
in vec3 v_dir;
layout(location = 0) out vec4 fragColor;

vec3 sourceDirection(vec3 dir) {
  vec3 d = normalize(dir);
  return vec3(params.x * d.x - params.y * d.z, d.y, params.y * d.x + params.x * d.z);
}

// reverseBits(i) · 2^−32 (environment.wgsl.ts): the radical inverse in base 2.
float radicalInverse(uint i) {
  uint b = (i << 16u) | (i >> 16u);
  b = ((b & 0x55555555u) << 1u) | ((b & 0xAAAAAAAAu) >> 1u);
  b = ((b & 0x33333333u) << 2u) | ((b & 0xCCCCCCCCu) >> 2u);
  b = ((b & 0x0F0F0F0Fu) << 4u) | ((b & 0xF0F0F0F0u) >> 4u);
  b = ((b & 0x00FF00FFu) << 8u) | ((b & 0xFF00FF00u) >> 8u);
  return float(b) * 2.3283064365386963e-10;
}
`;

/** fs_panorama: an equirectangular image (+Y at the top, +X at the centre) at the source LOD, capped. */
export const ENVIRONMENT_PANORAMA_GLSL = `${COMMON}
uniform highp sampler2D panorama;
void main() {
  vec3 d = sourceDirection(v_dir);
  vec2 uv = vec2(atan(d.z, d.x) / (2.0 * PI) + 0.5, acos(clamp(d.y, -1.0, 1.0)) / PI);
  fragColor = vec4(min(textureLod(panorama, uv, params.z).rgb, vec3(params.w)), 1.0);
}
`;

/** fs_cube: six faces at the source LOD, capped. */
export const ENVIRONMENT_CUBE_GLSL = `${COMMON}
uniform highp samplerCube sourceCube;
void main() {
  vec3 rgb = textureLod(sourceCube, sourceDirection(v_dir), params.z).rgb;
  fragColor = vec4(min(rgb, vec3(params.w)), 1.0);
}
`;

/** fs_prefilter: the GGX lobe of roughness params.x, over the 32² grid or by filtered importance sampling. */
export const ENVIRONMENT_PREFILTER_GLSL = `${COMMON}
const uint GRID_SIZE = ${ENV_GRID_SIZE}u;
const uint SAMPLE_COUNT = 512u;
uniform highp samplerCube sourceCube;
// Per grid texel: its centre direction (xyz) and solid angle (w), face by face (environment-bake.ts gridDirections).
uniform highp sampler2D sourceDirections;

vec3 integrateGrid(vec3 n, float alpha2) {
  vec3 sum = vec3(0.0);
  float weights = 0.0;
  for (uint i = 0u; i < 6u * GRID_SIZE * GRID_SIZE; i++) {
    vec4 sampleDirection = texelFetch(sourceDirections, ivec2(int(i & 1023u), int(i >> 10u)), 0);
    float NoL = dot(n, sampleDirection.xyz);
    if (NoL > 0.0) {
      float NoH2 = (1.0 + NoL) * 0.5;
      float denom = NoH2 * (alpha2 - 1.0) + 1.0;
      float weight = NoL * sampleDirection.w / (denom * denom);
      // The grid level at the texel's centre: linear filtering returns the texel.
      sum += weight * textureLod(sourceCube, sampleDirection.xyz, params.z).rgb;
      weights += weight;
    }
  }
  return sum / weights;
}

vec3 integrateSamples(vec3 n, float alpha2) {
  vec3 up = abs(n.z) > 0.99 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 0.0, 1.0);
  vec3 tangent = normalize(cross(up, n));
  vec3 bitangent = cross(n, tangent);
  vec3 sum = vec3(0.0);
  float weights = 0.0;
  for (uint i = 0u; i < SAMPLE_COUNT; i++) {
    float xi = radicalInverse(i);
    float phi = 2.0 * PI * (float(i) + 0.5) / float(SAMPLE_COUNT);
    float cosTheta = sqrt((1.0 - xi) / (1.0 + (alpha2 - 1.0) * xi));
    float sinTheta = sqrt(max(1.0 - cosTheta * cosTheta, 0.0));
    vec3 h = cosTheta * n + sinTheta * (cos(phi) * tangent + sin(phi) * bitangent);
    vec3 l = 2.0 * cosTheta * h - n;
    float NoL = dot(n, l);
    if (NoL > 0.0) {
      float denom = cosTheta * cosTheta * (alpha2 - 1.0) + 1.0;
      float pdf = alpha2 / (4.0 * PI * denom * denom);
      float sampleArea = 1.0 / (float(SAMPLE_COUNT) * pdf);
      float lod = max(0.0, 0.5 * log2(sampleArea / params.y));
      sum += NoL * textureLod(sourceCube, l, lod).rgb;
      weights += NoL;
    }
  }
  return sum / weights;
}

void main() {
  vec3 n = normalize(v_dir);
  float alpha = params.x * params.x;
  float alpha2 = alpha * alpha;
  fragColor = vec4(params.x >= 0.2 ? integrateGrid(n, alpha2) : integrateSamples(n, alpha2), 1.0);
}
`;

/** fs_environment_brdf: the split-sum DFG table (E, B) of height-correlated Smith GGX, by visible normals. */
export const ENVIRONMENT_BRDF_GLSL = `${GLSL_HEADER}
const float PI = 3.141592653589793;
layout(location = 0) out vec4 fragColor;

float radicalInverse(uint i) {
  uint b = (i << 16u) | (i >> 16u);
  b = ((b & 0x55555555u) << 1u) | ((b & 0xAAAAAAAAu) >> 1u);
  b = ((b & 0x33333333u) << 2u) | ((b & 0xCCCCCCCCu) >> 2u);
  b = ((b & 0x0F0F0F0Fu) << 4u) | ((b & 0xF0F0F0F0u) >> 4u);
  b = ((b & 0x00FF00FFu) << 8u) | ((b & 0xFF00FF00u) >> 8u);
  return float(b) * 2.3283064365386963e-10;
}

float smithLambda(float mu, float alpha2) {
  return 0.5 * (sqrt(alpha2 + (1.0 - alpha2) * mu * mu) / mu - 1.0);
}

void main() {
  // Texel (x, y) of the table: gl_FragCoord counts rows from the first in memory, as WebGPU's position does.
  vec2 uv = (gl_FragCoord.xy - vec2(0.5)) / ${f(ENVIRONMENT_BRDF_SIZE - 1)};
  float NoV = max(uv.x * uv.x, 1e-4);
  float roughness = mix(${f(MIN_ROUGHNESS)}, 1.0, uv.y);
  float alpha = roughness * roughness;
  float alpha2 = alpha * alpha;
  vec3 v = vec3(sqrt(1.0 - NoV * NoV), 0.0, NoV);
  vec3 vh = normalize(vec3(alpha * v.x, 0.0, v.z));
  vec3 tangent = vec3(0.0, 1.0, 0.0);
  vec3 bitangent = vec3(-vh.z, 0.0, vh.x);
  float projected = 0.5 * (1.0 + vh.z);
  float viewWeight = 1.0 + smithLambda(NoV, alpha2);
  const uint N = 2048u;
  vec2 total = vec2(0.0);
  for (uint i = 0u; i < N; i++) {
    float radius = sqrt((float(i) + 0.5) / float(N));
    float phi = 2.0 * PI * radicalInverse(i);
    float t = radius * cos(phi);
    float s = mix(sqrt(max(0.0, 1.0 - t * t)), radius * sin(phi), projected);
    vec3 nh = t * tangent + s * bitangent + sqrt(max(0.0, 1.0 - t * t - s * s)) * vh;
    vec3 h = normalize(vec3(alpha * nh.xy, max(0.0, nh.z)));
    float VoH = clamp(dot(v, h), 0.0, 1.0);
    float NoL = 2.0 * VoH * h.z - NoV;
    if (NoL > 0.0) {
      float weight = viewWeight / (viewWeight + smithLambda(NoL, alpha2));
      float w = 1.0 - VoH;
      total += weight * vec2(1.0, w * w * w * w * w);
    }
  }
  fragColor = vec4(total / float(N), 0.0, 1.0);
}
`;

/** The BRDF table pass's vertex stage: one triangle over the target. */
export const FULLSCREEN_VERTEX_GLSL = `${GLSL_HEADER}
void main() {
  vec2 uv = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}
`;
