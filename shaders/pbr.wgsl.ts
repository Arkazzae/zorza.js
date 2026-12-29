// Metallic-roughness BRDF: glTF 2.0 appendix B (GGX with α = roughness², the
// height-correlated Smith term, Schlick Fresnel, Lambert diffuse weighted by the
// dielectric Fresnel and by 1 − metallic), with the specular lobe compensated for
// multiple scattering and its distribution averaged over the pixel, which is the
// specular anti-aliasing (ARCHITECTURE §7). The BRDF's constants come from
// src/render/material-layout.ts, whose CPU mirror the tests compare with this text.
// The scalar functions stay in the subset of WGSL the test translates (scalars and
// vec3f arithmetic per channel); brdf() alone takes vectors.

import {
  ALBEDO_FIT, ALBEDO_FIT_K, ALBEDO_FIT_Q, DIELECTRIC_F0, FOOTPRINT_KERNEL, FOOTPRINT_MAX, FOOTPRINT_REACH, MIN_ROUGHNESS,
} from '../src/render/material-layout.ts';
import { wgslFloat as f } from '../src/render/material-layout.ts';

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
const FOOTPRINT_KERNEL: f32 = ${f(FOOTPRINT_KERNEL)};
const FOOTPRINT_MAX: f32 = ${f(FOOTPRINT_MAX)};
const FOOTPRINT_REACH: f32 = ${f(FOOTPRINT_REACH)};

