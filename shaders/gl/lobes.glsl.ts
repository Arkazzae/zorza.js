// The GLSL of the KHR material lobes, as shaders/lobes.wgsl.ts is on WebGPU (the formulas and their sources are named
// there): edits of the forward fragment text with SPECULAR, one per set of sampled maps. Loaded only for a scene with a
// lobe material. Their maps take the hook textures' units, one per LOBE_SLOTS slot: a material with a lobe has no hook.
import { editText } from '../edit-text.ts';
import { SHEEN_ALBEDO, SHEEN_ALBEDO_SIZE, SHEEN_MIN_ROUGHNESS } from '../sheen-albedo.ts';
import { LOBE_SHARED_IRIDESCENCE, LOBE_SHARED_SHEEN, LOBE_SLOTS, lobeMaps } from '../../src/render/lobe-layout.ts';
import { materialFloatsWgsl } from '../../src/render/material-layout.ts';
import { ML_ANISOTROPY, ML_DIFFUSE, ML_IRIDESCENCE, ML_SHEEN, MLP_LINEAR, MLP_OFFSET, REGION_LOBES, REGION_LOBES_PLACEMENT } from '../../src/render/lobe-layout.ts';
import { UNIT_HOOK_TEXTURES } from './forward-units.glsl.ts';

const LAST = SHEEN_ALBEDO_SIZE - 1;
const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

