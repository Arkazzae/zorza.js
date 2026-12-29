// The texture units of what is added to a WebGL 2 scene after it was built (createDecals, createReflectionProbes): each
// takes two that none of the scene's materials binds, this file keeps who holds which, points the programs' samplers at
// them and moves a holder out of the way of materials an edit adds, or refuses the edit before anything changes. Loaded
// only by the entries that hold units. Load time, but for pointUnits, which a frame calls and which allocates nothing.

import { fail } from '../../core/assert.ts';
import {
  UNIT_CLEARCOAT_NORMAL, UNIT_HOOK_TEXTURES, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS, UNIT_SPECULAR, UNIT_SPECULAR_COLOR,
  UNIT_THICKNESS, UNIT_TRANSMISSION, UNIT_VOLUME_COLOR,
} from '../../../shaders/gl/forward-units.glsl.ts';
import type { HookDef } from '../hook-core.ts';
import { receivesIrradianceGrid } from '../forward-variants.ts';
import { ALPHA_BLEND, FEATURE_GLASS, FEATURE_TEXTURES, optional, type MaterialTables } from '../materials.ts';
import { fragmentSamplers, GL_IRRADIANCE_GRID, hookSamplers, optionsOf, type GlVariant } from './programs.ts';
import type { GlMaterialGroup, GlRenderScene } from './scene.ts';

/**
 * The units a holder may take, in the order they are tried: the hook textures' last four, then those of maps a scene may
 * not have. Not 23 to 26, where waters, a background and volume hooks bind their own in the middle of a frame; not the
 * split frame's opaque colour, which glass reads, the custom environment's BRDF table, or 31 (the irradiance grid, the
 * volumes' interval). Particles bind over 27 to 30, after which only the first-person layer draws: it binds the holders
 * again (GlRenderScene.rebind).
 */
const UNITS: readonly number[] = [
  30, 29, 28, 27, UNIT_VOLUME_COLOR, UNIT_THICKNESS, UNIT_TRANSMISSION, UNIT_SPECULAR_COLOR,
  UNIT_SPECULAR, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS,
];

/** Where a coat's three maps are bound, in the group's order (coat.ts bindGlCoat). */
const COAT_UNITS: readonly number[] = [UNIT_TRANSMISSION, UNIT_THICKNESS, UNIT_CLEARCOAT_NORMAL];

type Words = Pick<MaterialTables | GlRenderScene['materials'], 'featuresOf' | 'features2Of' | 'hookOf' | 'alphaOf'>;

/** What the decals' holder is called: the only one whose samplers a blended or glass program leaves out. */
export const DECALS = 'the decals';

/** Who may hold units, by its slot: the samplers of each, in the order of its units. */
export const DECAL_HOLDER = 0, PROBE_HOLDER = 1;

export interface UnitHolder {
  /** What an error calls it. */
  readonly name: string;
  readonly uniforms: readonly [string, string];
  /** The two units now: a holder reads them at every bind, since an edit may move them. */
  readonly units: [number, number];
  /** Binds its textures and samplers on those units. The keeper calls it again wherever the frame bound over them. */
  bind?: () => void;
  /** Told after a move. */
  moved?: () => void;
}

const holders = new WeakMap<GlRenderScene, (UnitHolder | undefined)[]>();

