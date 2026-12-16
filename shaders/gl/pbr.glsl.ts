// The metallic-roughness BRDF of the WebGL 2 forward programs: the GLSL ES 3.00 text of shaders/pbr.wgsl.ts's
// default text (GGX averaged over the pixel's normals, height-correlated Smith, Schlick, multiple-scattering
// compensation, the analytic environment BRDF), from the same constants (src/render/brdf.ts). Each function has the
// name and arithmetic of the WGSL one; KHR_materials_specular's variants are not here (the GL renderer refuses it).

import {
  ALBEDO_FIT, ALBEDO_FIT_K, ALBEDO_FIT_Q, DIELECTRIC_F0, FOOTPRINT_KERNEL, FOOTPRINT_MAX, FOOTPRINT_REACH, MIN_ROUGHNESS,
} from '../../src/render/brdf.ts';
import { wgslFloat as f } from '../../src/render/post-tonemap.ts';

// E = K − (1 − x) · P(x, r): Horner in r for each power of x, then in x (pbr.wgsl.ts).
const albedoRows = ALBEDO_FIT.map((row, i) =>
  `  float p${i} = ${row.slice(0, -1).map((c) => `${f(c)} + r * (`).join('')}${f(row[row.length - 1])}${')'.repeat(row.length - 1)};`).join('\n');
const albedoSum = ALBEDO_FIT.slice(1).map((_, i) => `p${i} + x * (`).join('') + `p${ALBEDO_FIT.length - 1}` + ')'.repeat(ALBEDO_FIT.length - 1);

/** pbr.wgsl.ts's default text in GLSL ES 3.00. */
export const PBR_GLSL: string = `
const float PI = 3.14159265359;
const float MIN_ROUGHNESS = ${f(MIN_ROUGHNESS)};
const float DIELECTRIC_F0 = ${f(DIELECTRIC_F0)};
const float FOOTPRINT_KERNEL = ${f(FOOTPRINT_KERNEL)};
const float FOOTPRINT_MAX = ${f(FOOTPRINT_MAX)};
const float FOOTPRINT_REACH = ${f(FOOTPRINT_REACH)};

// pbr.wgsl.ts D_GGXFiltered: the GGX distribution averaged over the pixel's kernel k (GGX itself for k = 0).
float D_GGXFiltered(float NoH, float a, float k) {
  float a2 = a * a;
  float c2 = NoH * NoH;
  float s2 = 1.0 - c2;
  float kc = k * c2;
  float ac = a2 * c2;
  if (s2 > FOOTPRINT_REACH * kc) { float g = s2 + ac; return a2 / (PI * g * g); }
  float p = s2 - kc;
  float t = sqrt(p * p + ac * (2.0 * (s2 + kc) + ac));
  float e = ac - p;
  float num = e + t + 2.0 * ac;
  float den = ac * (t + s2 + ac);
  if (e < 0.0) { num = 2.0 * (t - e + 2.0 * s2); den = (t - e) * (t + s2 + ac); }
  float n = num / den;
  float z = 0.5 * kc * n;
  if (z < 0.25) { return a2 * n * n * (0.5 + z * (${f(-1 / 3)} + z * (0.25 + z * (-0.2 + z * (${f(1 / 6)} + z * (${f(-1 / 7)} + z * 0.125)))))) * ${f(0.5 / Math.PI)}; }
  return a2 * n * n * (z - log(1.0 + z)) / (2.0 * PI * z * z);
}

// pbr.wgsl.ts V_SmithGGXCorrelated: height-correlated Smith visibility, already divided by 4·NoL·NoV.
float V_SmithGGXCorrelated(float NoV, float NoL, float a) {
  float a2 = a * a;
  float gv = NoL * sqrt(NoV * NoV * (1.0 - a2) + a2);
  float gL = NoV * sqrt(NoL * NoL * (1.0 - a2) + a2);
  return 0.5 / max(gv + gL, 1e-5);
}

float schlickWeight(float VoH) {
  float m = 1.0 - VoH;
  float m2 = m * m;
  return m2 * m2 * m;
}

// pbr.wgsl.ts specularAlbedo: the fitted single-scattering albedo of the specular lobe.
float specularAlbedo(float NoV, float roughness) {
  float s = roughness * roughness * sqrt(max(1.0 - NoV * NoV, 0.0));
  float x = s / (${f(ALBEDO_FIT_Q)} * NoV + s);
  float r = roughness;
${albedoRows}
  float p = ${albedoSum};
  return ${f(ALBEDO_FIT_K)} - (1.0 - x) * p;
}

vec3 energyCompensation(vec3 f0, float albedo) {
  return vec3(1.0) + f0 * max(1.0 / albedo - 1.0, 0.0);
}

vec3 brdfTerms(float NoV, float NoL, float NoH, float VoH, float a, float k, vec3 f0, vec3 diffuseColor, vec3 ms) {
  float w = schlickWeight(VoH);
  vec3 F = f0 + (vec3(1.0) - f0) * w;
  vec3 spec = F * (D_GGXFiltered(NoH, a, k) * V_SmithGGXCorrelated(NoV, NoL, a)) * ms;
  vec3 diff = (1.0 - DIELECTRIC_F0) * (1.0 - w) * diffuseColor * (1.0 / PI);
  return (diff + spec) * NoL;
}

// pbr.wgsl.ts halfVector: the unit half vector, finite (0) where L = −V.
vec3 halfVector(vec3 L, vec3 V) {
  vec3 hv = L + V;
  return hv * inversesqrt(max(dot(hv, hv), 1e-10));
}

vec3 brdf(vec3 N, vec3 V, vec3 L, float NoV, float NoL, float a, float k, vec3 f0, vec3 diffuseColor, vec3 ms) {
  vec3 H = halfVector(L, V);
  return brdfTerms(NoV, NoL, clamp(dot(N, H), 0.0, 1.0), clamp(dot(V, H), 0.0, 1.0), a, k, f0, diffuseColor, ms);
}

// pbr.wgsl.ts envBRDFApprox: the analytic split-sum environment BRDF (Karis).
vec3 envBRDFApprox(vec3 f0, float roughness, float NoV) {
  vec4 c0 = vec4(-1.0, -0.0275, -0.572, 0.022);
  vec4 c1 = vec4(1.0, 0.0425, 1.04, -0.04);
  vec4 r = roughness * c0 + c1;
  float a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
  vec2 ab = vec2(-1.04, 1.04) * a004 + r.zw;
  return f0 * ab.x + ab.y;
}

float footprintKernel(float d2) {
  return FOOTPRINT_KERNEL * min(d2, FOOTPRINT_MAX);
}

// pbr.wgsl.ts specularFootprint. Takes derivatives: call it in uniform control flow. GL's window y runs up, so dFdy
// is WebGPU's dpdy negated; only its square is used.
float specularFootprint(vec3 n) {
  vec3 du = dFdx(n);
  vec3 dv = dFdy(n);
  return footprintKernel(max(dot(du, du), dot(dv, dv)));
}

float footprintRoughness(float a, float k) {
  return sqrt(sqrt(min(a * a + k * ${f(1 / FOOTPRINT_KERNEL)}, 1.0)));
}
`;

/** pbr.wgsl.ts PBR_SPECULAR_WGSL: the BRDF and environment terms of a KHR_materials_specular surface. */
export const PBR_SPECULAR_GLSL: string = `
// glTF's mix(dielectric_brdf, metal_brdf, metallic) with KHR_materials_specular (pbr.wgsl.ts brdfTermsSpecular).
vec3 brdfTermsSpecular(float NoV, float NoL, float NoH, float VoH, float a, float k, vec3 f0, float f90, float d0Max, float s, vec3 diffuseColor, vec3 ms) {
  float w = schlickWeight(VoH);
  vec3 F = f0 + (f90 - f0) * w;
  vec3 spec = F * (D_GGXFiltered(NoH, a, k) * V_SmithGGXCorrelated(NoV, NoL, a)) * ms;
  vec3 diff = (1.0 - d0Max - (s - d0Max) * w) * diffuseColor * (1.0 / PI);
  return (diff + spec) * NoL;
}

vec3 brdfSpecular(vec3 N, vec3 V, vec3 L, float NoV, float NoL, float a, float k, vec3 f0, float f90, float d0Max, float s, vec3 diffuseColor, vec3 ms) {
  vec3 H = halfVector(L, V);
  return brdfTermsSpecular(NoV, NoL, clamp(dot(N, H), 0.0, 1.0), clamp(dot(V, H), 0.0, 1.0), a, k, f0, f90, d0Max, s, diffuseColor, ms);
}

// envBRDFApprox is f0 · A + B, B the share of a grazing view; with an f90 below 1 that share scales with it.
vec3 envBRDFApproxSpecular(vec3 f0, float f90, float roughness, float NoV) {
  vec3 b = envBRDFApprox(vec3(0.0), roughness, NoV);
  return envBRDFApprox(f0, roughness, NoV) + (f90 - 1.0) * b;
}
`;