const FUNCTIONS = `
const float SHEEN_E[${SHEEN_ALBEDO.length}] = float[${SHEEN_ALBEDO.length}](${SHEEN_ALBEDO.map(float).join(', ')});

float sheenAlbedo(float NoX, float roughness) {
  float x = sqrt(clamp((NoX - 0.001) / 0.999, 0.0, 1.0)) * ${LAST}.0;
  float y = clamp((roughness - ${SHEEN_MIN_ROUGHNESS}) / ${1 - SHEEN_MIN_ROUGHNESS}, 0.0, 1.0) * ${LAST}.0;
  int i = min(int(x), ${LAST - 1});
  int j = min(int(y), ${LAST - 1});
  float fx = x - float(i);
  float fy = y - float(j);
  int at = j * ${SHEEN_ALBEDO_SIZE} + i;
  return mix(mix(SHEEN_E[at], SHEEN_E[at + 1], fx), mix(SHEEN_E[at + ${SHEEN_ALBEDO_SIZE}], SHEEN_E[at + ${SHEEN_ALBEDO_SIZE + 1}], fx), fy);
}

float sheenL(float x, float alpha) {
  float t = (1.0 - alpha) * (1.0 - alpha);
  float a = mix(21.5473, 25.3245, t);
  float b = mix(3.82987, 3.32435, t);
  float c = mix(0.19823, 0.16801, t);
  float d = mix(-1.97760, -1.27393, t);
  float e = mix(-4.32054, -4.85967, t);
  return a / (1.0 + b * pow(x, c)) + d * x + e;
}

float sheenLambda(float cosTheta, float alpha) {
  if (cosTheta < 0.5) { return exp(sheenL(cosTheta, alpha)); }
  return exp(2.0 * sheenL(0.5, alpha) - sheenL(1.0 - cosTheta, alpha));
}

float sheenDV(float NoV, float NoL, float NoH, float roughness) {
  float alpha = roughness * roughness;
  float inv = 1.0 / alpha;
  float sin2h = max(1.0 - NoH * NoH, 0.0078125);
  float D = (2.0 + inv) * pow(sin2h, inv * 0.5) / (2.0 * PI);
  float V = 1.0 / max((1.0 + sheenLambda(NoV, alpha) + sheenLambda(NoL, alpha)) * 4.0 * NoV * NoL, 1e-6);
  return D * V;
}

vec3 filmSensitivity(float opd, vec3 shift) {
  float phase = 2.0 * PI * opd * 1.0e-9;
  vec3 v = vec3(5.4856e-13, 4.4201e-13, 5.2481e-13);
  vec3 pos = vec3(1.6810e6, 1.7953e6, 2.2084e6);
  vec3 variance = vec3(4.3278e9, 9.3046e9, 6.6121e9);
  vec3 xyz = v * sqrt(2.0 * PI * variance) * cos(pos * phase + shift) * exp(-phase * phase * variance);
  xyz.x += 9.7470e-14 * sqrt(2.0 * PI * 4.5282e9) * cos(2.2399e6 * phase + shift.x) * exp(-4.5282e9 * phase * phase);
  xyz /= 1.0685e-7;
  return mat3(3.2404542, -0.9692660, 0.0556434, -1.5371385, 1.8760108, -0.2040259, -0.4985314, 0.0415560, 1.0572252) * xyz;
}

vec3 iridescentFresnel(float ior, vec3 f0, float thickness, float cos1) {
  float sin2Sq = (1.0 - cos1 * cos1) / (ior * ior);
  if (sin2Sq >= 1.0) { return vec3(1.0); }
  float cos2 = sqrt(1.0 - sin2Sq);
  float r0 = (ior - 1.0) / (ior + 1.0);
  float R12 = r0 * r0 + (1.0 - r0 * r0) * schlickWeight(cos1);
  float T121 = 1.0 - R12;
  vec3 sqrtF0 = sqrt(clamp(f0 + vec3(0.0001), vec3(0.0), vec3(0.9999)));
  vec3 baseIor = (vec3(1.0) + sqrtF0) / (vec3(1.0) - sqrtF0);
  vec3 r1 = (baseIor - vec3(ior)) / (baseIor + vec3(ior));
  vec3 R23 = r1 * r1 + (vec3(1.0) - r1 * r1) * schlickWeight(cos2);
  vec3 phi = vec3(ior < 1.0 ? 0.0 : PI) + mix(vec3(0.0), vec3(PI), lessThan(baseIor, vec3(ior)));
  float opd = 2.0 * ior * thickness * cos2;
  vec3 R123 = clamp(R12 * R23, vec3(1e-5), vec3(0.9999));
  vec3 r123 = sqrt(R123);
  vec3 Rs = T121 * T121 * R23 / (vec3(1.0) - R123);
  vec3 I = vec3(R12) + Rs;
  vec3 Cm = Rs - vec3(T121);
  for (int m = 1; m <= 2; m++) {
    Cm *= r123;
    I += Cm * 2.0 * filmSensitivity(float(m) * opd, float(m) * phi);
  }
  return max(I, vec3(0.0));
}

float fonAlbedo(float mu, float r) {
  float m = 1.0 - mu;
  float g = m * (0.0571085289 + m * (0.491881867 + m * (-0.332181442 + m * 0.0714429953)));
  return (1.0 + r * g) / (1.0 + (0.5 - 2.0 / (3.0 * PI)) * r);
}

vec3 eonDiffuse(vec3 rho, float r, float muI, float muO, float LdotV) {
  float t = LdotV - muI * muO;
  float s = t > 0.0 ? t / max(muI, muO) : t;
  float AF = 1.0 / (1.0 + (0.5 - 2.0 / (3.0 * PI)) * r);
  float avg = AF * (1.0 + (2.0 / 3.0 - 28.0 / (15.0 * PI)) * r);
  vec3 multiple = rho * rho * avg / (vec3(1.0) - rho * (1.0 - avg));
  return (rho * AF * (1.0 + r * s)
    + multiple * (max(1e-7, 1.0 - fonAlbedo(muO, r)) * max(1e-7, 1.0 - fonAlbedo(muI, r)) / max(1e-7, 1.0 - avg))) / PI;
}

float filmDiffuse(Surface s) {
  return mix(1.0, 1.0 - maxChannel(filmD), s.film.x);
}

vec3 filmSplit(Surface s, vec3 stock, float NoV) {
  if (s.film.x <= 0.0) { return stock; }
  return mix(stock, mix(filmD, filmM, s.metallic) * envBRDFApprox(vec3(1.0), s.roughness, NoV), s.film.x);
}

vec3 diffuseScale(Surface s, float NoV) {
  float r = s.diffuseRoughness;
  if (r <= 0.0) { return vec3(1.0); }
  float AF = 1.0 / (1.0 + (0.5 - 2.0 / (3.0 * PI)) * r);
  float avg = AF * (1.0 + (2.0 / 3.0 - 28.0 / (15.0 * PI)) * r);
  float e = fonAlbedo(NoV, r);
  vec3 rho = clamp(s.base, vec3(0.0), vec3(1.0));
  return vec3(e) + rho * avg / (vec3(1.0) - rho * (1.0 - avg)) * (1.0 - e);
}

float anisoD(float NoH, float TdotH, float BdotH, float at, float ab, float k) {
  float wt = sqrt(min(at * at + k / FOOTPRINT_KERNEL, 1.0));
  float wb = sqrt(min(ab * ab + k / FOOTPRINT_KERNEL, 1.0));
  float a2 = wt * wb;
  float x = wb * TdotH;
  float y = wt * BdotH;
  float z = a2 * NoH;
  float w2 = a2 / (x * x + y * y + z * z);
  return a2 * w2 * w2 / PI;
}

float anisoV(float NoV, float NoL, float TdotV, float BdotV, float TdotL, float BdotL, float at, float ab) {
  float gv = NoL * sqrt(at * at * TdotV * TdotV + ab * ab * BdotV * BdotV + NoV * NoV);
  float gl = NoV * sqrt(at * at * TdotL * TdotL + ab * ab * BdotL * BdotL + NoL * NoL);
  return 0.5 / max(gv + gl, 1e-5);
}

float lobeDV(Surface s, vec3 N, vec3 V, vec3 L, vec3 H, float NoV, float NoL, float a, float k) {
  float NoH = clamp(dot(N, H), 0.0, 1.0);
  float strength = s.aniso.w;
  if (strength <= 0.0) { return D_GGXFiltered(NoH, a, k) * V_SmithGGXCorrelated(NoV, NoL, a); }
  vec3 T = s.aniso.xyz;
  vec3 B = cross(N, T);
  float at = mix(a, 1.0, strength * strength);
  return anisoD(NoH, dot(T, H), dot(B, H), at, a, k)
    * anisoV(NoV, NoL, dot(T, V), dot(B, V), dot(T, L), dot(B, L), at, a);
}

vec3 brdfLobes(Surface s, vec3 N, vec3 V, vec3 L, float NoV, float NoL, float a, float k, vec3 f0, float f90, float d0Max, float w, vec3 diffuseColor, vec3 ms) {
  vec3 f;
  if (s.diffuseRoughness > 0.0 || s.film.x > 0.0 || s.aniso.w > 0.0) {
    vec3 H = halfVector(L, V);
    float fresnel = schlickWeight(clamp(dot(V, H), 0.0, 1.0));
    vec3 F = mix(f0 + (vec3(f90) - f0) * fresnel, mix(filmD, filmM, s.metallic), s.film.x);
    vec3 dielectric = s.specular.rgb + (vec3(w) - s.specular.rgb) * fresnel;
    float dw = 1.0 - maxChannel(mix(dielectric, filmD, s.film.x));
    vec3 spec = F * lobeDV(s, N, V, L, H, NoV, NoL, a, k) * ms;
    vec3 diffuse = diffuseColor * (dw / PI);
    if (s.diffuseRoughness > 0.0) { diffuse = eonDiffuse(s.base, s.diffuseRoughness, NoL, NoV, dot(L, V)) * ((1.0 - s.metallic) * dw); }
    f = (diffuse + spec) * NoL;
  } else {
    f = brdfSpecular(N, V, L, NoV, NoL, a, k, f0, f90, d0Max, w, diffuseColor, ms);
  }
  float m = maxChannel(s.sheen.rgb);
  if (m > 0.0) {
    vec3 H = halfVector(L, V);
    f = f * min(1.0 - m * sheenAlbedo(NoV, s.sheen.w), 1.0 - m * sheenAlbedo(NoL, s.sheen.w))
      + s.sheen.rgb * (sheenDV(NoV, NoL, clamp(dot(N, H), 0.0, 1.0), s.sheen.w) * NoL);
  }
  return f;
}

vec3 sheenIndirect(Surface s, float NoV, vec3 irradiance, vec3 under) {
  float m = maxChannel(s.sheen.rgb);
  if (m <= 0.0) { return under; }
  float e = sheenAlbedo(NoV, s.sheen.w);
  return under * (1.0 - m * e) + s.sheen.rgb * e * irradiance;
}

`;

