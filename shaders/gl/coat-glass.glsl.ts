// The GLSL of KHR_materials_clearcoat over glass on WebGL 2, loaded with src/render/gl/coat-glass.ts only for a scene
// that declares a material with both (gl/scene.ts buildGlScene; an edit adds no glass), before its feature words,
// tables and groups are made, as shaders/coat-glass.wgsl.ts is on WebGPU. The forward text with CLEARCOAT and GLASS
// already layers the coat over everything the glass returns from shadeSurface (COAT_LAYER over the refracted capture in
// `direct`, its volume attenuation and the glass's own specular). This module makes the two changes that program still
// needs:
//
// - The coat's maps cannot take their usual units, which are the glass maps' (forward-units.glsl.ts UNIT_CLEARCOAT).
//   A glass material takes no hook, so its coat's maps take the hook textures' units: strength, roughness and normal at
//   UNIT_HOOK_TEXTURES and the two after it (src/render/gl/coat-glass.ts coatGlassGroup gives them to the group as its
//   hook textures). The samplers are renamed so that the forward table (FORWARD_SAMPLERS) leaves them to bindCoatGlass.
// - Under display-space fog the light through the glass joins after tone mapping (composeDisplayGlass), outside
//   COAT_LAYER, so it takes the coat's Fresnel there.
import { editText } from '../edit-text.ts';
import { UNIT_HOOK_TEXTURES } from './forward-units.glsl.ts';

/** The coat-over-glass names of the coat's samplers, in the order of their units from UNIT_HOOK_TEXTURES. */
const SAMPLERS: readonly (readonly [stock: string, renamed: string])[] = [
  ['clearcoatTex', 'glassCoatTex'], ['clearcoatRoughnessTex', 'glassCoatRoughnessTex'], ['clearcoatNormalTex', 'glassCoatNormalTex'],
];

const DISPLAY_TRANSMITTED = '  vec3 transmitted = refractedColor(s, V, max(dot(s.n, V), 1e-4));';

/**
 * The fragment text of a program with CLEARCOAT and GLASS: the coat's samplers renamed, the display text's transmitted
 * light dimmed.
 */
export function coatGlassGlsl(fragment: string): string {
  return editText(fragment, [
    ...SAMPLERS.map(([stock, renamed]) => [new RegExp(String.raw`\b${stock}\b`), renamed, 2] as const),
    [DISPLAY_TRANSMITTED, `${DISPLAY_TRANSMITTED.slice(0, -1)}
    * (1.0 - s.coat.x * (DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(max(dot(s.coatN, V), 1e-4))));`, 1],
  ], 'coat over glass');
}

/** Points a linked coat-over-glass program's coat samplers at their units (a program without them is left as it is). */
export function bindCoatGlass(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  for (let k = 0; k < SAMPLERS.length; k++) {
    const at = gl.getUniformLocation(program, SAMPLERS[k][1]);
    if (at !== null) gl.uniform1i(at, UNIT_HOOK_TEXTURES + k);
  }
}
