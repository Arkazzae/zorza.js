// A view target's texels without the frame's jitter (docs/development/temporal-0.7.2.md, the portal lookup). A view
// that resolves temporally (ViewDesc.temporalScale) draws each frame through a jittered projection, so a surface that
// shows a view target, already resolved by the view that drew it, would sample it a fraction of a pixel off each frame
// and the resolve would blur it a second time. In a scene whose view list has a temporal view, every opaque material
// whose base colour is a view target draws with the engine's own hook (HookDef.unjitter): the same text with its base
// colour sampled at uv + dpdx(uv) · jitter.x + dpdy(uv) · jitter.y, the jitter the resolve wrote into the frame
// uniform for that frame (material-layout.ts jitter; taa-frame.ts, gl/taa.ts) and 0 on every other frame, where the
// coordinate, its derivatives and so the texel are the stock text's.
//
// The re-key goes through the hook tables the scene already keeps: the hook is registered once per engine (not by
// name, so no material can name it), each of the material's feature words gets a custom index for it as a hooked
// material's would (forward-variants.ts customIndex), and its slot in the material set's hookOf names it, so a spawn,
// setMaterial, setMirrored or a scene edit that records the material again picks the custom variant as it picks a
// hooked material's. The scene's material descriptions keep no hook: an edit that adds materials builds their tables
// from the descriptions and never sees this one as a user's hook (edit-webgpu.ts, gl/edit-gl.ts). Geometry with
// morph targets or a secondary UV set keeps the plain variant under the custom key (a hooked pipeline takes neither
// yet: forward-variants.ts forwardVariantsFor), so it draws as before: jittered. The backends compile the variants and
// move what they already recorded (view-unjitter-webgpu.ts, gl/view-unjitter-gl.ts).
//
// Out of scope and drawn as before: masked, blended, additive, glass and impostor materials, and a target in the
// emissive slot only. Refused, naming the material: a material that also names a hook (one hook a material), animates
// its base colour's placement (its base colour text is not the stock line this edits) or reads a secondary UV set
// (it draws only on geometry with one, which keeps the plain variant).

import { fail } from '../core/assert.ts';
import { FEATURE_MORPH, FEATURE_SECONDARY_UV } from '../scene-contract/geometry-features.ts';
import { FEATURE_INDICES, customSlot, featureIndexOf, holdsWords, variantOf, wordIndexOf, type FeatureTable } from './forward-variants.ts';
import { MAX_HOOKS, type HookDef, type HookRegistry } from './hook-core.ts';
import { I_MATERIAL, INSTANCE_FLOATS } from './instance-layout.ts';
import {
  ALPHA_OPAQUE, FEATURE_ADDITIVE, FEATURE_BASE_UV, FEATURE_DISPLAY_COLOR, FEATURE_GLASS, FEATURE_IMPOSTOR, type MaterialSet,
} from './materials.ts';
import type { MeshArena } from './meshes.ts';
import type { DynamicSet } from './dynamic-draws.ts';

/** The engine's unjitter hook, registered by the first scene that needs it, after the user's hooks so far. */
export function unjitterHook(reg: HookRegistry): HookDef {
  for (const d of reg.list) if (d !== null && d.unjitter === true) return d;
  if (reg.list.length > MAX_HOOKS) fail(`views: an engine registers at most ${MAX_HOOKS} hooks in its life, and a temporal view of a view target takes one`);
  const def: HookDef = {
    id: reg.list.length, name: 'view-unjitter', wgsl: '', vertex: false, surface: false, adjustUv: false, light: false, maxDisplacement: 0,
    // It casts as the material did (the plain depth pipelines) and receives the irradiance grid as the stock text does.
    castShadows: true, receiveIrradianceGrid: true, params: [], attributes: [], attributeStride: 0, instance: [], instanceBlocks: 0, textures: [],
    module: { decls: [] }, unjitter: true,
  };
  reg.list.push(def);
  return def;
}

