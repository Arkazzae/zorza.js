// The metallic-roughness BRDF (ARCHITECTURE §7): the constants live here once
// and feed both shaders/pbr.wgsl.ts and the CPU mirror below, which the tests
// integrate over the hemisphere (white furnace) and compare, function by
// function, with the WGSL text translated to JavaScript. Every function is
// one colour channel: the shader applies the same arithmetic per channel.

/** Lowest perceptual roughness (α = 0.045² ≈ 0.002): glTF says α must not be 0, where GGX is a delta. */
export const MIN_ROUGHNESS = 0.045;
/** Reflectance at normal incidence of the glTF dielectric (ior 1.5). */
export const DIELECTRIC_F0 = 0.04;

/**
 * Fit of the single-scattering directional albedo E_ss(μ, r) of the specular lobe
 * with F = 1, μ = N·V, r the perceptual roughness (tools/brdf-fit.ts):
 * E = K − (1 − x) · Σ ALBEDO_FIT[i][j] xⁱ rʲ, x = q / (Q + q), q = r² tan θ_v.
 * Scaled by K = 1 + ε so that it never falls below E_ss: the compensation then
 * never adds energy. Measured over r ∈ [MIN_ROUGHNESS, 1], μ ∈ [1e-4, 1], in single
 * precision: E_ss / E = 0.9779 … 0.9998.
 */
export const ALBEDO_FIT_Q = 2;
export const ALBEDO_FIT_K = 1.010204;
export const ALBEDO_FIT: readonly (readonly number[])[] = [
  [-0.02150661, 0.3790547, -2.499672, 5.837808, -2.993464],
  [0.02832677, 2.204507, -7.702027, 10.41469, -4.329532],
  [4.268402, -16.25113, 67.20862, -111.1877, 57.15614],
  [-10.49939, 31.30791, -131.7733, 221.1764, -113.6308],
  [6.670011, -18.10885, 76.38844, -127.8671, 65.85739],
];

/** GGX normal distribution D(h), α = `a`. */
export function distributionGgx(NoH: number, a: number): number {
  const a2 = a * a;
  const f = (NoH * a2 - NoH) * NoH + 1;
  return a2 / (Math.PI * f * f);
}

/** Height-correlated Smith visibility G / (4 N·L N·V). */
export function visibilitySmithGgxCorrelated(NoV: number, NoL: number, a: number): number {
  const a2 = a * a;
  const gv = NoL * Math.sqrt(NoV * NoV * (1 - a2) + a2);
  const gl = NoV * Math.sqrt(NoL * NoL * (1 - a2) + a2);
  return 0.5 / Math.max(gv + gl, 1e-5);
}

/** Schlick's (1 − V·H)⁵. */
export function schlickWeight(VoH: number): number {
  const m = 1 - VoH;
  const m2 = m * m;
  return m2 * m2 * m;
}

/** The fit of E_ss above. */
export function specularAlbedo(NoV: number, roughness: number): number {
  const s = roughness * roughness * Math.sqrt(Math.max(1 - NoV * NoV, 0));
  const x = s / (ALBEDO_FIT_Q * NoV + s);
  let p = 0;
  for (let i = ALBEDO_FIT.length - 1; i >= 0; i--) {
    const row = ALBEDO_FIT[i];
    let c = 0;
    for (let j = row.length - 1; j >= 0; j--) c = c * roughness + row[j];
    p = p * x + c;
  }
  return ALBEDO_FIT_K - (1 - x) * p;
}

/** Multiple-scattering compensation of the specular lobe (Turquin 2019): 1 + f0 (1 / E_ss − 1). */
export function energyCompensation(f0: number, albedo: number): number {
  return 1 + f0 * Math.max(1 / albedo - 1, 0);
}

/**
 * One channel of f · N·L for one light: specular F D V · `ms` plus Lambert diffuse
 * weighted by the dielectric Fresnel (glTF's fresnel_mix). `diffuseColor` is
 * base colour × (1 − metallic); `f0` mixes DIELECTRIC_F0 and the base colour by metallic.
 */
export function brdfTerms(NoV: number, NoL: number, NoH: number, VoH: number, a: number, f0: number, diffuseColor: number, ms: number): number {
  const w = schlickWeight(VoH);
  const F = f0 + (1 - f0) * w;
  const spec = F * (distributionGgx(NoH, a) * visibilitySmithGgxCorrelated(NoV, NoL, a)) * ms;
  const diff = (1 - DIELECTRIC_F0) * (1 - w) * diffuseColor * (1 / Math.PI);
  return (diff + spec) * NoL;
}
