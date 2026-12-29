// GLSL text of shaders/post-tonemap.wgsl.ts: the same operators with the same constants from
// src/render/material-layout.ts, so the WebGL 2 output pass maps scene colour to the display as WebGPU does.

import {
  ACES_INPUT_COLUMNS, ACES_NUMERATOR, ACES_DENOMINATOR, ACES_OUTPUT_COLUMNS, AGX_INSET_COLUMNS, AGX_OUTSET_COLUMNS,
  AGX_SLOPE, AGX_SHADOW_STOPS, AGX_LIGHT_STOPS, AGX_TOE_POWER, AGX_SHOULDER_POWER, TONEMAP_ACES, TONEMAP_AGX, TONEMAP_LINEAR, wgslFloat,
} from '../../src/render/material-layout.ts';

const f = wgslFloat;
const mat3 = (columns: readonly number[]): string => `mat3(${columns.map(f).join(', ')})`;
const [n2, n1, n0] = ACES_NUMERATOR.map(f);
const [d2, d1] = ACES_DENOMINATOR.map(f);

const TONEMAP_GLSL: string = `
const uint TM_LINEAR = ${TONEMAP_LINEAR}u;
const uint TM_ACES = ${TONEMAP_ACES}u;
const uint TM_AGX = ${TONEMAP_AGX}u;

vec3 pbrNeutral(vec3 c) {
  float high = max(c.x, max(c.y, c.z));
  float toe = min(0.0, min(c.x, min(c.y, c.z)) - 0.08);
  float dark = 0.04 - toe * toe / 0.16;
  float peak = high - dark;
  if (peak <= 0.76) { return c - dark; }
  float excess = peak - 0.76;
  float white = 0.76 + 0.24 * (excess / (0.24 + excess));
  float chroma = (white / peak) / (1.0 + 0.15 * (peak - white));
  return white - (high - c) * chroma;
}

vec3 acesFitted(vec3 c) {
  vec3 light = ${mat3(ACES_INPUT_COLUMNS)} * c;
  vec3 t = light / (1.0 + light);
  vec3 curve = ((${n2} * t + ${n1}) * t + ${n0}) / ((${d2} * t + ${d1}) * t + 1.0);
  return clamp(${mat3(ACES_OUTPUT_COLUMNS)} * curve, 0.0, 1.0);
}

vec3 agx(vec3 c) {
  vec3 light = ${mat3(AGX_INSET_COLUMNS)} * c;
  vec3 stops = log2(max(light, vec3(1e-10)) / 0.18);
  bvec3 toe = lessThan(stops, vec3(0.0));
  float slope = ${f(AGX_SLOPE)};
  vec3 span = mix(vec3(${f(AGX_LIGHT_STOPS)}), vec3(${f(AGX_SHADOW_STOPS)}), toe);
  vec3 power = mix(vec3(${f(AGX_SHOULDER_POWER)}), vec3(${f(AGX_TOE_POWER)}), toe);
  vec3 bend = mix(vec3(${f((2 * AGX_SLOPE * AGX_LIGHT_STOPS) ** AGX_SHOULDER_POWER - 1)}),
                  vec3(${f((2 * AGX_SLOPE * AGX_SHADOW_STOPS) ** AGX_TOE_POWER - 1)}), toe);
  vec3 u = min(abs(stops) / span, vec3(1.0));
  vec3 curve = 0.5 + sign(stops) * slope * span * u / pow(1.0 + bend * pow(u, power), 1.0 / power);
  return pow(clamp(${mat3(AGX_OUTSET_COLUMNS)} * curve, 0.0, 1.0), vec3(2.2));
}

vec3 toneMap(vec3 c, uint mode) {
  if (mode == TM_LINEAR) { return c; }
  if (mode == TM_ACES) { return acesFitted(c); }
  if (mode == TM_AGX) { return agx(c); }
  return pbrNeutral(c);
}

vec3 linearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(hi, lo, lessThanEqual(c, vec3(0.0031308)));
}

vec3 sceneToDisplay(vec3 hdr, float exposure, uint mode) {
  vec3 exposed = max(hdr * exposure, vec3(0.0));
  return linearToSrgb(clamp(toneMap(exposed, mode), vec3(0.0), vec3(1.0)));
}
`;

export default TONEMAP_GLSL;
