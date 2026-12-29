// What a scene samples, counted against a WebGL 2 context below the specification's limits (low-limits.ts) before
// anything compiles: gl/scene.ts and gl/edit-gl.ts load this only there.
//
// A material whose occlusion or height map sits on a unit the context does not have gives that map up. A material whose
// program declares more samplers than the fragment stage takes gives up maps in GIVE_WAY's order, the least visible
// first, until it fits. One report a build names each material and what it is drawn without. Never
// given up: the base colour and the transmission map (they say what is there to see), a hook's textures and an
// impostor's atlases (its program is written for them), a custom environment's BRDF table, and a map listed in
// MaterialDesc.animatedUv, whose placement the game writes. A material that needs more even so fails, by name.
//
// The scene-wide readers are not counted at a build: volumetric glass and fade (gl/volume-pass.ts glVolumeMode) and the
// irradiance grid (gl/irradiance-grid.ts) count the fitted materials after this and stay off where they do not fit, so
// a map goes before they come. An edit's materials join a scene that has settled them, so they count what it draws with.
// Volumes, particles, bloom, depth of field and the output pass sample no more than the start needs (START_*).

import {
  MORPH_VERTEX_SAMPLERS, START_VERTEX_SAMPLERS, UNIT_HOOK_TEXTURES,
} from '../../../shaders/gl/forward.glsl.ts';
import { PARTICLE_UNITS } from '../../../shaders/gl/particle-units.glsl.ts';
import { fail } from '../../core/assert.ts';
import type { SecondaryUvSlot } from '../../scene-contract/content-types.ts';
import type { ResolvedContent, ResolvedMaterial } from '../content-defaults.ts';
import { AO_UNIT, BUMP_UNIT } from '../state-layout.ts';
import type { FogSpace } from '../fog.ts';
import { receivesIrradianceGrid } from '../forward-variants.ts';
import type { HookDef } from '../hook-core.ts';
import { alphaClass, animatedSlots, materialFeatures, materialFeatures2 } from '../materials.ts';
import { validateMaterial } from '../material-options.ts';
import type { SceneOptions } from '../renderer.ts';
import type { LowLimits } from './low-limits.ts';
import { fragmentSamplers as programSamplers, hookSamplers, GL_IRRADIANCE_GRID, optionsOf } from './programs.ts';

/** What a scene's forward programs are built with besides the material: their fog, glass path, environment and mode (GlRenderScene.forwardMode). */
interface ForwardSetup {
  readonly fog: FogSpace | null;
  readonly glassFallback: boolean;
  readonly custom: boolean;
  readonly mode: number;
}

/** Where a report goes: onError, else the console, as a notice that is no GPU error (stats.gpuErrors does not count it). */
interface Reporter { readonly onError: ((message: string) => void) | null }

/**
 * What a material can be drawn without, in the order it gives way: its field, as the report names it, its secondaryUv
 * slot, and the material without it. A step that takes no sampler off this material is passed over, so a coat goes only
 * for its strength map, and only with its other maps gone: without the map the coat would lie where the map leaves none.
 * For the same reason emission goes with its map, and a metallic-roughness map leaves a dielectric of its roughness
 * factor.
 */
