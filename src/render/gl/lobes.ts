// The WebGL 2 half of the KHR material lobes (../lobes.ts): loads their text, fits the materials to the context's
// fragment stage and gives each lobe map its texture. A scene that declares a lobe (scene.ts) loads it.
import { fail } from '../../core/assert.ts';
import type { GlTexture } from '../../gpu/resources.ts';
import type { MaterialDesc } from '../../scene-contract/content-types.ts';
import type { SceneOptions } from '../renderer.ts';
import type { ResolvedContent, ResolvedMaterial } from '../content-defaults.ts';
import { createFog, type FogSpace } from '../fog.ts';
import { LOBE_MAP_SHIFT, LOBE_SLOTS } from '../lobe-layout.ts';
import { declaresLobes, drawnMaterials, fitLobes, fitStateMaps, LOBES, lobeTextures } from '../lobes.ts';
import { useLobes, useStates } from '../material-family.ts';
import { coatCode, declaresCoat, declaresStates, FEATURE_VOLUME_FADE, materialFeatures, materialFeatures2 } from '../materials.ts';
import { fragmentSamplers, optionsOf } from './programs.ts';

/** The lobe maps a second word samples, one per LOBE_SLOTS slot, null where it samples none. */
export function glLobeMaps(
  m: MaterialDesc, pick: (index: number | undefined, usage: string, want: string) => GlTexture | null,
): (GlTexture | null)[] | null {
  const word2 = materialFeatures2(m), textures = lobeTextures(m);
  if (word2 === 0) return null;
  return LOBE_SLOTS.map((slot, k) => (((word2 >>> (LOBE_MAP_SHIFT + k)) & 1) !== 0
    ? pick(textures[k], slot.usage, slot.usage === 'color' ? 'rgba8unorm-srgb' : 'rgba8unorm') : null));
}

/**
 * For a WebGL 2 scene build with a material of an optional family, as ../lobes.ts openGpuLobes: sets materials.ts
 * `optional`, loads the texts, fits the maps to the fragment stage of `record`'s
 * context (the occlusion and height maps, then the lobes with fitLobes) and refuses a material that still
 * samples more. With `tight` every material is fitted later with all else it samples (unit-fit.ts).
 */
export async function openGlLobes(
  content: ResolvedContent, record: Reporter & { readonly gl: WebGL2RenderingContext }, tight: boolean | undefined, opts: SceneOptions,
  glassFallback: boolean, custom: boolean,
): Promise<ResolvedContent> {
  content = { ...content, materials: drawnMaterials(content.materials) };
  if (content.materials.some(declaresStates)) await openGlStates();
  const lobes = declaresLobes(content), volumes = !!opts.volumes?.length;
  if (lobes) useLobes(LOBES);
  // The fit validates the materials, which for a coated one needs the coat's code.
  if (content.materials.some(declaresCoat)) coatCode.m = (await import('../coat.ts')).COAT;
  if (lobes) await loadGlLobes();
  if (tight === true) return content;
  const gl = record.gl;
  const fog = opts.fog === undefined ? null : createFog(opts.fog).space;
  // The occlusion and height maps first, then the lobes': the order unit-fit.ts takes on a smaller stage. The two
  // textures of a volumetric fade are not counted: the fade turns off where they do not fit (volume-pass.ts).
  const mapped = content.materials.map(declaresStates);
  content = { ...content, materials: fitGlStates(content.materials, 0, 'createScene', record, fog, glassFallback, custom, false, gl) };
  if (lobes) content = { ...content, materials: fitGlLobes(content.materials, content.textures.length, fog, glassFallback, custom, volumes, gl) };
  const limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
  for (const [i, m] of content.materials.entries()) {
    if (!mapped[i]) continue;
    const n = glTextures(m, fog, glassFallback, custom, false);
    // A lost context reads every limit as 0 before its event has come.
    if (n > limit && !gl.isContextLost()) fail(`material ${i} (${m.name}): samples ${n} textures, more than the ${limit} one shader stage takes here, even without its occlusion and bump maps; give up another of its maps`);
  }
  return content;
}

