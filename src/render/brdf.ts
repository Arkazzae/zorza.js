// The metallic-roughness BRDF (ARCHITECTURE §7): the constants live here once
// and feed both shaders/pbr.wgsl.ts and the CPU mirror below, which the tests
// integrate over the hemisphere (white furnace) and compare, function by
// function, with the WGSL text translated to JavaScript. Every function is
// one colour channel: the shader applies the same arithmetic per channel.

/** Lowest perceptual roughness (α = 0.045² ≈ 0.002): glTF says α must not be 0, where GGX is a delta. */
export const MIN_ROUGHNESS = 0.045;
/** Side length of the shared environment table storing GGX E and its Schlick grazing share B. */
export const ENVIRONMENT_BRDF_SIZE = 64;
/**
 * Reflectance at normal incidence of the glTF dielectric (ior 1.5). KHR_materials_specular scales it by its
 * colour (materials.ts writes DIELECTRIC_F0 × specularColorFactor); KHR_materials_ior, not read yet, would
 * replace it there by ((ior − 1) / (ior + 1))².
 */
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

/**
 * Specular anti-aliasing: the distribution is averaged over the normals one pixel holds, with the
 * paraboloid kernel 2 / (π k) · (1 − r² / k) of squared radius k in slope space. k is this
 * constant times the larger of |∂n/∂x|² and |∂n/∂y|² (n the geometric normal): (j / 2π)², j the
 * first zero of the Bessel function J₂, which puts the first zero of the kernel's spectrum on
 * the pixel grid's fundamental frequency, so the light a highlight smaller than a pixel sends to
 * the pixels around it depends least on where between their centres it lies.
 */
export const FOOTPRINT_KERNEL = (5.135622301840684 / (2 * Math.PI)) ** 2;
/** Largest squared change of the normal across a pixel the kernel follows (0.42² rad², 24°): beyond it slope space stops being flat. */
export const FOOTPRINT_MAX = 0.18;
/**
 * Squared distance from the half-vector, in kernel radii, beyond which the average is taken to be the
 * distribution itself: out there the two differ by 4 k / (3 d²) to first order, 0.33 % at 20 radii.
 */
export const FOOTPRINT_REACH = 400;

/** GGX normal distribution D(h), α = `a`. */
export function distributionGgx(NoH: number, a: number): number {
  const a2 = a * a;
  const f = (NoH * a2 - NoH) * NoH + 1;
  return a2 / (Math.PI * f * f);
}

/** Squared radius k of the pixel's kernel from `d2`, the larger of |∂n/∂x|² and |∂n/∂y|². */
export function footprintKernel(d2: number): number {
  return FOOTPRINT_KERNEL * Math.min(d2, FOOTPRINT_MAX);
}

/**
 * GGX averaged over the pixel: D convolved in slope space with the paraboloid kernel of squared
 * radius `k`, in closed form. With d = tan θ_h and T = √((d² − k)² + α² (2 (d² + k) + α²)) it is
 * 2 α² (z − ln(1 + z)) / (π k² cos⁴ θ_h), z = (k − d² − α² + T) / (2 α²), written here so that
 * no difference of nearly equal numbers is taken: n is 2 z / (k cos² θ_h). Far from the
 * half-vector the average and the distribution agree, because the kernel has no tail, so beyond
 * √FOOTPRINT_REACH kernel radii, and everywhere on a flat surface (k = 0), this is
 * distributionGgx: most lights of most pixels cost what they cost without the kernel.
 */
export function distributionGgxFiltered(NoH: number, a: number, k: number): number {
  const a2 = a * a;
  const c2 = NoH * NoH;
  const s2 = 1 - c2;
  const kc = k * c2;
  const ac = a2 * c2;
  if (s2 > FOOTPRINT_REACH * kc) { const f = s2 + ac; return a2 / (Math.PI * f * f); }
  const p = s2 - kc;
  const t = Math.sqrt(p * p + ac * (2 * (s2 + kc) + ac));
  const e = ac - p;
  let num = e + t + 2 * ac;
  let den = ac * (t + s2 + ac);
  if (e < 0) { num = 2 * (t - e + 2 * s2); den = (t - e) * (t + s2 + ac); }
  const n = num / den;
  const z = 0.5 * kc * n;
  // z − ln(1 + z) loses its digits for small z: its series there, to z⁸.
  if (z < 0.25) { return a2 * n * n * (0.5 + z * (-1 / 3 + z * (0.25 + z * (-0.2 + z * (1 / 6 + z * (-1 / 7 + z * 0.125)))))) * (0.5 / Math.PI); }
  return a2 * n * n * (z - Math.log(1 + z)) / (2 * Math.PI * z * z);
}

/**
 * Roughness of the prefiltered environment lookup for a pixel of kernel `k`: α² widened by the
 * (capped) squared change of the normal across the pixel, k / FOOTPRINT_KERNEL. A prefiltered
 * cube can only be asked for a roughness, so this term keeps a widening (Tokuyoshi and Kaplanyan 2019).
 */
export function footprintRoughness(a: number, k: number): number {
  return Math.sqrt(Math.sqrt(Math.min(a * a + k * (1 / FOOTPRINT_KERNEL), 1)));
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
 * D is averaged over the pixel's kernel `k` (0: the plain distribution); V and `ms` are not,
 * they hardly change across a pixel.
 */
export function brdfTerms(NoV: number, NoL: number, NoH: number, VoH: number, a: number, k: number, f0: number, diffuseColor: number, ms: number): number {
  const w = schlickWeight(VoH);
  const F = f0 + (1 - f0) * w;
  const spec = F * (distributionGgxFiltered(NoH, a, k) * visibilitySmithGgxCorrelated(NoV, NoL, a)) * ms;
  const diff = (1 - DIELECTRIC_F0) * (1 - w) * diffuseColor * (1 / Math.PI);
  return (diff + spec) * NoL;
}

/**
 * brdfTerms with KHR_materials_specular (the pipelines of materials that have it). The dielectric's f0 is
 * d0 = min(DIELECTRIC_F0 × specular colour, 1) × s per channel and its f90 the weight s, so with the metal mixed in
 * by metallic `f0` is mix(d0, base colour, metallic) and `f90` mix(s, 1, metallic). The diffuse part is weighted by
 * 1 − max over the channels of the dielectric's Fresnel d0 + (s − d0) w, which is 1 − `d0Max` − (s − `d0Max`) w,
 * `d0Max` the largest channel of d0 (the extension's max_value; w ≥ 0 keeps the largest channel the largest).
 * With s = 1 and d0 = DIELECTRIC_F0 this is brdfTerms.
 */
export function brdfTermsSpecular(
  NoV: number, NoL: number, NoH: number, VoH: number, a: number, k: number, f0: number, f90: number, d0Max: number, s: number,
  diffuseColor: number, ms: number,
): number {
  const w = schlickWeight(VoH);
  const F = f0 + (f90 - f0) * w;
  const spec = F * (distributionGgxFiltered(NoH, a, k) * visibilitySmithGgxCorrelated(NoV, NoL, a)) * ms;
  const diff = (1 - d0Max - (s - d0Max) * w) * diffuseColor * (1 / Math.PI);
  return (diff + spec) * NoL;
}
