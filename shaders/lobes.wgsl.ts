// The KHR material lobes (materials.ts FEATURE_LOBES): the edits that turn a composed forward module text (with the
// specular text, which a material with a lobe always takes) into its lobe text, one per set of sampled maps. They are
// applied to the finished module text, as coat over glass is (forward-pipelines.ts), so every text without a lobe stays
// as it is. A lobe whose factor is 0 on a material takes the stock calls in the shader.
//
// KHR_materials_sheen (the extension's appendix): D is the "Charlie" distribution of Estevez and Kulla with
// αg = roughness², V = 1 / ((1 + Λ(N·V) + Λ(N·L)) · 4 N·V N·L) with their fit of Λ, and the base under the sheen is
// scaled by min(1 − max3(colour) E(N·V), 1 − max3(colour) E(N·L)), E the lobe's directional albedo (sheen-albedo.ts).
// The environment has no Charlie-filtered levels: the sheen reflects colour × E(N·V) × the diffuse irradiance / π,
// which is exact under a uniform environment.
import { editText } from './edit-text.ts';
import { SHEEN_ALBEDO, SHEEN_ALBEDO_SIZE, SHEEN_MIN_ROUGHNESS } from './sheen-albedo.ts';
import { LOBE_SHARED_IRIDESCENCE, LOBE_SHARED_SHEEN, LOBE_SLOTS, lobeBindings, lobeMaps } from '../src/render/lobe-layout.ts';
import { bindingsWgsl } from '../src/render/bindings.ts';
import { materialFloatsWgsl } from '../src/render/material-layout.ts';
import { ML_ANISOTROPY, ML_DIFFUSE, ML_IRIDESCENCE, ML_SHEEN, MLP_LINEAR, MLP_OFFSET, REGION_LOBES, REGION_LOBES_PLACEMENT } from '../src/render/lobe-layout.ts';

const LAST = SHEEN_ALBEDO_SIZE - 1;

