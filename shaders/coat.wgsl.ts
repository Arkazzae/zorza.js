// KHR_materials_clearcoat (materials.ts FEATURE_CLEARCOAT, forward.wgsl.ts MODULE_CLEARCOAT): a clear dielectric
// layer over the surface. Its text is made by the edits below on the text with every other feature but fog, display
// colour, base placement, additive and the secondary UV set (which edit it in turn), so every text without a coat stays
// as it is (test/render/clearcoat.test.ts). sampleSurface reads the coat block (region REGION_CLEARCOAT) and the coat's
// textures; each light loop adds the coat's highlight on a line after the material's, whose own line stays as it is;
// and each lit return of shadeSurface passes through coatLayer, which dims what it returns by the coat's Fresnel at the
// view and adds the coat's light and its reflection of the environment, as KHR_materials_clearcoat's layering does.
// forward.wgsl.ts loads this text (loadCoatText) only for a scene with a coated material, so a page without one never
// fetches it; test/render/coat-text.test.ts pins every coated text.
import { editText } from './edit-text.ts';
import { CLEARCOAT_TEXTURES, bindingsWgsl } from '../src/render/bindings.ts';
import {
  MC_FACTORS, MC_UV_LINEAR, MC_UV_OFFSET, REGION_CLEARCOAT, materialFloatsWgsl,
} from '../src/render/material-layout.ts';

const COAT_DECLARATIONS = /* wgsl */ `

// KHR_materials_clearcoat: which of the coat's textures the pipeline samples (forward-pipelines.ts).
override MAP_CLEARCOAT: bool = false;
override MAP_CLEARCOAT_ROUGHNESS: bool = false;
override MAP_CLEARCOAT_NORMAL: bool = false;
${bindingsWgsl(1, CLEARCOAT_TEXTURES).trimEnd()}

// The coat's GGX highlight for one light, f · N·L, with the Fresnel term of the coat's IOR 1.5 (f0 = DIELECTRIC_F0).
fn coatSpecular(N: vec3f, V: vec3f, L: vec3f, NoV: f32, a: f32, k: f32) -> f32 {
  let NoL = dot(N, L);
  if (NoL <= 0.0) { return 0.0; }
  let H = halfVector(L, V);
  let F = DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(clamp(dot(V, H), 0.0, 1.0));
  return F * D_GGXFiltered(clamp(dot(N, H), 0.0, 1.0), a, k) * V_SmithGGXCorrelated(NoV, NoL, a) * NoL;
}

// The coat's reflection of the environment: the prefiltered cube at the coat's roughness along its normal's reflection,
// read as the material's own is (the GGX levels of a custom environment, customEnvironment), weighted by the split-sum
// response of f0 = DIELECTRIC_F0. Nothing when the environment is off.
fn coatEnvironment(s: Surface, V: vec3f, NoV: f32, a: f32, maxMip: f32) -> vec3f {
  if (frame.exposure.y <= 0.0) { return vec3f(0.0); }
  let N = s.coatN;
  let roughness = footprintRoughness(a, s.footprint);
  var lod = roughness * maxMip;
  var direction = reflect(-V, N);
  if (frame.post.w > 0.0) {
    lod = max(0.0, maxMip + log2(roughness));
    let leaned = mix(direction, N, a * a);
    direction = normalize(select(N, leaned, dot(leaned, leaned) > 1e-8));
  }
  let prefiltered = textureSampleLevel(envCube, envSampler, direction, lod).rgb * frame.exposure.y;
  return prefiltered * envBRDFApprox(vec3f(DIELECTRIC_F0), s.coat.y, NoV).x;
}

// What lies under the coat, dimmed by the coat's Fresnel at the view, and the coat's own light, each by its strength.
fn coatLayer(s: Surface, NoV: f32, under: vec3f, coat: vec3f) -> vec3f {
  let fc = s.coat.x * (DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(NoV));
  return under * (1.0 - fc) + coat * s.coat.x;
}`;

const COAT_SURFACE = /* wgsl */ `
  // KHR_materials_clearcoat: x strength, y roughness; the coat's normal
  coat: vec2f,
  coatN: vec3f,`;

