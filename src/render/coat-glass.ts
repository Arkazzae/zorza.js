// The maps of glass on WebGPU, coated (KHR_materials_clearcoat) or not: what a scene with glass needs besides its text
// (forward-pipelines.ts loadGlass), before its groups and pipelines are made. Group 1 of a glass word declares only the
// optional maps it samples, which this module counts (coatGlassGroup, read by materials.ts groupFeatures) and takes out
// of the text (shaders/coat-glass.wgsl.ts). coat.ts fitCoatGlass makes a coat over glass fit the device's limit.
import { coatGlassWgsl as editCoatGlass, OPTIONAL } from '../../shaders/coat-glass.wgsl.ts';
import type { MaterialDesc } from '../scene-contract/content-types.ts';
import { FRAME_GROUP, MATERIAL_GROUP } from './bindings.ts';
import { fragmentTextures } from './material-options.ts';
import type { FogSpace } from './fog.ts';
import {
  FEATURE_CLEARCOAT, FEATURE_SPECULAR, FEATURE_SPECULAR_SHIFT, GROUP_ABSENT_SHIFT, GROUP_CLEARCOAT, GROUP_GLASS, GROUP_SPECULAR,
  SPECULAR_BOTH_MAPS, SPECULAR_COLOR_MAP, SPECULAR_WEIGHT_MAP, materialFeatures,
} from './materials.ts';

/**
 * The optional maps (OPTIONAL's order, one bit each) a glass word's text declares: the specular two only with the
 * specular layout, the coat's three only with a coat.
 */
function declared(word: number): number {
  return (word & FEATURE_SPECULAR ? 0b11 : 0) | 0b1100 | (word & FEATURE_CLEARCOAT ? 0b1110000 : 0);
}

/** The optional maps (OPTIONAL's order, one bit each) a glass word samples. */
export function coatGlassMaps(word: number): number {
  const s = (word & FEATURE_SPECULAR) >> FEATURE_SPECULAR_SHIFT;
  return (s === SPECULAR_WEIGHT_MAP || s === SPECULAR_BOTH_MAPS ? 1 : 0) | (s === SPECULAR_COLOR_MAP || s === SPECULAR_BOTH_MAPS ? 2 : 0)
    | ((word >>> 13) & 3) << 2 | ((word >>> 18) & 7) << 4;
}

/**
 * The group features (materials.ts GROUP_*) of a glass word: the specular, glass and coat textures, and
 * above GROUP_ABSENT_SHIFT the ones it leaves out, one bit each in the order the layout lists those it declares.
 */
export function coatGlassGroup(word: number): number {
  const all = declared(word), absent = all & ~coatGlassMaps(word);
  // Counted among the declared maps only, so that bit k is the layout's k-th optional entry.
  let bits = 0, k = 0;
  for (let b = 0; b < OPTIONAL.length; b++) if ((all >>> b) & 1) bits |= ((absent >>> b) & 1) << k++;
  return (word & FEATURE_SPECULAR ? GROUP_SPECULAR : 0) | GROUP_GLASS | (word & FEATURE_CLEARCOAT ? GROUP_CLEARCOAT : 0) | bits << GROUP_ABSENT_SHIFT;
}

/** The text of a glass forward module for a material whose feature word is `word` (shaders/coat-glass.wgsl.ts). */
export function coatGlassWgsl(text: string, word: number): string {
  return editCoatGlass(text, declared(word) & ~coatGlassMaps(word), (word & FEATURE_CLEARCOAT) !== 0);
}

/**
 * Sampled textures of a coat-over-glass variant: the frame's, the material's four, `targets` (the capture, and two more
 * with media) and its maps.
 */
export function coatGlassTextures(word: number, targets: number): number {
  let n = fragmentTextures(FRAME_GROUP) + fragmentTextures(MATERIAL_GROUP) + targets;
  for (let m = coatGlassMaps(word); m !== 0; m &= m - 1) n++;
  return n;
}

/**
 * Whether a coat over glass fits a WebGPU stage of `limit` textures (maxSampledTexturesPerShaderStage; coat.ts
 * fitCoatGlass), with the scene's fog space, its glass path and, with `media`, the volumetric glass's two textures
 * (FRAME_VOLUME_GLASS).
 */
export function coatGlassFits(fog: FogSpace | null, glassFallback: boolean, media: boolean, limit: number): (m: MaterialDesc) => boolean {
  const targets = glassFallback ? 0 : media ? 3 : 1;
  return (m) => coatGlassTextures(materialFeatures(m, fog, glassFallback), targets) <= limit;
}

/** What the start code calls (materials.ts glassMapsText), with short keys, as a bundler keeps the keys it reads. */
export const COAT_GLASS = { group: coatGlassGroup, text: coatGlassWgsl, maps: coatGlassMaps, fits: coatGlassFits };