/** The content index of the base colour texture of material `m`: the first field of its group's key (materialGroupKeys). */
export function baseTextureOf(keyOf: readonly (string | undefined)[], materials: Pick<MaterialSet, 'bindGroupOf'>, m: number): number {
  const key = keyOf[materials.bindGroupOf[m]];
  return key === undefined ? -1 : Number(key.slice(0, key.indexOf('|')));
}

/**
 * The materials to re-key: opaque, not glass, additive, an impostor or in display colour, with a view target (content
 * index in `targets`) as their base colour, and without the unjitter hook yet. Fails, naming the first, for one that
 * also names a hook, animates its base colour's placement or reads a secondary UV set. Changes nothing.
 */
export function unjitterMaterials(
  materials: Pick<MaterialSet, 'bindGroupOf' | 'keys' | 'alphaOf' | 'featuresOf' | 'hookOf' | 'secondaryOf' | 'names'>,
  targetMaterials: ArrayLike<number> | null, targets: ReadonlySet<number>, hook: number,
): number[] {
  const out: number[] = [];
  if (targetMaterials === null || targets.size === 0 || materials.keys === undefined) return out;
  const keyOf: string[] = [];
  for (const [key, group] of materials.keys) keyOf[group] = key;
  for (let m = 0; m < targetMaterials.length; m++) {
    if (targetMaterials[m] !== 0 && targets.has(baseTextureOf(keyOf, materials, m)) && rekeys(materials, m, hook)) out.push(m);
  }
  return out;
}

/** Whether material `m`, whose base colour is a view target, takes the engine's hook; fails as unjitterMaterials does. */
function rekeys(materials: Pick<MaterialSet, 'alphaOf' | 'featuresOf' | 'hookOf' | 'secondaryOf' | 'names'>, m: number, hook: number): boolean {
  const word = materials.featuresOf[m], own = materials.hookOf?.[m] ?? 0;
  if (materials.alphaOf[m] !== ALPHA_OPAQUE || (word & (FEATURE_GLASS | FEATURE_ADDITIVE | FEATURE_IMPOSTOR | FEATURE_DISPLAY_COLOR)) !== 0 || own === hook) return false;
  // Each text whole in its fail(), so a production build keeps the code and the values alone (tools/error-codes.ts).
  if (own !== 0) {
    fail(`views: material ${m} (${materials.names[m]}) has a view target as its base colour and a hook (MaterialDesc.hook), which a temporal view cannot sample without its jitter yet`);
  }
  if ((word & FEATURE_BASE_UV) !== 0) {
    fail(`views: material ${m} (${materials.names[m]}) has a view target as its base colour with an animated placement (MaterialDesc.animatedUv), which a temporal view cannot sample without its jitter yet`);
  }
  if ((materials.secondaryOf?.[m] ?? 0) !== 0) {
    fail(`views: material ${m} (${materials.names[m]}) has a view target as its base colour and reads a secondary UV set (MaterialDesc.secondaryUv), which a temporal view cannot sample without its jitter yet`);
  }
  return true;
}

/**
 * The same re-key for the materials a scene edit adds (at `slots`, with descriptions `descs`) to a scene a temporal view
 * has re-keyed: names the engine's hook in the edit's own tables, before its variants are compiled.
 */
export function unjitterAdded(
  tables: Pick<MaterialSet, 'alphaOf' | 'featuresOf' | 'hookOf' | 'secondaryOf' | 'names'>, slots: readonly number[],
  descs: readonly { readonly colorTexture?: number }[], targets: readonly { readonly index: number }[], hook: number,
): void {
  descs.forEach((d, k) => {
    if (targets.some((t) => t.index === d.colorTexture) && rekeys(tables, slots[k], hook)) (tables.hookOf as Uint8Array)[slots[k]] = hook;
  });
}

/**
 * forward-variants.ts customIndex for the engine's hook: the custom index of `word` drawn with `hook`, given the next
 * free block when the table has not met the pair yet. Written here, not imported, so that the start, where customIndex
 * lives for forwardVariantsFor, exports no name for this lazy module (a byte of every start). Load time: fails, naming
 * the material, once one engine's life has used every block.
 */