/** The units from 14 up that the draws of the scene's materials, and of `added` ones, read: none of them is a holder's. */
function boundUnits(
  scene: GlRenderScene, hooks: readonly (HookDef | null | undefined)[], added: readonly GlMaterialGroup[], addedHooks: readonly number[],
): Set<number> {
  const used = new Set<number>();
  if (scene.volumes !== undefined) used.add(UNIT_VOLUME_COLOR);
  // A hook's sceneDepthAt reads the unit after the hook's own textures.
  const depth = (id: number): void => {
    const hook = hooks[id];
    if (hook?.sceneDepth) used.add(UNIT_HOOK_TEXTURES + hook.textures.length);
  };
  scene.materials.hookOf?.forEach(depth);
  addedHooks.forEach(depth);
  if (scene.morph !== null) used.add(UNIT_MORPH_DELTAS).add(UNIT_MORPH_BLOCKS);
  const take = (group: GlMaterialGroup | undefined): void => {
    if (group === undefined) return;
    if (group.specular !== null) used.add(UNIT_SPECULAR);
    if (group.specularColor !== null) used.add(UNIT_SPECULAR_COLOR);
    if (group.transmission !== null) used.add(UNIT_TRANSMISSION);
    if (group.thickness !== null) used.add(UNIT_THICKNESS);
    group.coat?.forEach((map, k) => { if (map !== null) used.add(COAT_UNITS[k]); });
    // A hook's textures, a lobe's maps, and the occlusion and bump maps (material-states.ts) among them.
    for (let t = 0; t < group.hookTextures.length; t++) used.add(UNIT_HOOK_TEXTURES + t);
  };
  scene.materials.bindGroups.forEach(take);
  added.forEach(take);
  return used;
}

/** Two units a holder: those of `held` it can keep, else the first free below `limit`. Null where they do not fit. */
function choose(held: readonly (readonly number[])[], used: ReadonlySet<number>, limit: number): [number, number][] | null {
  const taken = new Set(used);
  const kept = held.map((units) => units.filter((unit) => !taken.has(unit)));
  for (const units of kept) for (const unit of units) taken.add(unit);
  const chosen: [number, number][] = [];
  for (let h = 0; h < held.length; h++) {
    const pair = [0, 1].map((k) => {
      const now = held[h][k];
      if (now !== undefined && kept[h].includes(now)) return now;
      const free = UNITS.find((unit) => unit < limit && !taken.has(unit));
      if (free !== undefined) taken.add(free);
      return free;
    });
    if (pair[0] === undefined || pair[1] === undefined) return null;
    chosen.push(pair as [number, number]);
  }
  return chosen;
}

/**
 * Gives `scene`'s holder of slot `slot` its two units, or fails naming `who`. The holders already there keep theirs.
 * From here on an edit moves them or is refused (GlRenderScene.moveUnits).
 */
export function holdUnits(
  gl: WebGL2RenderingContext, scene: GlRenderScene, hooks: readonly (HookDef | null | undefined)[], slot: number, name: string,
  uniforms: readonly [string, string], who: string,
): UnitHolder {
  let slots = holders.get(scene);
  if (slots === undefined) holders.set(scene, slots = []);
  const limit = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) as number;
  const others = slots.filter((h) => h !== undefined);
  const chosen = choose([...others.map((h) => h.units), []], boundUnits(scene, hooks, [], []), limit)
    ?? fail(`${who}: the scene's materials leave no two texture units free on WebGL 2`);
  const holder: UnitHolder = { name, uniforms, units: chosen[others.length] };
  slots[slot] = holder;
  // For the materials a scene edit adds from here on.
  const holding = slots.flatMap((h) => (h === undefined ? [] : h.name));
  scene.extensionTextures = {
    count: 2 * holding.length,
    check: (tables, added, first) => checkTextures(gl, scene, hooks, tables, tables.names, added, holding, 'scene edit', first),
  };
  scene.rebind ??= () => {
    for (let h = 0; h < slots.length; h++) slots[h]?.bind!();
  };
  scene.moveUnits = (where, added, addedHooks) => {
    const now = slots.filter((h) => h !== undefined);
    const next = choose(now.map((h) => h.units), boundUnits(scene, hooks, added, addedHooks), limit)
      ?? fail(`${where}: its materials leave no two texture units free on WebGL 2 for ${now.map((h) => `${h.name} (units ${h.units[0]} and ${h.units[1]})`).join(' and ')}`);
    now.forEach((h, i) => {
      if (next[i][0] === h.units[0] && next[i][1] === h.units[1]) return;
      h.units[0] = next[i][0];
      h.units[1] = next[i][1];
      h.moved?.();
    });
  };
  return holder;
}

