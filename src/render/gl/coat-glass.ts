// KHR_materials_clearcoat over glass on WebGL 2: what a scene needs besides the text (shaders/gl/coat-glass.glsl.ts,
// re-exported here), loaded with it only for a scene that declares a material with both (gl/scene.ts buildGlScene).
import type { MaterialDesc } from '../../scene-contract/content-types.ts';
import { forwardFragmentSamplers } from '../../../shaders/gl/forward.glsl.ts';
import type { FogSpace } from '../fog.ts';
import { materialFeatures, materialFeatures2 } from '../materials.ts';
import { GL_VOLUME_GLASS } from './program-store.ts';
import { optionsOf } from './programs.ts';
import { bindCoatGlass, coatGlassGlsl } from '../../../shaders/gl/coat-glass.glsl.ts';
import type { GlMaterialGroup } from './scene.ts';

export { bindCoatGlass, coatGlassGlsl };

/**
 * A coat-over-glass material's group: its coat's maps at the hook textures' units, whose samplers bindCoatGlass points
 * there.
 */
export function coatGlassGroup(group: GlMaterialGroup): GlMaterialGroup {
  const maps = group.coat ?? [];
  return { ...group, coat: null, hookTextures: maps.some(t => t !== null) ? maps : group.hookTextures };
}

/**
 * Whether a coat over glass fits a WebGL 2 context of `limit` units (MAX_TEXTURE_IMAGE_UNITS; coat.ts fitCoatGlass) as
 * its program counts them (forwardFragmentSamplers), with the scene's fog space, glass path and `custom` environment,
 * and with `media` the volumetric glass's two textures, so that a coat never turns the scene's volumetric glass off
 * (volume-pass.ts glVolumeMode): its maps give way first.
 */
export function coatGlassFits(fog: FogSpace | null, glassFallback: boolean, custom: boolean, media: boolean, limit: number): (m: MaterialDesc) => boolean {
  return (m) => forwardFragmentSamplers(optionsOf(materialFeatures(m, fog, glassFallback), 0, 0, custom, media ? GL_VOLUME_GLASS : 0, materialFeatures2(m))) <= limit;
}

/**
 * What the start code calls (programs.ts GlPrograms.coatGlass), with short keys, as a bundler keeps the keys it reads.
 */
export const GL_COAT_GLASS = { glsl: coatGlassGlsl, bind: bindCoatGlass, group: coatGlassGroup, fits: coatGlassFits };