export function unjitterIndex(table: FeatureTable, hook: number, word: number, m: number, name: string, word2 = 0): number {
  const { map, key } = customSlot(table, hook, word, word2), known = map.get(key);
  if (known !== undefined) return known;
  if (table.customNext >= FEATURE_INDICES + table.customHook.length) {
    fail(`views: material ${m} (${name}) needs a pipeline of its own for a temporal view, and the ${table.customHook.length} custom pipelines of one engine's life are all given out`);
  }
  const index = table.customNext++;
  map.set(key, index);
  table.customHook[index - FEATURE_INDICES] = hook;
  table.words[index] = word;
  table.words2[index] = word2;
  return index;
}

/**
 * Gives every feature word the materials `rekeyed` draw with on the arena's geometry rows a custom index for `hook`,
 * except on rows with morph targets or a secondary UV set, whose key names the plain index (drawn as before). Returns the variants to compile
 * and, for the draws already recorded, each plain variant's custom one. Load time: fails, as customIndex does, once
 * the engine's custom blocks are all given out (unjitterIndex).
 */
export function unjitterVariants(
  features: FeatureTable, materials: Pick<MaterialSet, 'featuresOf' | 'features2Of' | 'alphaOf' | 'doubleSidedOf' | 'names'>, arena: Pick<MeshArena, 'geometry'>,
  rekeyed: readonly number[], hook: number,
): { variants: number[]; byPlain: Map<number, number> } {
  const variants = new Set<number>(), byPlain = new Map<number, number>(), g = arena.geometry;
  for (const m of rekeyed) {
    const alpha = materials.alphaOf[m], sided = materials.doubleSidedOf[m];
    for (let row = 0; row < g.count; row++) {
      const word = materials.featuresOf[m] | g.features[row], word2 = materials.features2Of[m];
      // The plain index the build gave the word (featureIndexOf answers some index for a word it never met).
      const plain = featureIndexOf(features, word, word2);
      if (!holdsWords(features, plain, word, word2)) continue;
      if ((word & (FEATURE_MORPH | FEATURE_SECONDARY_UV)) !== 0) {
        const { map, key } = customSlot(features, hook, word, word2);
        if (!map.has(key)) map.set(key, plain);
        continue;
      }
      const index = unjitterIndex(features, hook, word, m, materials.names[m], word2);
      const v = variantOf(index, g.layout[row], alpha, sided);
      variants.add(v);
      byPlain.set(variantOf(plain, g.layout[row], alpha, sided), v);
    }
  }
  return { variants: [...variants], byPlain };
}

/**
 * Marks `rekeyed` with `hook` in the material set and moves the dynamic set's items of them to their custom variants
 * (an item's sort key does not hold the variant's index: it stays where it is). Synchronous, after the variants exist.
 */
export function unjitterItems(set: DynamicSet, materials: MaterialSet, arena: Pick<MeshArena, 'geometry'>, rekeyed: readonly number[], hook: number): void {
  const marked = new Uint8Array(materials.alphaOf.length);
  for (const m of rekeyed) { marked[m] = 1; (materials.hookOf as Uint8Array)[m] = hook; }
  const u32 = set.recordsU32, g = arena.geometry, features = set.features!;
  for (let slot = 0; slot < set.itemCount.length; slot++) {
    for (let s = 0, n = set.itemCount[slot], it = set.firstItem[slot]; s < n; s++, it = set.itemNext[it]) {
      const m = u32[it * INSTANCE_FLOATS + I_MATERIAL];
      if (marked[m] !== 1) continue;
      const row = set.itemGeometry[it], index = wordIndexOf(features, materials.featuresOf[m] | g.features[row], hook, materials.features2Of[m]);
      if (index >= 0) set.itemVariant[it] = variantOf(index, g.layout[row], materials.alphaOf[m], materials.doubleSidedOf[m]);
    }
  }
}
