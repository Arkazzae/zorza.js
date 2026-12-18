// The WGSL of KHR_materials_clearcoat over glass on WebGPU, loaded with src/render/coat-glass.ts only for a scene that
// declares a material with both (renderer.ts buildRenderScene), before its feature words, tables and groups are made.
// The coat text of a glass module (forward.wgsl.ts forwardClearcoatWgsl on forwardGlassWgsl) already layers the coat
// over everything the glass returns from shadeSurface: the refracted capture with its volume attenuation (folded into
// `direct`), the glass's own specular and its environment, all dimmed by the coat's Fresnel at the view (coatLayer).
// This module makes the rest:
//
// - Group 1 declares only the optional maps the word samples. A glass layout declares the specular weight and colour
//   maps and the transmission and thickness maps whether sampled or not, and a coat its three maps: with the frame's
//   five textures, the material's four and the capture, a coat over glass would sample 17 textures, more than the 16 a
//   stage may sample by default. Here the layout (materials.ts groupFeatures, forward-pipelines.ts materialLayoutFor),
//   the group (materials-webgpu.ts makeMaterialGroup) and the text leave out the maps the word does not sample, so
//   the stage samples 10 textures and the maps the material has, 12 and those with volumetric media behind the glass
//   (FRAME_VOLUME_GLASS); src/render/coat-glass.ts counts them and makes the material fit the device's limit first.
// - Under display-space fog the light through the glass joins after tone mapping (composeDisplayGlass), outside
//   coatLayer, so it takes the coat's Fresnel there.
//
// The glass fallback (FEATURE_GLASS_FALLBACK, no capture) blends the scene behind it by alpha, which the coat does not
// change: only what the surface itself returns is layered.
import { editText, type ShaderEdit } from './edit-text.ts';

/**
 * The optional maps of a coat over glass in group-1 order (bindings.ts SPECULAR_TEXTURES, GLASS_TEXTURES,
 * CLEARCOAT_TEXTURES), with what stands in for a sample of one the word does not sample (a branch its constant skips).
 */
export const OPTIONAL: readonly (readonly [name: string, standIn: string])[] = [
  ['specularTex', 'vec4f(1.0)'], ['specularColorTex', 'vec4f(1.0)'], ['transmissionTex', 'vec4f(1.0)'], ['thicknessTex', 'vec4f(1.0)'],
  ['clearcoatTex', 'vec4f(1.0)'], ['clearcoatRoughnessTex', 'vec4f(1.0)'], ['clearcoatNormalTex', 'vec4f(0.5, 0.5, 1.0, 1.0)'],
];

const DISPLAY_TRANSMITTED = '  let transmitted = refractedColor(in, s, V, max(dot(s.n, V), 1e-4), true);';

/**
 * The coat-over-glass text of a forward module text with MODULE_CLEARCOAT and MODULE_GLASS: the optional maps of
 * `absent` (OPTIONAL's order, one bit each) gone, with their samples, and the display text's transmitted light dimmed
 * by the coat's Fresnel.
 */
export function coatGlassWgsl(text: string, absent: number): string {
  const edits: ShaderEdit[] = [];
  for (const [k, [name, standIn]] of OPTIONAL.entries()) {
    if (((absent >>> k) & 1) === 0) continue;
    edits.push(
      [new RegExp(String.raw`@group\(1\) @binding\(\d+\) var ${name}: texture_2d<f32>;\n?`), '', 1],
      [new RegExp(String.raw`textureSample\(${name}, materialSampler, \w+\)`), standIn, 1],
    );
  }
  edits.push([DISPLAY_TRANSMITTED, `${DISPLAY_TRANSMITTED.slice(0, -1)}
    * (1.0 - s.coat.x * (DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(max(dot(s.coatN, V), 1e-4))));`, [0, 1]]);
  return editText(text, edits, 'coat over glass');
}