/**
 * Fails, naming `who` and the material, where a program of one of `slots` would sample more textures than a fragment
 * stage takes with the two of each of `holding`. The decals' are not in blended or glass programs.
 */
function checkTextures(
  gl: WebGL2RenderingContext, scene: GlRenderScene, hooks: readonly (HookDef | null | undefined)[], words: Words, names: readonly string[],
  slots: Iterable<number>, holding: readonly string[], who: string, first?: number,
): void {
  const limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number, custom = scene.environment.ggx;
  let k = 0;
  for (const i of slots) {
    const word = words.featuresOf[i], word2 = words.features2Of[i], hook = hooks[words.hookOf?.[i] ?? 0] ?? null;
    const planned = optionsOf(word, 0, 0, custom, scene.forwardMode, optional.m?.render?.textWord(word2) ?? word2);
    // The irradiance grid adds its sampler beside the count (irradiance-grid.ts).
    const grid = (scene.forwardMode & GL_IRRADIANCE_GRID) !== 0 && receivesIrradianceGrid(word, words.alphaOf[i], hook) ? 1 : 0;
    const plain = words.alphaOf[i] !== ALPHA_BLEND && (word & FEATURE_GLASS) === 0;
    const taking = plain ? holding : holding.filter((name) => name !== DECALS);
    const n = fragmentSamplers(planned, hookSamplers(hook)) + grid + 2 * taking.length;
    const id = first === undefined ? i : first + k;
    k++;
    if (n > limit && taking.length > 0) {
      const adding = taking.join(' and ');
      const help = (word & FEATURE_TEXTURES) !== 0 || word2 || hookSamplers(hook) ? 'give up one of its maps' : `it has no map to give up, so draw it without ${adding}`;
      fail(`${who}: material ${id} (${names[i]}) would sample ${n} textures with ${adding}, more than the ${limit} one shader stage takes here; ${help}`);
    }
  }
}

/** Before anything is made for a holder called `name`: the scene's materials must take its two textures. */
export function checkRoom(
  gl: WebGL2RenderingContext, scene: GlRenderScene, hooks: readonly (HookDef | null | undefined)[], name: string, who: string,
): void {
  const holding = [...(holders.get(scene) ?? []).flatMap((h) => (h === undefined ? [] : h.name)), name];
  // A released material's slot is counted too: its programs are compiled with the holder's as the others are.
  checkTextures(gl, scene, hooks, scene.materials, scene.materials.names, scene.materials.names.keys(), holding, who);
}

/** The units a program's samplers point at, as one number: the programs are the engine's, so scenes point them as they draw. */
const pointedAt = new WeakMap<WebGLProgram, number>();

let pointing: (UnitHolder | undefined)[] = [], into: WebGL2RenderingContext, key = 0;

const point = ({ program: { program } }: GlVariant): void => {
  if (pointedAt.get(program) === key) return;
  pointedAt.set(program, key);
  into.useProgram(program);
  for (let h = 0; h < pointing.length; h++) {
    const holder = pointing[h];
    if (holder === undefined) continue;
    into.uniform1i(into.getUniformLocation(program, holder.uniforms[0]), holder.units[0]);
    into.uniform1i(into.getUniformLocation(program, holder.uniforms[1]), holder.units[1]);
  }
};

/** Points the samplers of the scene's programs at its holders' units. A frame calls it before it draws. */
export function pointUnits(gl: WebGL2RenderingContext, scene: GlRenderScene): void {
  pointing = holders.get(scene)!;
  into = gl;
  key = 0;
  for (let h = 0; h < pointing.length; h++) {
    const holder = pointing[h];
    if (holder !== undefined) key += (holder.units[0] * 64 + holder.units[1]) * (h === 0 ? 1 : 4096);
  }
  // The scene's table of now: an extension attached later linked programs of its own into another.
  // Not the table itself: a walk of its empty places is milliseconds with a hook's variants, from 61 440 on.
  scene.variants.made?.forEach(point);
}