const FUNCTIONS = /* wgsl */ `
// KHR_materials_sheen: the lobe's directional albedo E(N·V, roughness), bilinear in its table (sheen-albedo.ts).
const SHEEN_E = array<f32, ${SHEEN_ALBEDO.length}>(${SHEEN_ALBEDO.join(', ')});

fn sheenAlbedo(NoX: f32, roughness: f32) -> f32 {
  let x = sqrt(clamp((NoX - 0.001) / 0.999, 0.0, 1.0)) * ${LAST}.0;
  let y = clamp((roughness - ${SHEEN_MIN_ROUGHNESS}) / ${1 - SHEEN_MIN_ROUGHNESS}, 0.0, 1.0) * ${LAST}.0;
  let i = min(u32(x), ${LAST - 1}u);
  let j = min(u32(y), ${LAST - 1}u);
  let fx = x - f32(i);
  let fy = y - f32(j);
  let at = j * ${SHEEN_ALBEDO_SIZE}u + i;
  return mix(mix(SHEEN_E[at], SHEEN_E[at + 1u], fx), mix(SHEEN_E[at + ${SHEEN_ALBEDO_SIZE}u], SHEEN_E[at + ${SHEEN_ALBEDO_SIZE + 1}u], fx), fy);
}

// Estevez and Kulla's fit of the Charlie Λ, as the extension gives it.
fn sheenL(x: f32, alpha: f32) -> f32 {
  let t = (1.0 - alpha) * (1.0 - alpha);
  let a = mix(21.5473, 25.3245, t);
  let b = mix(3.82987, 3.32435, t);
  let c = mix(0.19823, 0.16801, t);
  let d = mix(-1.97760, -1.27393, t);
  let e = mix(-4.32054, -4.85967, t);
  return a / (1.0 + b * pow(x, c)) + d * x + e;
}

// N·V and N·L round past 1 where a surface is met head on, and pow of a negative base is undefined.
fn sheenLambda(cosTheta: f32, alpha: f32) -> f32 {
  if (cosTheta < 0.5) { return exp(sheenL(cosTheta, alpha)); }
  return exp(2.0 * sheenL(0.5, alpha) - sheenL(max(1.0 - cosTheta, 0.0), alpha));
}

// D · V of the sheen lobe for one light.
fn sheenDV(NoV: f32, NoL: f32, NoH: f32, roughness: f32) -> f32 {
  let alpha = roughness * roughness;
  let inv = 1.0 / alpha;
  // The floor (Filament's, 2^-7) keeps pow from a zero base at N = H.
  let sin2h = max(1.0 - NoH * NoH, 0.0078125);
  let D = (2.0 + inv) * pow(sin2h, inv * 0.5) / (2.0 * PI);
  let V = 1.0 / max((1.0 + sheenLambda(NoV, alpha) + sheenLambda(NoL, alpha)) * 4.0 * NoV * NoL, 1e-6);
  return D * V;
}

fn maxChannel(c: vec3f) -> f32 {
  return max(c.r, max(c.g, c.b));
}

// KHR_materials_diffuse_roughness: the energy-preserving Oren-Nayar BRDF of Portsmouth, Kutz and Hill (EON, JCGT 14
// (1), 2025, Listing 1), the model the extension names, with its fitted albedo of the Fujii lobe.
fn fonAlbedo(mu: f32, r: f32) -> f32 {
  let m = 1.0 - mu;
  let g = m * (0.0571085289 + m * (0.491881867 + m * (-0.332181442 + m * 0.0714429953)));
  return (1.0 + r * g) / (1.0 + (0.5 - 2.0 / (3.0 * PI)) * r);
}

// f for a light at cosine muI seen at muO, LdotV the cosine between them; rho the base colour.
fn eonDiffuse(rho: vec3f, r: f32, muI: f32, muO: f32, LdotV: f32) -> vec3f {
  let t = LdotV - muI * muO;
  let s = select(t, t / max(muI, muO), t > 0.0);
  let AF = 1.0 / (1.0 + (0.5 - 2.0 / (3.0 * PI)) * r);
  let avg = AF * (1.0 + (2.0 / 3.0 - 28.0 / (15.0 * PI)) * r);
  let multiple = rho * rho * avg / (vec3f(1.0) - rho * (1.0 - avg));
  return (rho * AF * (1.0 + r * s)
    + multiple * (max(1e-7, 1.0 - fonAlbedo(muO, r)) * max(1e-7, 1.0 - fonAlbedo(muI, r)) / max(1e-7, 1.0 - avg))) / PI;
}

// KHR_materials_iridescence: the Fresnel of a thin film over the surface (the extension's "Iridescence Fresnel", after
// Belcour and Barla 2017), seen at cosine cos1, with outside IOR 1 and the base's F0 f0. Computed once per fragment
// at N·V, so it is the same for every light.
var<private> filmD: vec3f;
var<private> filmM: vec3f;

// The sensitivity of the eye's three channels to an optical path difference (nm) and a phase shift, in linear Rec. 709.
fn filmSensitivity(opd: f32, shift: vec3f) -> vec3f {
  let phase = 2.0 * PI * opd * 1.0e-9;
  let v = vec3f(5.4856e-13, 4.4201e-13, 5.2481e-13);
  let pos = vec3f(1.6810e6, 1.7953e6, 2.2084e6);
  let variance = vec3f(4.3278e9, 9.3046e9, 6.6121e9);
  var xyz = v * sqrt(2.0 * PI * variance) * cos(pos * phase + shift) * exp(-phase * phase * variance);
  xyz.x += 9.7470e-14 * sqrt(2.0 * PI * 4.5282e9) * cos(2.2399e6 * phase + shift.x) * exp(-4.5282e9 * phase * phase);
  xyz /= 1.0685e-7;
  return mat3x3f(vec3f(3.2404542, -0.9692660, 0.0556434), vec3f(-1.5371385, 1.8760108, -0.2040259), vec3f(-0.4985314, 0.0415560, 1.0572252)) * xyz;
}

fn iridescentFresnel(ior: f32, f0: vec3f, thickness: f32, cos1: f32) -> vec3f {
  let sin2Sq = (1.0 - cos1 * cos1) / (ior * ior);
  if (sin2Sq >= 1.0) { return vec3f(1.0); }
  let cos2 = sqrt(1.0 - sin2Sq);
  let r0 = (ior - 1.0) / (ior + 1.0);
  let R12 = r0 * r0 + (1.0 - r0 * r0) * schlickWeight(cos1);
  let T121 = 1.0 - R12;
  let sqrtF0 = sqrt(clamp(f0 + vec3f(0.0001), vec3f(0.0), vec3f(0.9999)));
  let baseIor = (vec3f(1.0) + sqrtF0) / (vec3f(1.0) - sqrtF0);
  let r1 = (baseIor - vec3f(ior)) / (baseIor + vec3f(ior));
  let R23 = r1 * r1 + (vec3f(1.0) - r1 * r1) * schlickWeight(cos2);
  let phi = vec3f(select(PI, 0.0, ior < 1.0)) + select(vec3f(0.0), vec3f(PI), baseIor < vec3f(ior));
  let opd = 2.0 * ior * thickness * cos2;
  let R123 = clamp(R12 * R23, vec3f(1e-5), vec3f(0.9999));
  let r123 = sqrt(R123);
  let Rs = T121 * T121 * R23 / (vec3f(1.0) - R123);
  var I = vec3f(R12) + Rs;
  var Cm = Rs - vec3f(T121);
  for (var m = 1; m <= 2; m++) {
    Cm *= r123;
    I += Cm * 2.0 * filmSensitivity(f32(m) * opd, f32(m) * phi);
  }
  return max(I, vec3f(0.0));
}

// The diffuse light under the film, as a share of what it is without one.
fn filmDiffuse(s: Surface) -> f32 {
  return mix(1.0, 1.0 - maxChannel(filmD), s.film.x);
}

// The environment's specular split sum under the film: the film's Fresnel over the lobe's reflectance at F = 1.
fn filmSplit(s: Surface, stock: vec3f, NoV: f32) -> vec3f {
  if (s.film.x <= 0.0) { return stock; }
  return mix(stock, mix(filmD, filmM, s.metallic) * envBRDFApprox(vec3f(1.0), s.roughness, NoV), s.film.x);
}

// The metal's scatter of the custom environment, with the film's Fresnel in place of the base colour.
fn lobeMetalScatter(s: Surface, e: f32, b: f32) -> EnvironmentScatter {
  let f0 = mix(clamp(s.base, vec3f(0.0), vec3f(1.0)), filmM, s.film.x);
  return environmentScatter(f0, mix(1.0, maxChannel(filmM), s.film.x), e, b);
}

// The directional albedo of eonDiffuse over that of Lambert (rho), which scales the diffuse light of the environment
// and the lightmaps: 1 without diffuse roughness.
fn diffuseScale(s: Surface, NoV: f32) -> vec3f {
  let r = s.diffuseRoughness;
  if (r <= 0.0) { return vec3f(1.0); }
  let AF = 1.0 / (1.0 + (0.5 - 2.0 / (3.0 * PI)) * r);
  let avg = AF * (1.0 + (2.0 / 3.0 - 28.0 / (15.0 * PI)) * r);
  let e = fonAlbedo(NoV, r);
  let rho = clamp(s.base, vec3f(0.0), vec3f(1.0));
  return vec3f(e) + rho * avg / (vec3f(1.0) - rho * (1.0 - avg)) * (1.0 - e);
}

// KHR_materials_anisotropy (the extension's appendix, after Burley): the GGX distribution and the height-correlated
// Smith visibility with α along the direction (at) and across it (ab). The alphas of D are widened by the pixel's
// kernel k, as footprintRoughness widens the lookup; V is not clamped to 1, as the isotropic one is not.
fn anisoD(NoH: f32, TdotH: f32, BdotH: f32, at: f32, ab: f32, k: f32) -> f32 {
  let wt = sqrt(min(at * at + k / FOOTPRINT_KERNEL, 1.0));
  let wb = sqrt(min(ab * ab + k / FOOTPRINT_KERNEL, 1.0));
  let a2 = wt * wb;
  let x = wb * TdotH;
  let y = wt * BdotH;
  let z = a2 * NoH;
  let w2 = a2 / (x * x + y * y + z * z);
  return a2 * w2 * w2 / PI;
}

fn anisoV(NoV: f32, NoL: f32, TdotV: f32, BdotV: f32, TdotL: f32, BdotL: f32, at: f32, ab: f32) -> f32 {
  let gv = NoL * sqrt(at * at * TdotV * TdotV + ab * ab * BdotV * BdotV + NoV * NoV);
  let gl = NoV * sqrt(at * at * TdotL * TdotL + ab * ab * BdotL * BdotL + NoL * NoL);
  return 0.5 / max(gv + gl, 1e-5);
}

// D · V of the specular lobe of one light: anisotropic where the material has a direction, the stock terms else.
fn lobeDV(s: Surface, N: vec3f, V: vec3f, L: vec3f, H: vec3f, NoV: f32, NoL: f32, a: f32, k: f32) -> f32 {
  let NoH = clamp(dot(N, H), 0.0, 1.0);
  let strength = s.aniso.w;
  if (strength <= 0.0) { return D_GGXFiltered(NoH, a, k) * V_SmithGGXCorrelated(NoV, NoL, a); }
  let T = s.aniso.xyz;
  let B = cross(N, T);
  let at = mix(a, 1.0, strength * strength);
  return anisoD(NoH, dot(T, H), dot(B, H), at, a, k)
    * anisoV(NoV, NoL, dot(T, V), dot(B, V), dot(T, L), dot(B, L), at, a);
}

// The normal the environment is reflected about, bent along the anisotropy (the extension's appendix).
fn lobeBent(s: Surface, N: vec3f, V: vec3f) -> vec3f {
  let strength = s.aniso.w;
  if (strength <= 0.0) { return N; }
  let B = cross(N, s.aniso.xyz);
  let bent = cross(cross(B, V), B);
  if (dot(bent, bent) < 1e-8) { return N; }
  let keep = 1.0 - strength * (1.0 - s.roughness);
  let a = keep * keep * keep * keep;
  return normalize(mix(normalize(bent), N, a));
}

// One light on a material with lobes: f · N·L.
fn brdfLobes(s: Surface, N: vec3f, V: vec3f, L: vec3f, NoV: f32, NoL: f32, a: f32, k: f32, f0: vec3f, f90: f32, d0Max: f32, w: f32, diffuseColor: vec3f, ms: vec3f) -> vec3f {
  var f: vec3f;
  if (s.diffuseRoughness > 0.0 || s.film.x > 0.0 || s.aniso.w > 0.0) {
    // The stock terms of brdfTermsSpecular, apart: the diffuse under the dielectric's Fresnel (the film's, where there
    // is one), Oren-Nayar where the material asks for it.
    let H = halfVector(L, V);
    let fresnel = schlickWeight(clamp(dot(V, H), 0.0, 1.0));
    let F = mix(f0 + (vec3f(f90) - f0) * fresnel, mix(filmD, filmM, s.metallic), s.film.x);
    let dielectric = s.specular.rgb + (vec3f(w) - s.specular.rgb) * fresnel;
    let dw = 1.0 - maxChannel(mix(dielectric, filmD, s.film.x));
    let spec = F * lobeDV(s, N, V, L, H, NoV, NoL, a, k) * ms;
    var diffuse = diffuseColor * (dw / PI);
    if (s.diffuseRoughness > 0.0) { diffuse = eonDiffuse(s.base, s.diffuseRoughness, NoL, NoV, dot(L, V)) * ((1.0 - s.metallic) * dw); }
    f = (diffuse + spec) * NoL;
  } else {
    f = brdfSpecular(N, V, L, NoV, NoL, a, k, f0, f90, d0Max, w, diffuseColor, ms);
  }
  let m = maxChannel(s.sheen.rgb);
  if (m > 0.0) {
    let H = halfVector(L, V);
    f = f * min(1.0 - m * sheenAlbedo(NoV, s.sheen.w), 1.0 - m * sheenAlbedo(NoL, s.sheen.w))
      + s.sheen.rgb * (sheenDV(NoV, NoL, clamp(dot(N, H), 0.0, 1.0), s.sheen.w) * NoL);
  }
  return f;
}

// The indirect light of the material under its sheen, and the sheen's own share of the diffuse irradiance / π.
fn sheenIndirect(s: Surface, NoV: f32, irradiance: vec3f, under: vec3f) -> vec3f {
  let m = maxChannel(s.sheen.rgb);
  if (m <= 0.0) { return under; }
  let e = sheenAlbedo(NoV, s.sheen.w);
  return under * (1.0 - m * e) + s.sheen.rgb * e * irradiance;
}

`;