/** The film's Fresnel of the fragment and what reads it before the functions below (shaders/lobes.wgsl.ts). */
const GLOBALS = `// The normal the environment is reflected about, bent along the anisotropy (aniso: direction, strength).
vec3 lobeBent(vec4 aniso, float roughness, vec3 N, vec3 V) {
  float strength = aniso.w;
  if (strength <= 0.0) { return N; }
  vec3 B = cross(N, aniso.xyz);
  vec3 bent = cross(cross(B, V), B);
  if (dot(bent, bent) < 1e-8) { return N; }
  float keep = 1.0 - strength * (1.0 - roughness);
  float a = keep * keep * keep * keep;
  return normalize(mix(normalize(bent), N, a));
}

vec3 filmD = vec3(0.0);
vec3 filmM = vec3(0.0);

float maxChannel(vec3 c) {
  return max(c.r, max(c.g, c.b));
}

`;

/** Before customEnvironment, where the text has it. */
const METAL_SCATTER = `EnvironmentScatter lobeMetalScatter(vec3 base, float strength, float e, float b) {
  vec3 f0 = mix(clamp(base, vec3(0.0), vec3(1.0)), filmM, strength);
  return environmentScatter(f0, mix(1.0, maxChannel(filmM), strength), e, b);
}

`;