export const GIVE_WAY: readonly (readonly [field: string, slot: SecondaryUvSlot | null, without: (m: ResolvedMaterial) => ResolvedMaterial])[] = [
  // Occlusion darkens ambient light only and a height map bends the normal a little: they go before anything else.
  ['occlusion', 'occlusion', m => ({ ...m, occlusion: undefined })],
  ['bump', 'bump', m => ({ ...m, bump: undefined })],
  // A KHR lobe's detail maps go next, as in lobes.ts fitLobes; a whole lobe goes after the coat, as its strength map
  // cannot go alone.
  ['diffuseRoughness.texture', null, m => (m.diffuseRoughness ? { ...m, diffuseRoughness: { ...m.diffuseRoughness, texture: undefined } } : m)],
  ['sheen.roughnessTexture', null, m => (m.sheen ? { ...m, sheen: { ...m.sheen, roughnessTexture: undefined } } : m)],
  ['iridescence.thicknessTexture', null, m => (m.iridescence ? { ...m, iridescence: { ...m.iridescence, thicknessTexture: undefined } } : m)],
  ['clearcoat.normalTexture', null, m => ({ ...m, clearcoat: { ...m.clearcoat, normalTexture: undefined } })],
  ['clearcoat.roughnessTexture', null, m => ({ ...m, clearcoat: { ...m.clearcoat, roughnessTexture: undefined } })],
  ['specular.colorTexture', 'specularColor', m => ({ ...m, specular: { ...m.specular, colorTexture: undefined } })],
  ['specular.strengthTexture', 'specular', m => ({ ...m, specular: { ...m.specular, strengthTexture: undefined } })],
  ['glass.thicknessTexture', 'thickness', m => ({ ...m, glass: { transmission: 0, ...m.glass, thicknessTexture: undefined } })],
  ['clearcoat', null, m => ({ ...m, clearcoat: undefined })],
  ['iridescence', null, m => (m.iridescence ? { ...m, iridescence: undefined } : m)],
  ['anisotropy', null, m => (m.anisotropy ? { ...m, anisotropy: undefined } : m)],
  ['sheen', null, m => (m.sheen ? { ...m, sheen: undefined } : m)],
  ['normalTexture', 'normal', m => ({ ...m, normalTexture: undefined })],
  ['ormTexture', 'orm', m => ({ ...m, ormTexture: undefined, metallic: 0 })],
  ['emissiveTexture and its emission', 'emissive', m => ({ ...m, emissiveTexture: undefined, emissive: [0, 0, 0] })],
];

/** The samplers material `m`'s forward program declares in its fragment stage, `hook`'s textures among them. */
function fragmentSamplers(m: ResolvedMaterial, hook: HookDef | null, setup: ForwardSetup): number {
  const word = materialFeatures(m, setup.fog, setup.glassFallback);
  const word2 = materialFeatures2(m);
  return programSamplers(optionsOf(word, 0, 0, setup.custom, setup.mode, word2), hookSamplers(hook))
    + ((setup.mode & GL_IRRADIANCE_GRID) !== 0 && receivesIrradianceGrid(word, alphaClass(m, setup.glassFallback), hook) ? 1 : 0);
}

/** Fails, naming `what`, when it needs more texture units `of` one kind than the context has. */
function need(what: string, units: number, of: 'fragment' | 'vertex' | 'combined', low: LowLimits): void {
  if (units > low[of]) fail(`${what} needs ${units} ${of} texture units, and this WebGL 2 context has ${low[of]}`);
}

/** `m` without the field of one GIVE_WAY row and its place in the second UV set. */
function give(m: ResolvedMaterial, slot: SecondaryUvSlot | null, without: (m: ResolvedMaterial) => ResolvedMaterial): ResolvedMaterial {
  const less = without(m);
  return less.secondaryUv === undefined ? less : { ...less, secondaryUv: less.secondaryUv.filter(s => s !== slot) };
}

/**
 * `materials`, the first of them the scene's material `first`, each as it fits the context: without an occlusion or
 * height map whose unit it lacks and, where its fragment stage is below the promise (LowLimits.tight), with what fits
 * it. One report, starting with `where`, names all that gave something up. `textureCount` checks a material before its
 * word is read (material-options.ts validateMaterial).
 */
