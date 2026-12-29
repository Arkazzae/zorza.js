// `lit` particles under lamps on WebGL 2: the GLSL ES 3.00 text of shaders/particles-lit.wgsl.ts, over the particle
// programs (particles.glsl.ts). The lamps walked are the froxel's where the scene has clusters (froxel.glsl.ts),
// and an emitter's light mask is a uniform of its draw.

import { LIGHT_POINT, LightStruct } from '../../src/render/lights.ts';
import { glslStruct, glslTableReader } from '../../src/render/gl/struct-glsl.ts';
import { editText } from '../edit-text.ts';
import { froxelGlsl } from './froxel.glsl.ts';

const WRAP = 0.5 / Math.PI;

// particles-lit.wgsl.ts sunTap and sunShadow.
const SUN = `
float sunTap(uint view, vec3 q, vec3 L) {
  vec4 par = frame.shadowParams[view];
  vec4 clip = frame.shadowMatrices[view] * vec4(q + L * ((par.z + par.w) * par.y), 1.0);
  vec3 coord = clip.xyz / clip.w;
  vec4 rect = frame.shadowRects[view];
  return texture(shadowAtlas, vec4(clamp(coord.xy, rect.xy, rect.zw), par.x, coord.z));
}

float sunShadow(uint first, vec3 q, vec3 L) {
  float depth = -(frame.view * vec4(q, 1.0)).z;
  uint count = uint(frame.cascadeInfo.x);
  uint i = 0u;
  for (; i < count; i++) {
    if (depth < frame.cascadeSplits[i]) { break; }
  }
  if (i >= count) { return 1.0; }
  float s = sunTap(first + i, q, L);
  float start = frame.cascadeInfo.z;
  if (i > 0u) { start = frame.cascadeSplits[i - 1u]; }
  float end = frame.cascadeSplits[i];
  float band = max((end - start) * frame.cascadeInfo.y, 1e-4);
  float w = (depth - (end - band)) / band;
  if (w > 0.0) {
    float next = 1.0;
    if (i + 1u < count) { next = sunTap(first + i + 1u, q, L); }
    s = mix(s, next, w);
  }
  return s;
}
`;

const VARYINGS = (q: 'in' | 'out'): string => `${q} vec3 v_fill;
${q} vec3 v_lampX;
${q} vec3 v_lampY;
${q} vec3 v_lampZ;
// The irradiance grid: E/π and the share of the ambient cube it replaces.
${q} vec4 v_grid;
uniform highp uint lightMask;
`;
const SUN_VARYING = (q: 'in' | 'out'): string => `// How much of the sun reaches this corner.
${q} float v_sunLit;
`;