const SURFACE = /* wgsl */ `
  // KHR_materials_sheen: colour (rgb) and roughness
  sheen: vec4f,
  // KHR_materials_diffuse_roughness
  diffuseRoughness: f32,
  // KHR_materials_iridescence: strength, the film's thickness in nm, its IOR
  film: vec3f,
  // KHR_materials_anisotropy: the direction in world space, across the shading normal, and the strength
  aniso: vec4f,`;

/** The text that reads the lobe blocks and the maps the second word names, after the emissive texel. */
function sample(word2: number): string {
  const mask = lobeMaps(word2), has = (name: string): boolean => (mask >>> LOBE_SLOTS.findIndex(s => s.name === name) & 1) !== 0;
  const shared = (word2 & LOBE_SHARED_SHEEN) !== 0;
  const thicknessMap = (word2 & LOBE_SHARED_IRIDESCENCE) !== 0 ? 'iridescenceTex' : has('iridescenceThicknessTex') ? 'iridescenceThicknessTex' : null;
  const tex = (name: string): string => `textureSample(${name}, materialSampler, lobeUv)`;
  return /* wgsl */ `
  // The KHR lobes' factors are the material's block of region ${REGION_LOBES}, their textures' one placement its block of
  // region ${REGION_LOBES_PLACEMENT} (material-layout.ts ML_*, MLP_*).
  let lobe = materials[${REGION_LOBES}u * frame.counts.w + in.ids.x];
${mask !== 0 ? `  let lobePlace = materials[${REGION_LOBES_PLACEMENT}u * frame.counts.w + in.ids.x];
  let lobeUv = vec2f(dot(${materialFloatsWgsl('lobePlace', MLP_LINEAR, 4)}.xy, uv), dot(${materialFloatsWgsl('lobePlace', MLP_LINEAR, 4)}.zw, uv)) + ${materialFloatsWgsl('lobePlace', MLP_OFFSET, 2)};
` : ''}  s.sheen = ${materialFloatsWgsl('lobe', ML_SHEEN, 4)};
${has('sheenColorTex') ? (shared
    ? `  s.sheen *= ${tex('sheenColorTex')};\n`
    : `  s.sheen = vec4f(s.sheen.rgb * ${tex('sheenColorTex')}.rgb, s.sheen.w);\n`) : ''}${has('sheenRoughnessTex') ? `  s.sheen.w *= ${tex('sheenRoughnessTex')}.a;\n` : ''}  s.sheen.w = clamp(s.sheen.w, ${SHEEN_MIN_ROUGHNESS}, 1.0);
  s.diffuseRoughness = ${materialFloatsWgsl('lobe', ML_DIFFUSE, 1)};${has('diffuseRoughnessTex') ? `\n  s.diffuseRoughness *= ${tex('diffuseRoughnessTex')}.r;` : ''}
  let filmBlock = ${materialFloatsWgsl('lobe', ML_IRIDESCENCE, 4)};
  s.film = vec3f(filmBlock.x, mix(filmBlock.z, filmBlock.w, ${thicknessMap !== null ? `${tex(thicknessMap)}.g` : '1.0'}), filmBlock.y);${has('iridescenceTex') ? `\n  s.film.x *= ${tex('iridescenceTex')}.r;` : ''}
  // A film of no thickness is no film.
  if (s.film.y <= 0.0) { s.film.x = 0.0; }
  // The direction turns in the vertex tangents' frame, then lies across the shading normal. The lobe is the same for a
  // direction and its opposite, so only the bitangent's handedness against the tangent matters.
  let an = ${materialFloatsWgsl('lobe', ML_ANISOTROPY, 4)}.xyz;
  var anisoDir = vec2f(1.0, 0.0);
  var anisoStrength = an.x;${has('anisotropyTex') ? `
  let anisoTexel = ${tex('anisotropyTex')}.rgb;
  anisoDir = anisoTexel.rg * 2.0 - vec2f(1.0);
  anisoStrength *= anisoTexel.b;` : ''}
  anisoDir = vec2f(an.y * anisoDir.x - an.z * anisoDir.y, an.z * anisoDir.x + an.y * anisoDir.y);
  let vt = in.tangent.xyz - s.ng * dot(s.ng, in.tangent.xyz);
  let vb = in.tangent.w * cross(select(-s.ng, s.ng, front), vt);
  var along = vt * anisoDir.x + vb * anisoDir.y;
  along -= s.n * dot(s.n, along);
  let alongSq = dot(along, along);
  s.aniso = select(vec4f(0.0), vec4f(along * inverseSqrt(alongSq), anisoStrength), alongSq > 1e-10);`;
}