export function fitGlMaterials(
  low: LowLimits, reporter: Reporter, where: string, materials: readonly ResolvedMaterial[], first: number, textureCount: number,
  setup: ForwardSetup, hookOf: (m: ResolvedMaterial) => HookDef | null = () => null,
): ResolvedMaterial[] {
  const reduced: string[] = [];
  let pastUnits = false;
  const fitted = materials.map((given, k) => {
    const i = first + k, hook = hookOf(given), gone: string[] = [];
    // A stage that keeps the promise is no business of this file's, but for the two maps with units of their own.
    if (!low.tight && given.occlusion == null && given.bump == null) return given;
    validateMaterial(given, i, textureCount);
    let m = given;
    // The two maps sit on units of their own, past the hook textures' first six (state-layout.ts). `!= null`: a
    // material may spell an absent map as null.
    for (const [slot, unit] of [['occlusion', AO_UNIT], ['bump', BUMP_UNIT]] as const) {
      if (m[slot] == null || UNIT_HOOK_TEXTURES + unit < low.combined) continue;
      m = give(m, slot, less => ({ ...less, [slot]: undefined }));
      gone.push(slot);
      pastUnits = true;
    }
    let samplers = low.tight ? fragmentSamplers(m, hook, setup) : 0;
    for (const [field, slot, without] of GIVE_WAY) {
      if (samplers <= low.fragment) break;
      const next = give(m, slot, without);
      const left = fragmentSamplers(next, hook, setup);
      if (left >= samplers || animatedSlots(next) !== animatedSlots(m)) continue;
      m = next;
      samplers = left;
      gone.push(field);
    }
    need(`material ${i} (${m.name})${hook !== null && hook.textures.length > 0 ? ` with the textures of its hook '${hook.name}'` : ''}, even without the maps it can do without,`, samplers, 'fragment', low);
    if (gone.length > 0) reduced.push(`material ${i} (${m.name}) without ${gone.join(', ')}`);
    return m;
  });
  if (reduced.length > 0) {
    const limits = [...(low.tight ? [`samples at most ${low.fragment} textures in a fragment stage`] : []),
      ...(pastUnits ? [`has ${low.combined} texture units in all`] : [])];
    const message = `${where}: this WebGL 2 context ${limits.join(' and ')}, so it draws ${reduced.join('; ')}`;
    if (reporter.onError !== null) reporter.onError(message);
    else console.error('[zorza gl]', message);
  }
  return fitted;
}

/**
 * The content a scene builds with on such a context: its materials fitted (fitGlMaterials), or a failure that names
 * what needs more vertex units or units in all than there are: morph targets, a hook, or the scene's particles. `hooks`
 * are the scene's by name; a name not among them is refused later.
 */
export function fitGlScene(
  low: LowLimits, reporter: Reporter, content: ResolvedContent, opts: SceneOptions, hooks: ReadonlyMap<string, HookDef>,
  fog: FogSpace | null, glassFallback: boolean, custom: boolean,
): ResolvedContent {
  const setup = { fog, glassFallback, custom, mode: 0 };
  const hookOf = (m: ResolvedMaterial): HookDef | null => (m.hook === undefined ? null : hooks.get(m.hook) ?? null);
  if (opts.particles?.length) need('createScene: SceneOptions.particles', PARTICLE_UNITS, 'combined', low);
  for (const [i, m] of content.meshes.entries()) {
    if (m.morph !== undefined) need(`mesh ${i} (${m.name}) with morph targets`, START_VERTEX_SAMPLERS + MORPH_VERTEX_SAMPLERS, 'vertex', low);
  }
  const materials = fitGlMaterials(low, reporter, 'createScene', content.materials, 0, content.textures.length, setup, hookOf);
  checkGlHookUnits(low, materials, 0, setup, hookOf);
  return { ...content, materials };
}

/**
 * Fails, naming the material (the first is the scene's `first`), for a hook that needs more vertex units, or units in
 * all, than there are.
 */
export function checkGlHookUnits(
  low: LowLimits, materials: readonly ResolvedMaterial[], first: number, setup: ForwardSetup, hookOf: (m: ResolvedMaterial) => HookDef | null,
): void {
  for (const [k, m] of materials.entries()) {
    const hook = hookOf(m);
    if (hook === null) continue;
    // A vertex function's text declares the hook's textures too, and the material table when it has parameters.
    const textures = hook.textures.length, units = hookSamplers(hook), vertex = START_VERTEX_SAMPLERS + (hook.vertex ? (hook.params.length > 0 || hook.shared ? 1 : 0) + textures : 0);
    const what = `material ${first + k} (${m.name}) with its hook '${hook.name}'`;
    need(what, vertex, 'vertex', low);
    // The hook's units by number, and both stages' samplers together, which the context counts against the same limit.
    if (units > 0) need(what, Math.max(UNIT_HOOK_TEXTURES + units, vertex + fragmentSamplers(m, hook, setup)), 'combined', low);
  }
}