const LAMPS = `
${glslStruct(LightStruct)}
uniform highp usampler2D lights;
uniform highp sampler2DArrayShadow shadowAtlas;
${glslTableReader(LightStruct, 'readLight', 'lights', 'uint')}

// particles-lit.wgsl.ts lampFalloff.
float lampFalloff(float d2, float range, float cone, float scale, float offset) {
  float x = d2 / (range * range);
  if (x >= 1.0) { return 0.0; }
  float window = clamp(1.0 - x * x, 0.0, 1.0);
  float spot = clamp(cone * scale + offset, 0.0, 1.0);
  return window * window * spot * spot / d2;
}

// particles-lit.wgsl.ts lampPoint: the centre, moved to the near plane and into the sides of the frustum.
vec3 lampPoint(vec3 p) {
  vec3 back = vec3(frame.view[0][2], frame.view[1][2], frame.view[2][2]);
  vec3 q = p - back * max(frame.camera.w + dot(p - frame.camera.xyz, back), 0.0);
  vec4 clip = frame.viewProj * vec4(q, 1.0);
  vec3 right = vec3(frame.view[0][0], frame.view[1][0], frame.view[2][0]);
  vec3 up = vec3(frame.view[0][1], frame.view[1][1], frame.view[2][1]);
  q += right * ((clamp(clip.x, -clip.w, clip.w) - clip.x) / frame.proj[0][0]);
  q += up * ((clamp(clip.y, -clip.w, clip.w) - clip.y) / frame.proj[1][1]);
  return q;
}

// particles-lit.wgsl.ts lampShadow.
float lampShadow(uvec4 info, vec3 q, vec3 L, vec3 toLight, float dist) {
  uint view = (info.z & 63u) - 1u;
  if (info.x == ${LIGHT_POINT}u) {
    vec3 a = abs(toLight);
    if (a.x >= a.y && a.x >= a.z) { view += toLight.x <= 0.0 ? 0u : 1u; }
    else if (a.y >= a.z) { view += toLight.y <= 0.0 ? 2u : 3u; }
    else { view += toLight.z <= 0.0 ? 4u : 5u; }
  }
  vec4 par = frame.shadowParams[view];
  vec4 clip = frame.shadowMatrices[view] * vec4(q + L * ((par.z + par.w) * par.y * dist), 1.0);
  vec3 coord = clip.xyz / clip.w;
  vec4 rect = frame.shadowRects[view];
  float lit = texture(shadowAtlas, vec4(clamp(coord.xy, rect.xy, rect.zw), par.x, coord.z));
  return mix(lit, 1.0, float(info.z >> 8u) / 255.0);
}

${froxelGlsl('lights')}
// particles-lit.wgsl.ts particleLamps: fill + x n.x + y n.y + z n.z, over the lamps of the froxel holding q.
void particleLamps(vec3 q) {
  vec4 clip = frame.viewProj * vec4(q, 1.0);
  vec2 uv = clamp(vec2(clip.x, -clip.y) / clip.w * 0.5 + 0.5, vec2(0.0), vec2(1.0));
  // Not from clip.z, which gives no depth where CameraView.clip tilts the near plane.
  uvec2 lamps = froxelLamps(frame.counts.x, uv, max(-(frame.view * vec4(q, 1.0)).z, 1e-6));
  for (uint k = 0u; k < lamps.y; k++) {
    uint li = lampIndex(lamps.x, k);
    vec4 posRange = uintBitsToFloat(texelFetch(lights, tableCoord(li * ${LightStruct.size >> 4}u), 0));
    vec3 toLight = posRange.xyz - q;
    float d2 = max(dot(toLight, toLight), 1e-4);
    if (d2 >= posRange.w * posRange.w) { continue; }
    Light light = readLight(li);
    if ((light.info.w & lightMask) == 0u) { continue; }
    vec3 L = toLight * inversesqrt(d2);
    float falloff = lampFalloff(d2, posRange.w, dot(-L, light.dir.xyz), light.dir.w, light.color.w);
    if (falloff <= 0.0) { continue; }
    vec3 r = light.color.rgb * (falloff * frame.layers[light.info.y >> 2u][light.info.y & 3u] * ${WRAP});
    if (light.info.z != 0u) { r *= lampShadow(light.info, q, L, toLight, sqrt(d2)); }
    v_fill += r;
    v_lampX += r * L.x;
    v_lampY += r * L.y;
    v_lampZ += r * L.z;
  }
}
`;

/**
 * A lit kind's vertex stage with the lamps, with `grid` (irradiance-grid.glsl.ts functions, or '') the grid, and with
 * `sun` the shadow of a casting sun.
 */
export function particleLampVertexGlsl(vertex: string, grid: string, sun: boolean): string {
  return editText(vertex, [
    ['\nvoid dead() {', `\n${VARYINGS('out')}${sun ? SUN_VARYING('out') : ''}${LAMPS}${sun ? SUN : ''}${grid}\nvoid dead() {`, 1],
    ['  v_normal = normalize(v + (dl > 1e-9 ? d / dl : vec3(0.0)));\n', `  v_normal = normalize(v + (dl > 1e-9 ? d / dl : vec3(0.0)));
  vec3 q_ = lampPoint(m.pos);
  v_fill = vec3(0.0);
  v_lampX = vec3(0.0);
  v_lampY = vec3(0.0);
  v_lampZ = vec3(0.0);
  particleLamps(q_);
  v_grid = ${grid === '' ? 'vec4(0.0)' : 'gridDiffuse(q_, v, vec3(0.0))'};${sun ? `
  v_sunLit = 1.0;
  if (frame.directional.x > 0u) {
    Light caster = readLight(frame.directional.y);
    if (caster.info.z != 0u && (caster.info.w & lightMask) != 0u) {
      v_sunLit = sunShadow(caster.info.z - 1u, world, -caster.dir.xyz);
    }
  }` : ''}
`, 1],
  ], 'lit particles vertex');
}

/** A lit kind's fragment stage, over particles.glsl.ts's. */
export function particleLampFragmentGlsl(fragment: string, sun: boolean): string {
  return editText(fragment, [
    ['\nfloat layerScale(uint layer) {', `\n${VARYINGS('in')}${sun ? SUN_VARYING('in') : ''}\nfloat layerScale(uint layer) {`, 1],
    ['    light += textureLod(ambientCube, n, 0.0).rgb;\n  }\n', `    light += textureLod(ambientCube, n, 0.0).rgb * (1.0 - v_grid.a);
  }
  light += v_grid.rgb + max(v_fill + v_lampX * n.x + v_lampY * n.y + v_lampZ * n.z, vec3(0.0));
`, 1],
    ['    Light sun = readLight(frame.directional.y);\n', `    Light sun = readLight(frame.directional.y);
    if ((sun.info.w & lightMask) == 0u) { sun.color = vec4(0.0); }${sun ? '\n    sun.color.rgb *= v_sunLit;' : ''}
`, 1],
  ], 'lit particles fragment');
}
