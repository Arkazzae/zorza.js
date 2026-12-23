// The WebGL 2 half of the KHR material lobes (../lobes.ts): loads their text, fits the materials to the context's
// fragment stage and gives each lobe map its texture. A scene that declares a lobe (scene.ts) loads it.
import { forwardFragmentSamplers } from '../../../shaders/gl/forward.glsl.ts';
import type { GlTexture } from '../../gpu/resources.ts';
import type { MaterialDesc } from '../../scene-contract/content-types.ts';
import type { SceneOptions } from '../renderer.ts';
import type { ResolvedContent } from '../content-defaults.ts';
import type { FogSpace } from '../fog.ts';
import { LOBE_MAP_SHIFT, LOBE_SLOTS } from '../lobe-layout.ts';
import { fitLobes, lobeSamplers, lobeTextures } from '../lobes.ts';
import { FEATURE_VOLUME_FADE, lobeCode, materialFeatures, materialFeatures2 } from '../materials.ts';
import { optionsOf, type GlPrograms } from './programs.ts';

/** The lobe maps a second word samples, one per LOBE_SLOTS slot, null where it samples none. */
export function glLobeMaps(
  m: MaterialDesc, word2: number, pick: (index: number | undefined, usage: string, want: string) => GlTexture | null,
): (GlTexture | null)[] {
  const textures = lobeTextures(m);
  return LOBE_SLOTS.map((slot, k) => (((word2 >>> (LOBE_MAP_SHIFT + k)) & 1) !== 0
    ? pick(textures[k], slot.usage, slot.usage === 'color' ? 'rgba8unorm-srgb' : 'rgba8unorm') : null));
}

/**
 * The lobes' text loads into `programs`, and the content is fitted (fitLobes) to the fragment stage of `gl`; null where
 * every material is fitted later with all else it samples (unit-fit.ts).
 */
export async function openGlLobes(
  content: ResolvedContent, programs: GlPrograms, gl: WebGL2RenderingContext | null, fog: FogSpace | null, glassFallback: boolean,
  custom: boolean, opts: SceneOptions,
): Promise<ResolvedContent> {
  programs.lobes = (await import('../../../shaders/gl/lobes.glsl.ts')).GL_LOBES;
  lobeCode.glMaps = glLobeMaps;
  if (gl === null) return content;
  return { ...content, materials: fitLobes(content.materials, content.textures.length, m => {
    const word = materialFeatures(m, fog, glassFallback);
    // With the two textures of a volumetric fade where the material can take one (volume-pass.ts).
    return forwardFragmentSamplers(optionsOf(word, 0, 0, custom)) + lobeSamplers(materialFeatures2(m))
      + (opts.volumes?.length && (word & FEATURE_VOLUME_FADE) !== 0 ? 2 : 0);
  }, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number) };
}