const m = (v: string, at: number, count: 1 | 2 | 4): string => materialFloatsWgsl(v, at, count);

function sample(word2: number): string {
  const mask = lobeMaps(word2), has = (name: string): boolean => (mask >>> LOBE_SLOTS.findIndex(s => s.name === name) & 1) !== 0;
  const shared = (word2 & LOBE_SHARED_SHEEN) !== 0;
  const thicknessMap = (word2 & LOBE_SHARED_IRIDESCENCE) !== 0 ? 'iridescenceTex' : has('iridescenceThicknessTex') ? 'iridescenceThicknessTex' : null;
  return `
  {
    // forward.wgsl.ts's lobe block, region ${REGION_LOBES}·N + slot, and the maps' placement, region ${REGION_LOBES_PLACEMENT}·N + slot.
    MaterialParams lobe = readMaterial(${REGION_LOBES}u * blocks + v_ids.x);
${mask !== 0 ? `    MaterialParams lobePlace = readMaterial(${REGION_LOBES_PLACEMENT}u * blocks + v_ids.x);
    vec4 lobeLinear = ${m('lobePlace', MLP_LINEAR, 4)};
    vec2 lobeUv = vec2(dot(lobeLinear.xy, uv), dot(lobeLinear.zw, uv)) + ${m('lobePlace', MLP_OFFSET, 2)};
` : ''}    s.sheen = ${m('lobe', ML_SHEEN, 4)};
${has('sheenColorTex') ? (shared
    ? '    s.sheen *= texture(sheenColorTex, lobeUv);\n'
    : '    s.sheen = vec4(s.sheen.rgb * texture(sheenColorTex, lobeUv).rgb, s.sheen.w);\n') : ''}${has('sheenRoughnessTex') ? '    s.sheen.w *= texture(sheenRoughnessTex, lobeUv).a;\n' : ''}    s.sheen.w = clamp(s.sheen.w, ${SHEEN_MIN_ROUGHNESS}, 1.0);
    s.diffuseRoughness = ${m('lobe', ML_DIFFUSE, 1)};${has('diffuseRoughnessTex') ? '\n    s.diffuseRoughness *= texture(diffuseRoughnessTex, lobeUv).r;' : ''}
    vec4 filmBlock = ${m('lobe', ML_IRIDESCENCE, 4)};
    s.film = vec3(filmBlock.x, mix(filmBlock.z, filmBlock.w, ${thicknessMap !== null ? `texture(${thicknessMap}, lobeUv).g` : '1.0'}), filmBlock.y);${has('iridescenceTex') ? '\n    s.film.x *= texture(iridescenceTex, lobeUv).r;' : ''}
    if (s.film.y <= 0.0) { s.film.x = 0.0; }
    vec3 an = ${m('lobe', ML_ANISOTROPY, 4)}.xyz;
    vec2 anisoDir = vec2(1.0, 0.0);
    float anisoStrength = an.x;${has('anisotropyTex') ? `
    vec3 anisoTexel = texture(anisotropyTex, lobeUv).rgb;
    anisoDir = anisoTexel.rg * 2.0 - vec2(1.0);
    anisoStrength *= anisoTexel.b;` : ''}
    anisoDir = vec2(an.y * anisoDir.x - an.z * anisoDir.y, an.z * anisoDir.x + an.y * anisoDir.y);
    vec3 vt = v_tangent.xyz - s.ng * dot(s.ng, v_tangent.xyz);
    vec3 vb = v_tangent.w * cross(front ? s.ng : -s.ng, vt);
    vec3 along = vt * anisoDir.x + vb * anisoDir.y;
    along -= s.n * dot(s.n, along);
    float alongSq = dot(along, along);
    s.aniso = alongSq > 1e-10 ? vec4(along * inversesqrt(alongSq), anisoStrength) : vec4(0.0);
  }`;
}