const STOCK_DIRECT = 'brdfSpecular(N, V, L, NoV, NoL, a, s.footprint, f0, f90, d0Max, s.specular.a, diffuseColor, ms)';
const custom = (irradiance: string, d0 = 's.specular.rgb', d90 = 's.specular.a'): string => `customEnvironment(s, N, V, NoV, a, maxMip, ${irradiance}, ${d0}, ${d90})`;
const split = (irradiance: string, specular = 'envBRDFApproxSpecular(f0, f90, s.roughness, NoV)'): string => `diffuseColor * ${irradiance} + prefiltered * ${specular}`;
const SCALED = 'indirectDiffuse * diffuseScale(s, NoV)';
const FILM_D0 = 'mix(s.specular.rgb, filmD, s.film.x)', FILM_D90 = 'mix(s.specular.a, maxChannel(filmD), s.film.x)';
const FILM_SPLIT = 'filmSplit(s, envBRDFApproxSpecular(f0, f90, s.roughness, NoV), NoV)';
/** The film's Fresnel, once per fragment, after NoV. */
const FILM = `
  if (s.film.x > 0.0) {
    filmD = iridescentFresnel(s.film.z, s.specular.rgb, s.film.y, NoV);
    filmM = iridescentFresnel(s.film.z, s.base, s.film.y, NoV);
  }`;