const COAT_SAMPLE = /* wgsl */ `
  // KHR_materials_clearcoat: the factors and the coat textures' placement are the material's coat block, region
  // ${REGION_CLEARCOAT}: ${REGION_CLEARCOAT}·N + slot, N = frame.counts.w (material-layout.ts).
  let cc = materials[${REGION_CLEARCOAT}u * frame.counts.w + in.ids.x];
  let coatUv = vec2f(dot(${materialFloatsWgsl('cc', MC_UV_LINEAR, 4)}.xy, uv), dot(${materialFloatsWgsl('cc', MC_UV_LINEAR, 4)}.zw, uv)) + ${materialFloatsWgsl('cc', MC_UV_OFFSET, 2)};
  var coatStrength = ${materialFloatsWgsl('cc', MC_FACTORS, 1)};
  var coatRoughness = ${materialFloatsWgsl('cc', MC_FACTORS + 1, 1)};
  if (MAP_CLEARCOAT) { coatStrength *= textureSample(clearcoatTex, materialSampler, coatUv).r; }
  if (MAP_CLEARCOAT_ROUGHNESS) { coatRoughness *= textureSample(clearcoatRoughnessTex, materialSampler, coatUv).g; }
  s.coat = vec2f(clamp(coatStrength, 0.0, 1.0), clamp(coatRoughness, MIN_ROUGHNESS, 1.0));
  // Without a normal map of its own the coat follows the geometry, not the material's normal map (the extension's rule).
  s.coatN = s.ng;
  if (MAP_CLEARCOAT_NORMAL) {
    let coatTexel = textureSample(clearcoatNormalTex, materialSampler, coatUv).xy;
    // The frame the material's normal map takes (the vertex tangents), turned with the face as it is.
    let side = select(-1.0, 1.0, front);
    let n0 = s.ng * side;
    let t0 = normalize(in.tangent.xyz - n0 * dot(n0, in.tangent.xyz));
    let ct = t0 * side;
    let cb = in.tangent.w * cross(n0, t0) * side;
    var cn = coatTexel * 2.0 - 1.0;
    let cz = sqrt(clamp(1.0 - dot(cn, cn), 0.0, 1.0));
    cn *= ${materialFloatsWgsl('cc', MC_FACTORS + 2, 1)};
    s.coatN = normalize(ct * cn.x + cb * cn.y + s.ng * cz);
  }`;

const COAT_SHADE = /* wgsl */ `  // KHR_materials_clearcoat: the coat's light, gathered beside the material's in the light loops (coatSpecular).
  let coatA = s.coat.y * s.coat.y;
  let coatNoV = max(dot(s.coatN, V), 1e-4);
  var coatDirect = vec3f(0.0);
  var direct = vec3f(0.0)`;

/** The light loops' lines that add a light to the material, specular or not: the coat's line follows each. */
const DIRECT_LINE = /^( {4}direct \+= brdf\w*\(.*\) \* radiance;)$/gm;

/** [anchor, replacement, occurrences]: what turns a forward text into its coat text (and the light loops' lines). */
export const FORWARD_CLEARCOAT_EDITS: readonly (readonly [string, string, number])[] = [
  ['override MAP_EMISSIVE: bool = true;', `override MAP_EMISSIVE: bool = true;${COAT_DECLARATIONS}`, 1],
  ['  emissive: vec3f,', `  emissive: vec3f,${COAT_SURFACE}`, 1],
  ['  s.emissive = m.emissive.rgb * emissiveTexel;', `  s.emissive = m.emissive.rgb * emissiveTexel;${COAT_SAMPLE}`, 1],
  ['  var direct = vec3f(0.0)', COAT_SHADE, 1],
  ['{ return direct + s.emissive; }', '{ return coatLayer(s, coatNoV, direct + s.emissive, coatDirect); }', 1],
  [
    '    return direct + indirect * s.occlusion + s.emissive;',
    '    return coatLayer(s, coatNoV, direct + indirect * s.occlusion + s.emissive, coatDirect + coatEnvironment(s, V, coatNoV, coatA, maxMip) * s.occlusion);', 1,
  ],
  [
    '  return direct + indirect + s.emissive;',
    '  return coatLayer(s, coatNoV, direct + indirect + s.emissive, coatDirect + coatEnvironment(s, V, coatNoV, coatA, maxMip) * s.occlusion);', 1,
  ],
];

/** The coat text of a forward module's text without the coat (forward.wgsl.ts forwardModuleWgsl). */
export function forwardCoatWgsl(base: string): string {
  const text = editText(base, FORWARD_CLEARCOAT_EDITS, 'clear coat');
  return editText(text, [[DIRECT_LINE, '$1\n    coatDirect += coatSpecular(s.coatN, V, L, coatNoV, coatA, s.footprint) * radiance;', 3]], 'clear coat lights');
}
