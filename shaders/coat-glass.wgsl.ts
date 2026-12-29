// The WGSL of the maps of glass on WebGPU, coated (KHR_materials_clearcoat) or not, loaded with src/render/coat-glass.ts
// only for a scene with glass (material-options.ts, or coat.ts), before its groups and pipelines are made.
//
// - Group 1 declares only the optional maps the word samples. A glass layout would otherwise declare the specular weight
//   and colour maps and the transmission and thickness maps whether sampled or not, and a coat its three. With the
//   frame's five textures, the material's four, the capture and the two of volumetric media (FRAME_VOLUME_GLASS), a
//   plain pane would sample 16 textures, the whole default of one stage, with nothing left for decals or reflection
//   probes; a coat over it would sample 17. The layout (materials.ts groupFeatures), the group (materials-webgpu.ts
//   makeMaterialGroup) and the text leave out the maps the word does not sample, so the stage samples 10 textures and
//   the maps the material has, 12 and those with volumetric media. src/render/coat-glass.ts counts them, and coat.ts
//   makes a coat over glass fit the device's limit.
// - Under display-space fog the light through coated glass joins after tone mapping (composeDisplayGlass), outside
//   coatLayer, so it takes the coat's Fresnel there.
//
// The coat text of a glass module (forward.wgsl.ts forwardClearcoatWgsl on forwardGlassWgsl) already layers the coat
// over everything the glass returns from shadeSurface: the refracted capture with its volume attenuation (folded into
// `direct`), the glass's own specular and its environment, all dimmed by the coat's Fresnel at the view (coatLayer).
// The glass fallback (FEATURE_GLASS_FALLBACK, no capture) blends the scene behind it by alpha, which the coat does not
// change: only what the surface itself returns is layered.
import { editText, type ShaderEdit } from './edit-text.ts';

/**
 * The optional maps of glass, coated or not, in group-1 order (bindings.ts SPECULAR_TEXTURES, GLASS_TEXTURES,
 * CLEARCOAT_TEXTURES), with what stands in for a sample of one the word does not sample (a branch its constant skips).
 */
export const OPTIONAL: readonly (readonly [name: string, standIn: string])[] = [
  ['specularTex', 'vec4f(1.0)'], ['specularColorTex', 'vec4f(1.0)'], ['transmissionTex', 'vec4f(1.0)'], ['thicknessTex', 'vec4f(1.0)'],
  ['clearcoatTex', 'vec4f(1.0)'], ['clearcoatRoughnessTex', 'vec4f(1.0)'], ['clearcoatNormalTex', 'vec4f(0.5, 0.5, 1.0, 1.0)'],
];

const DISPLAY_TRANSMITTED = '  let transmitted = refractedColor(in, s, V, max(dot(s.n, V), 1e-4), true);';

/**
 * The text of a glass forward module: the optional maps of `absent` (OPTIONAL's order, one bit each) gone, with their
 * samples. With `coat` (MODULE_CLEARCOAT), the display text's transmitted light is dimmed by the coat's Fresnel too.
 */
export function coatGlassWgsl(text: string, absent: number, coat: boolean): string {
  const edits: ShaderEdit[] = [];
  for (const [k, [name, standIn]] of OPTIONAL.entries()) {
    if (((absent >>> k) & 1) === 0) continue;
    edits.push(
      [new RegExp(String.raw`@group\(1\) @binding\(\d+\) var ${name}: texture_2d<f32>;\n?`), '', 1],
      [new RegExp(String.raw`textureSample\(${name}, materialSampler, \w+\)`), standIn, 1],
    );
  }
  if (coat) edits.push([DISPLAY_TRANSMITTED, `${DISPLAY_TRANSMITTED.slice(0, -1)}
    * (1.0 - s.coat.x * (DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(max(dot(s.coatN, V), 1e-4))));`, [0, 1]]);
  return editText(text, edits, 'glass maps');
}
