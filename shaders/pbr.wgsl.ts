// Metallic-roughness BRDF: glTF 2.0 appendix B (GGX with α = roughness², the
// height-correlated Smith term, Schlick Fresnel, Lambert diffuse weighted by the
// dielectric Fresnel and by 1 − metallic), with the specular lobe compensated for
// multiple scattering (ARCHITECTURE §7). The BRDF's constants come from
// src/render/brdf.ts, whose CPU mirror the tests compare with this text.
// The scalar functions stay in the subset of WGSL the test translates (scalars and
// vec3f arithmetic per channel); brdf() alone takes vectors.

import { ALBEDO_FIT, ALBEDO_FIT_K, ALBEDO_FIT_Q, DIELECTRIC_F0, MIN_ROUGHNESS } from '../src/render/brdf.ts';
import { wgslFloat as f } from '../src/render/post-tonemap.ts';

// E = K − (1 − x) · P(x, r): Horner in r for each power of x, then in x.
const albedoRows = ALBEDO_FIT.map((row, i) =>
  `  let p${i} = ${row.slice(0, -1).map((c) => `${f(c)} + r * (`).join('')}${f(row[row.length - 1])}${')'.repeat(row.length - 1)};`).join('\n');
const albedoSum = ALBEDO_FIT.slice(1).map((_, i) => `p${i} + x * (`).join('') + `p${ALBEDO_FIT.length - 1}` + ')'.repeat(ALBEDO_FIT.length - 1);

export default /* wgsl */ `
const PI: f32 = 3.14159265359;
// α = MIN_ROUGHNESS²: glTF forbids α = 0, where GGX is a delta; below this the lobe
// is a numeric spike that aliases badly.
const MIN_ROUGHNESS: f32 = ${f(MIN_ROUGHNESS)};
const DIELECTRIC_F0: f32 = ${f(DIELECTRIC_F0)};

fn D_GGX(NoH: f32, a: f32) -> f32 {
  let a2 = a * a;
  let f = (NoH * a2 - NoH) * NoH + 1.0;
  return a2 / (PI * f * f);
}

// Height-correlated Smith visibility, already divided by 4·NoL·NoV.
fn V_SmithGGXCorrelated(NoV: f32, NoL: f32, a: f32) -> f32 {
  let a2 = a * a;
  let gv = NoL * sqrt(NoV * NoV * (1.0 - a2) + a2);
  let gl = NoV * sqrt(NoL * NoL * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-5);
}

// Schlick's (1 − V·H)⁵, shared by the specular Fresnel and the dielectric weight of the diffuse term.
fn schlickWeight(VoH: f32) -> f32 {
  let m = 1.0 - VoH;
  let m2 = m * m;
  return m2 * m2 * m;
}

// Single-scattering directional albedo E_ss(N·V, roughness) of the specular lobe with F = 1,
// fitted (tools/brdf-fit.ts) and scaled so that it never falls below the integral: 2.26 % above
// it at most, 0.02 % at least, over roughness [MIN_ROUGHNESS, 1] and N·V [1e-4, 1].
fn specularAlbedo(NoV: f32, roughness: f32) -> f32 {
  let s = roughness * roughness * sqrt(max(1.0 - NoV * NoV, 0.0));
  let x = s / (${f(ALBEDO_FIT_Q)} * NoV + s);
  let r = roughness;
${albedoRows}
  let p = ${albedoSum};
  return ${f(ALBEDO_FIT_K)} - (1.0 - x) * p;
}

// Multiple-scattering compensation of the specular lobe (Turquin 2019): the energy single
// scattering loses, 1/E_ss − 1, returned tinted by f0. A white metal under uniform light then
// reflects 97.6–99.98 % of it for N·V ≥ 0.003 instead of E_ss (down to 30.7 % at roughness 1).
fn energyCompensation(f0: vec3f, albedo: f32) -> vec3f {
  return vec3f(1.0) + f0 * max(1.0 / albedo - 1.0, 0.0);
}

// f · N·L for one light. f0 mixes DIELECTRIC_F0 and the base colour by metallic and
// diffuseColor is base × (1 − metallic): glTF's mix(dielectric_brdf, metal_brdf, metallic),
// whose diffuse part is weighted by the dielectric Fresnel only.
fn brdfTerms(NoV: f32, NoL: f32, NoH: f32, VoH: f32, a: f32, f0: vec3f, diffuseColor: vec3f, ms: vec3f) -> vec3f {
  let w = schlickWeight(VoH);
  let F = f0 + (vec3f(1.0) - f0) * w;
  let spec = F * (D_GGX(NoH, a) * V_SmithGGXCorrelated(NoV, NoL, a)) * ms;
  let diff = (1.0 - DIELECTRIC_F0) * (1.0 - w) * diffuseColor * (1.0 / PI);
  return (diff + spec) * NoL;
}

fn brdf(N: vec3f, V: vec3f, L: vec3f, NoV: f32, NoL: f32, a: f32, f0: vec3f, diffuseColor: vec3f, ms: vec3f) -> vec3f {
  let H = normalize(L + V);
  return brdfTerms(NoV, NoL, clamp(dot(N, H), 0.0, 1.0), clamp(dot(V, H), 0.0, 1.0), a, f0, diffuseColor, ms);
}

// Analytic split-sum environment BRDF (Karis, "Physically Based Shading on Mobile").
fn envBRDFApprox(f0: vec3f, roughness: f32, NoV: f32) -> vec3f {
  let c0 = vec4f(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4f(1.0, 0.0425, 1.04, -0.04);
  let r = roughness * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
  let ab = vec2f(-1.04, 1.04) * a004 + r.zw;
  return f0 * ab.x + ab.y;
}

// Geometric specular antialiasing (Tokuyoshi & Kaplanyan 2019, Filament form):
// widens roughness where the normal varies quickly across the pixel.
fn specularAA(n: vec3f, perceptualRoughness: f32) -> f32 {
  let du = dpdx(n);
  let dv = dpdy(n);
  let variance = 0.25 * (dot(du, du) + dot(dv, dv));
  let kernel = min(2.0 * variance, 0.18);
  let a = perceptualRoughness * perceptualRoughness;
  return sqrt(sqrt(clamp(a * a + kernel, 0.0, 1.0)));
}
`;