const STOCK_DIRECT = 'brdfSpecular(N, V, L, NoV, NoL, a, s.footprint, f0, f90, d0Max, s.specular.a, diffuseColor, ms)';
const custom = (irradiance: string, d0 = 's.specular.rgb', d90 = 's.specular.a'): string => `customEnvironment(s, N, V, NoV, a, maxMip, ${irradiance}, ${d0}, ${d90})`;
const split = (irradiance: string, specular = 'envBRDFApproxSpecular(f0, f90, s.roughness, NoV)'): string => `diffuseColor * ${irradiance} + prefiltered * ${specular}`;
const SCALED = 'indirectDiffuse * diffuseScale(s, NoV)';
const FILM_D0 = 'mix(s.specular.rgb, filmD, s.film.x)', FILM_D90 = 'mix(s.specular.a, maxChannel(filmD), s.film.x)';
const FILM_SPLIT = 'filmSplit(s, envBRDFApproxSpecular(f0, f90, s.roughness, NoV), NoV)';
const FILM = `
  if (s.film.x > 0.0) {
    filmD = iridescentFresnel(s.film.z, s.specular.rgb, s.film.y, NoV);
    filmM = iridescentFresnel(s.film.z, s.base, s.film.y, NoV);
  }`;

/** The lobe text of a forward fragment text with SPECULAR, for the maps the second word `word2` names. */
export function forwardLobesGlsl(fragment: string, word2: number): string {
  const samplers = LOBE_SLOTS.filter((_, k) => (lobeMaps(word2) >>> k) & 1).map(s => `uniform sampler2D ${s.name};\n`).join('');
  // A custom environment's functions are in the text only of a scene that has one (forward-environment.glsl.ts).
  const env = fragment.includes('vec3 customEnvironment(Surface s,') ? 1 : 0;
  return editText(fragment, [
    ['vec3 shadeSurface(Surface s) {', `${FUNCTIONS}vec3 shadeSurface(Surface s) {`, 1],
    ['struct Surface {', `${GLOBALS}${samplers}struct Surface {`, 1],
    ['  vec3 emissive;\n', '  vec3 emissive;\n  vec4 sheen;  // KHR_materials_sheen: colour (rgb) and roughness\n  float diffuseRoughness;\n  vec3 film;  // KHR_materials_iridescence: strength, thickness in nm, IOR\n  vec4 aniso;  // KHR_materials_anisotropy: direction, strength\n', 1],
    ['  s.emissive = mp.emissive.rgb * emissiveTexel;', `  s.emissive = mp.emissive.rgb * emissiveTexel;${sample(word2)}`, 1],
    ['vec3 customEnvironment(Surface s,', `${METAL_SCATTER}vec3 customEnvironment(Surface s,`, env],
    ['  float NoV = max(dot(N, V), 1e-4);', `  float NoV = max(dot(N, V), 1e-4);${FILM}`, 1],
    ['vec3 R = reflect(-V, N);', 'vec3 R = reflect(-V, lobeBent(s.aniso, s.roughness, N, V));', 1],
    ['vec3 reflection = mix(reflect(-V, N), N, alpha * alpha);', 'vec3 bentN = lobeBent(s.aniso, s.roughness, N, V);\n    vec3 reflection = mix(reflect(-V, bentN), bentN, alpha * alpha);', env],
    ['environmentScatter(clamp(s.base, vec3(0.0), vec3(1.0)), 1.0, e, b)', 'lobeMetalScatter(s.base, s.film.x, e, b)', env],
    [STOCK_DIRECT, 'brdfLobes(s, N, V, L, NoV, NoL, a, s.footprint, f0, f90, d0Max, s.specular.a, diffuseColor, ms)', 1],
    [`vec3 indirect = ${custom('indirectDiffuse * diffuseShare')};`, `vec3 indirect = sheenIndirect(s, NoV, indirectDiffuse, ${custom(`diffuseShare * ${SCALED}`, FILM_D0, FILM_D90)});`, 1],
    [`(${split('indirectDiffuse')}) * s.occlusion;`, `sheenIndirect(s, NoV, indirectDiffuse, ${split(`${SCALED} * filmDiffuse(s)`, FILM_SPLIT)}) * s.occlusion;`, 1],
  ], 'KHR lobes');
}

/** Points a linked program's lobe samplers at their units (a program without them is left as it is). */
export function bindLobes(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  LOBE_SLOTS.forEach((s, k) => {
    const at = gl.getUniformLocation(program, s.name);
    if (at !== null) gl.uniform1i(at, UNIT_HOOK_TEXTURES + k);
  });
}

export const GL_LOBES = { glsl: forwardLobesGlsl, bind: bindLobes };