/** Where a report goes: onError, else the console, as unit-fit.ts reports what it takes off. */
interface Reporter { readonly onError: ((message: string) => void) | null }

/**
 * fitStateMaps to the fragment stage of `gl`, for a build's materials and those an edit adds, the first of them the
 * scene's material `first`, with one report, starting with `where`, for all that gave a map up.
 */
export function fitGlStates<M extends ResolvedMaterial>(
  materials: readonly M[], first: number, where: string, reporter: Reporter, fog: FogSpace | null, glassFallback: boolean,
  custom: boolean, volumes: boolean, gl: WebGL2RenderingContext, held = 0,
): M[] {
  // A lost context reads every limit as 0. `held`: what decals and probes take of the stage.
  const limit = (gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number || Infinity) - held;
  const reduced: string[] = [];
  const fitted = fitStateMaps(materials, m => (declaresStates(m) ? glTextures(m, fog, glassFallback, custom, volumes) : 0), limit, first,
    (i, m, fields) => reduced.push(`material ${i} (${m.name}) without ${fields.join(', ')}`));
  if (reduced.length > 0) {
    const message = `${where}: this WebGL 2 context samples at most ${limit + held} textures in a fragment stage${held > 0 ? `, ${held} of them for decals and probes` : ''}, so it draws ${reduced.join('; ')}`;
    if (reporter.onError !== null) reporter.onError(message);
    else console.error('[zorza gl]', message);
  }
  return fitted;
}

/** As ../lobes.ts loadGpuLobes, with the GLSL, its binding and the maps of a material. */
export async function loadGlLobes(): Promise<void> {
  const text = await import('../../../shaders/gl/lobes.glsl.ts');
  Object.assign(LOBES, { glsl: text.forwardLobesGlsl, bind: text.bindLobes, glMaps: glLobeMaps });
}

/** As ../lobes.ts openGpuStates, with the GLSL, its binding and the maps of a material. */
export async function openGlStates(): Promise<void> {
  const [{ STATES }, text, maps] = await Promise.all([
    import('../material-states.ts'), import('../../../shaders/gl/material-states.glsl.ts'), import('./material-states.ts'),
  ]);
  const glsl = (fragment: string, word2: number, multisampled?: boolean): string =>
    text.forwardStatesGlsl(fragment, word2, multisampled, STATES.render!.of(word2)?.mode);
  Object.assign(STATES, { glsl, vertex: text.bumpVertexGlsl, bind: text.bindStates, glMaps: maps.glStateMaps });
  useStates(STATES);
}

/** How many textures the fragment stage samples for `m` as it would be drawn on WebGL 2. */
export function glTextures(m: MaterialDesc, fog: FogSpace | null, glassFallback: boolean, custom: boolean, volumes: boolean): number {
  const word = materialFeatures(m, fog, glassFallback);
  // With the two textures of a volumetric fade where the material can take one (volume-pass.ts).
  return fragmentSamplers(optionsOf(word, 0, 0, custom, 0, materialFeatures2(m)))
    + (volumes && (word & FEATURE_VOLUME_FADE) !== 0 ? 2 : 0);
}

/**
 * fitLobes to the fragment stage of `gl`, for a build's materials and those an edit adds, the first of them the scene's
 * material `first`; `custom`: the scene has a custom environment, `volumes`: it has volumetric media.
 */
export function fitGlLobes<M extends ResolvedMaterial>(
  materials: readonly M[], textureCount: number, fog: FogSpace | null, glassFallback: boolean, custom: boolean, volumes: boolean,
  gl: WebGL2RenderingContext, first = 0, held = 0,
): M[] {
  return fitLobes(materials, textureCount, m => glTextures(m, fog, glassFallback, custom, volumes), (gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number) - held, first);
}