// Specular anti-aliasing (ARCHITECTURE §7): the GGX distribution averaged over the normals one
// pixel holds. The kernel is the paraboloid 2 / (π k) · (1 − r² / k) in slope space, k its squared
// radius (specularFootprint below), and the average has a closed form, which this is, written so
// that no difference of nearly equal numbers is taken (src/render/brdf.ts has the formula).
// Away from the half-vector the average and GGX agree, because the kernel has no tail: only the
// part of a highlight narrower than a pixel changes. So beyond √FOOTPRINT_REACH kernel radii,
// where they are within 0.33 % of each other, and everywhere on a flat surface (k = 0), this
// returns GGX, a2 / (π (NoH² (a2 − 1) + 1)²): most lights of most pixels take that way out.
fn D_GGXFiltered(NoH: f32, a: f32, k: f32) -> f32 {
  let a2 = a * a;
  let c2 = NoH * NoH;
  let s2 = 1.0 - c2;
  let kc = k * c2;
  let ac = a2 * c2;
  if (s2 > FOOTPRINT_REACH * kc) { let f = s2 + ac; return a2 / (PI * f * f); }
  let p = s2 - kc;
  let t = sqrt(p * p + ac * (2.0 * (s2 + kc) + ac));
  let e = ac - p;
  var num = e + t + 2.0 * ac;
  var den = ac * (t + s2 + ac);
  if (e < 0.0) { num = 2.0 * (t - e + 2.0 * s2); den = (t - e) * (t + s2 + ac); }
  let n = num / den;
  let z = 0.5 * kc * n;
  // z − ln(1 + z) loses its digits for small z: its series there, to z⁸.
  if (z < 0.25) { return a2 * n * n * (0.5 + z * (${f(-1 / 3)} + z * (0.25 + z * (-0.2 + z * (${f(1 / 6)} + z * (${f(-1 / 7)} + z * 0.125)))))) * ${f(0.5 / Math.PI)}; }
  return a2 * n * n * (z - log(1.0 + z)) / (2.0 * PI * z * z);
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
// whose diffuse part is weighted by the dielectric Fresnel only. k is the pixel's kernel: the
// distribution is averaged over it, the visibility and ms, which hardly change across a pixel, are not.
fn brdfTerms(NoV: f32, NoL: f32, NoH: f32, VoH: f32, a: f32, k: f32, f0: vec3f, diffuseColor: vec3f, ms: vec3f) -> vec3f {
  let w = schlickWeight(VoH);
  let F = f0 + (vec3f(1.0) - f0) * w;
  let spec = F * (D_GGXFiltered(NoH, a, k) * V_SmithGGXCorrelated(NoV, NoL, a)) * ms;
  let diff = (1.0 - DIELECTRIC_F0) * (1.0 - w) * diffuseColor * (1.0 / PI);
  return (diff + spec) * NoL;
}

// The unit half vector of L and V. Where L = −V, normalize would divide 0 by 0: the max keeps the
// result finite (0 there), and below the threshold its length stays under 1.
fn halfVector(L: vec3f, V: vec3f) -> vec3f {
  let hv = L + V;
  return hv * inverseSqrt(max(dot(hv, hv), 1e-10));
}

fn brdf(N: vec3f, V: vec3f, L: vec3f, NoV: f32, NoL: f32, a: f32, k: f32, f0: vec3f, diffuseColor: vec3f, ms: vec3f) -> vec3f {
  let H = halfVector(L, V);
  return brdfTerms(NoV, NoL, clamp(dot(N, H), 0.0, 1.0), clamp(dot(V, H), 0.0, 1.0), a, k, f0, diffuseColor, ms);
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

// Squared radius of the pixel's kernel from d2, the larger of |∂n/∂x|² and |∂n/∂y|².
fn footprintKernel(d2: f32) -> f32 {
  return FOOTPRINT_KERNEL * min(d2, FOOTPRINT_MAX);
}

// The kernel of this pixel for D_GGXFiltered, from how far the geometric normal turns across it.
// Takes derivatives: call it in uniform control flow.
fn specularFootprint(n: vec3f) -> f32 {
  let du = dpdx(n);
  let dv = dpdy(n);
  return footprintKernel(max(dot(du, du), dot(dv, dv)));
}

// Roughness of the prefiltered environment lookup for a pixel of kernel k: a prefiltered cube can
// only be asked for a roughness, so α² is widened by the squared change of the normal across the
// pixel, k / FOOTPRINT_KERNEL (Tokuyoshi & Kaplanyan 2019). The lookup only: the energy terms keep
// the material's roughness, because averaging over a pixel moves light and removes none.
fn footprintRoughness(a: f32, k: f32) -> f32 {
  return sqrt(sqrt(min(a * a + k * ${f(1 / FOOTPRINT_KERNEL)}, 1.0)));
}
` as string;

/**
 * The BRDF with KHR_materials_specular, for the forward module of materials that have it
 * (forward.wgsl.ts forwardSpecularWgsl), which places it after the text above; the default
 * text does not contain it. brdfTermsSpecular stays in the translatable subset (brdf.test.ts).
 */
export const PBR_SPECULAR_WGSL: string = /* wgsl */ `
// glTF's mix(dielectric_brdf, metal_brdf, metallic) with KHR_materials_specular. The dielectric's f0 is
// d0 = min(f0 from the ior × specular colour, 1) × s and its f90 the specular weight s; f0 and f90 here are
// those mixed with the metal's by metallic. Its diffuse part is weighted by 1 − max over the channels of its
// Fresnel d0 + (s − d0) w, which is 1 − d0Max − (s − d0Max) w (src/render/brdf.ts brdfTermsSpecular).
fn brdfTermsSpecular(NoV: f32, NoL: f32, NoH: f32, VoH: f32, a: f32, k: f32, f0: vec3f, f90: f32, d0Max: f32, s: f32, diffuseColor: vec3f, ms: vec3f) -> vec3f {
  let w = schlickWeight(VoH);
  let F = f0 + (f90 - f0) * w;
  let spec = F * (D_GGXFiltered(NoH, a, k) * V_SmithGGXCorrelated(NoV, NoL, a)) * ms;
  let diff = (1.0 - d0Max - (s - d0Max) * w) * diffuseColor * (1.0 / PI);
  return (diff + spec) * NoL;
}

fn brdfSpecular(N: vec3f, V: vec3f, L: vec3f, NoV: f32, NoL: f32, a: f32, k: f32, f0: vec3f, f90: f32, d0Max: f32, s: f32, diffuseColor: vec3f, ms: vec3f) -> vec3f {
  let H = halfVector(L, V);
  return brdfTermsSpecular(NoV, NoL, clamp(dot(N, H), 0.0, 1.0), clamp(dot(V, H), 0.0, 1.0), a, k, f0, f90, d0Max, s, diffuseColor, ms);
}

// envBRDFApprox is f0 · A + B, B the share of a grazing view; with an f90 below 1 that share scales with it.
fn envBRDFApproxSpecular(f0: vec3f, f90: f32, roughness: f32, NoV: f32) -> vec3f {
  let b = envBRDFApprox(vec3f(0.0), roughness, NoV);
  return envBRDFApprox(f0, roughness, NoV) + (f90 - 1.0) * b;
}
`;