/** The lobe text of a composed forward module text `base`, for the maps the second word `word2` names. */
export function forwardLobesWgsl(base: string, word2: number): string {
  const bindings = bindingsWgsl(1, lobeBindings(lobeMaps(word2))).trimEnd();
  return editText(base, [
    ['fn shadeSurface(', `${bindings}${FUNCTIONS}fn shadeSurface(`, 1],
    ['  emissive: vec3f,', `  emissive: vec3f,${SURFACE}`, 1],
    ['  s.emissive = m.emissive.rgb * emissiveTexel;', `  s.emissive = m.emissive.rgb * emissiveTexel;${sample(word2)}`, 1],
    ['  let NoV = max(dot(N, V), 1e-4);', `  let NoV = max(dot(N, V), 1e-4);${FILM}`, 1],
    ['let R = reflect(-V, N);', 'let R = reflect(-V, lobeBent(s, N, V));', 1],
    ['let reflection = mix(reflect(-V, N), N, alpha * alpha);', 'let bentN = lobeBent(s, N, V);\n    let reflection = mix(reflect(-V, bentN), bentN, alpha * alpha);', 1],
    ['environmentScatter(clamp(s.base, vec3f(0.0), vec3f(1.0)), 1.0, e, b)', 'lobeMetalScatter(s, e, b)', 1],
    [STOCK_DIRECT, 'brdfLobes(s, N, V, L, NoV, NoL, a, s.footprint, f0, f90, d0Max, s.specular.a, diffuseColor, ms)', 3],
    [`let indirect = ${custom('indirectDiffuse')};`, `let indirect = sheenIndirect(s, NoV, indirectDiffuse, ${custom(SCALED, FILM_D0, FILM_D90)});`, 1],
    [`(${split('indirectDiffuse')}) * s.occlusion;`, `sheenIndirect(s, NoV, indirectDiffuse, ${split(`${SCALED} * filmDiffuse(s)`, FILM_SPLIT)}) * s.occlusion;`, 1],
  ], 'KHR lobes');
}
