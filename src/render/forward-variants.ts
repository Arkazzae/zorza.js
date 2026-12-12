// Forward variant numbers and the engine's feature-word table (forward-pipelines.ts describes the set of pipelines
// they number): arithmetic over the materials.ts feature words, shared by the WebGPU pipelines and the WebGL 2
// programs, so neither renderer loads the other's shaders to number a draw. forwardVariantsFor lists the variants a
// scene's content can draw with, at load.

import { fail } from '../core/assert.ts';
import { DEFAULT_MATERIALS } from './content-defaults.ts';
import type { SceneContent } from '../scene-contract/content-types.ts';
import type { FogSpace } from './fog.ts';
import type { HookDef } from './hook-core.ts';
import {
  ALPHA_BLEND, alphaClass, FEATURE_GLASS, FEATURE_IMPOSTOR, UNLIT, FEATURE_COLORS, FEATURE_LOW, FEATURE_MIRROR, FEATURE_MORPH, FEATURE_SECONDARY_UV, FEATURE_SPECULAR_SHIFT, FEATURE_STRETCH, FEATURE_TEXTURES,
  featureSpecular, geometryFeatures, materialFeatures, SPECULAR_STATES, TEX_ALL,
} from './materials.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC } from './meshes.ts';

/** Both renderers add the same diffuse receiver to lit solids after surface evaluation. */
export function receivesIrradianceGrid(word: number, alpha: number, hook: HookDef | null): boolean {
  return alpha !== ALPHA_BLEND && (word & (FEATURE_GLASS | FEATURE_IMPOSTOR | UNLIT)) === 0
    && (hook === null || hook.receiveIrradianceGrid === true);
}

/** layout × alpha × cull. */
export const BASE_VARIANTS = 12;
/**
 * Words with nothing above bit 11 that can occur (texture set × vertex colours × specular states 0–4) are their own
 * index: 0–2 559. Any other word gets an index from here.
 */
export const FEATURE_INDEX_FIRST = SPECULAR_STATES << FEATURE_SPECULAR_SHIFT;
/** Variant numbers of the words that are their own index: 12 × 256 × 2 × 5, the numbers that existed before the word. */
export const PIPELINE_VARIANTS = FEATURE_INDEX_FIRST * BASE_VARIANTS;
/**
 * The custom pipelines of ARCHITECTURE §20 (owner decision 10): variant numbers 61 440–65 535, forward and depth, 341
 * blocks for the engine's life. Until 2026-12-08 the range was 65 280–65 535, 21 blocks, which a two-level game with
 * three hooks ran out of (test/render/custom-blocks.test.ts).
 */
export const CUSTOM_VARIANT_FIRST = 61440;
export const CUSTOM_VARIANTS = 4096;
/** Indices the engine's words can have, 0–5 119: their variants end where the custom pipelines start. */
export const FEATURE_INDICES = CUSTOM_VARIANT_FIRST / BASE_VARIANTS;
/** Length of the arrays the draw lists index (forward and depth pipelines): every 16-bit variant number. */
export const VARIANT_SLOTS = CUSTOM_VARIANT_FIRST + CUSTOM_VARIANTS;
/**
 * Custom feature indices: a hooked material's word (hooks.ts) gets one from FEATURE_INDICES on, a block of 12
 * variants (one per base variant) in the custom range, so `variant % 12` stays the base variant and variantWord the
 * word. 341 blocks: 4 092 of the 4 096 custom numbers.
 */
export const CUSTOM_BLOCKS = (CUSTOM_VARIANTS / BASE_VARIANTS) | 0;

/**
 * The engine's word → index table (ForwardPipelines.features), filled by scene builds and never reordered, since the
 * pipeline arrays it indexes are shared by every scene. Words below FEATURE_INDEX_FIRST are their own index and are
 * not stored. The others live in an open-addressed hash of typed arrays, so a lookup (featureIndexOf, on the spawn
 * path) allocates nothing whatever the word's bits.
 */
export interface FeatureTable {
  /** Hash places: the word (as an int32), 0 where empty (a stored word always has a bit above 11). */
  readonly keys: Int32Array;
  /** The index of the word in the same place of `keys`. */
  readonly values: Uint16Array;
  /** Index → word, for every index given out (and the identity below FEATURE_INDEX_FIRST). */
  readonly words: Int32Array;
  /** The next index to give out: FEATURE_INDEX_FIRST + the words given one so far. */
  next: number;
  /** Hooked words: key (word as uint32) × 256 + hook id → custom index (FEATURE_INDICES + block). */
  readonly custom: Map<number, number>;
  /** Per custom block: its hook id. */
  readonly customHook: Uint8Array;
  /** The next custom index to give out, from FEATURE_INDICES. */
  customNext: number;
}

const HASH_BITS = 13;
const HASH_MASK = (1 << HASH_BITS) - 1;

export function createFeatureTable(): FeatureTable {
  const words = new Int32Array(FEATURE_INDICES + CUSTOM_BLOCKS);
  for (let i = 0; i < FEATURE_INDEX_FIRST; i++) words[i] = i;
  // 8 192 places for at most 2 560 words: a load of 31 % at the very most.
  return {
    keys: new Int32Array(1 << HASH_BITS), values: new Uint16Array(1 << HASH_BITS), words, next: FEATURE_INDEX_FIRST,
    custom: new Map(), customHook: new Uint8Array(CUSTOM_BLOCKS), customNext: FEATURE_INDICES,
  };
}

/** The hash place of `word`: where it is, or the empty place where it would go. */
function placeOf(keys: Int32Array, word: number): number {
  let h = Math.imul(word, 0x9e3779b1) >>> (32 - HASH_BITS);
  while (keys[h] !== 0 && keys[h] !== word) h = (h + 1) & HASH_MASK;
  return h;
}

/**
 * The index of `word`, given the next free one when the table has not met it yet. Load time (scene builds): fails,
 * naming `where` (the material), once one engine's life has used every index.
 */
export function featureIndex(table: FeatureTable, word: number, where: string): number {
  word |= 0;
  if ((word & ~FEATURE_LOW) === 0) {
    if (word >= FEATURE_INDEX_FIRST) fail(`${where}: feature word ${word}: there is no specular state ${featureSpecular(word)}`);
    return word;
  }
  const h = placeOf(table.keys, word);
  if (table.keys[h] === word) return table.values[h];
  if (table.next >= FEATURE_INDICES) {
    fail(`${where}: more than ${FEATURE_INDICES - FEATURE_INDEX_FIRST} combinations of material features (morph targets and others) on one engine's life; the engine's pipeline variants are all given out`);
  }
  const index = table.next++;
  table.keys[h] = word;
  table.values[h] = index;
  table.words[index] = word;
  return index;
}

/**
 * The custom index of `word` drawn with hook `hook` (1–255), given the next free block when the table has not met the
 * pair yet. Load time: fails, naming `where`, once one engine's life has used every block (ARCHITECTURE §20's cap).
 */
export function customIndex(table: FeatureTable, hook: number, word: number, where: string): number {
  const key = (word >>> 0) * 256 + hook;
  const known = table.custom.get(key);
  if (known !== undefined) return known;
  if (table.customNext >= FEATURE_INDICES + CUSTOM_BLOCKS) {
    fail(`${where}: more than ${CUSTOM_BLOCKS} combinations of hook and material features on one engine's life; the custom pipelines of ARCHITECTURE §20 are all given out`);
  }
  const index = table.customNext++;
  table.custom.set(key, index);
  table.customHook[index - FEATURE_INDICES] = hook;
  table.words[index] = word;
  return index;
}

/** The index a word has with hook `hook` (0: none) in a built scene, or −1 when the table has not met the pair. Allocation-free. */
export function wordIndexOf(table: FeatureTable, word: number, hook: number): number {
  if (hook === 0) return featureIndexOf(table, word);
  return table.custom.get((word >>> 0) * 256 + hook) ?? -1;
}

/** The hook id of a variant (0 for an engine variant). */
export function variantHook(table: FeatureTable, variant: number): number {
  const index = (variant / BASE_VARIANTS) | 0;
  return index >= FEATURE_INDICES ? table.customHook[index - FEATURE_INDICES] : 0;
}

/** The index of a word the table already holds (spawns of a built scene). Allocation-free. */
export function featureIndexOf(table: FeatureTable, word: number): number {
  return (word & ~FEATURE_LOW) === 0 ? word : table.values[placeOf(table.keys, word | 0)];
}

/** The variant of feature index `index` for layout (0 static, 1 skinned) × alpha (ALPHA_*) × cull (0 back, 1 none). */
export function variantOf(index: number, layout: number, alpha: number, doubleSided: number): number {
  return index * BASE_VARIANTS + layout * 6 + alpha * 2 + doubleSided;
}

/**
 * The variant of a word with nothing above bit 11, which is its own index: layout × alpha × cull × texture set
 * (TEX_*, UVX_* and UNLIT bits, materialTextures) × vertex colours × specular state (materialSpecular), the number
 * such a variant always had.
 */
export function pipelineVariant(layout: number, alpha: number, doubleSided: number, textures = TEX_ALL, colors = 0, specular = 0): number {
  return variantOf(featureWord(textures, colors, specular), layout, alpha, doubleSided);
}

/** The feature word of a texture set, vertex colours (0 or 1) and specular state. */
export function featureWord(textures: number, colors = 0, specular = 0): number {
  return textures | (colors ? FEATURE_COLORS : 0) | (specular << FEATURE_SPECULAR_SHIFT);
}

/** The layout × alpha × cull part of a variant (what the depth-only shadow pipelines depend on). */
export function baseVariant(variant: number): number {
  return variant % BASE_VARIANTS;
}

/** The feature word of a variant whose index the table has given out (or that is its own index). */
export function variantWord(table: FeatureTable, variant: number): number {
  return table.words[(variant / BASE_VARIANTS) | 0];
}

/** The material's texture set in a variant of a word below FEATURE_INDEX_FIRST (its own index). */
export function variantTextures(variant: number): number {
  return ((variant / BASE_VARIANTS) | 0) & FEATURE_TEXTURES;
}

/** 1 when a variant of a word below FEATURE_INDEX_FIRST reads vertex colours from uv.zw. */
export function variantColors(variant: number): number {
  return ((variant / BASE_VARIANTS) | 0) & FEATURE_COLORS ? 1 : 0;
}

/** The specular state (materials.ts SPECULAR_*) of a variant of a word below FEATURE_INDEX_FIRST. */
export function variantSpecular(variant: number): number {
  return featureSpecular((variant / BASE_VARIANTS) | 0);
}

/**
 * Forward variants a scene's content can draw with: each material's alpha mode and sidedness, on each vertex layout
 * of its meshes, with the feature word of the material on each kind of geometry of that layout (vertex colours,
 * morph targets, and the stretch and mirror twins of the meshes `twins` marks) the meshes have (spawn may put any
 * material on any mesh; merged statics keep their sources' colours), and in a scene with fog (`fog`) with the fog bit
 * unless the material opts out, on the twins as on the rest. A word with a bit above 11 gets its index from the
 * engine's table here, at load, so the static world and every spawn find it there; content with such a word needs
 * `fp`.
 */
export function forwardVariantsFor(
  content: SceneContent, fp: { readonly features: FeatureTable } | null = null, fog: FogSpace | null = null, twins?: ArrayLike<number>, glassFallback = false,
  hookOf?: ArrayLike<number>, stretchMaterials?: Uint8Array,
): Set<number> {
  // The geometry's half of the word with the layout in bit 0, which no geometry feature uses (bit 0 is TEX_BASE).
  const kinds = new Set<number>();
  for (const m of content.meshes) kinds.add(geometryFeatures(m) | (m.layout === 'skinned' ? LAYOUT_SKINNED : LAYOUT_STATIC));
  if (twins !== undefined) {
    for (const [i, m] of content.meshes.entries()) {
      if (!twins[i]) continue;
      const k = geometryFeatures(m) | FEATURE_STRETCH | (m.layout === 'skinned' ? LAYOUT_SKINNED : LAYOUT_STATIC);
      kinds.add(k);
      kinds.add(k | FEATURE_MIRROR);
    }
  }
  const out = new Set<number>();
  for (const [i, m] of (content.materials ?? DEFAULT_MATERIALS).entries()) {
    const features = materialFeatures(m, fog, glassFallback), hook = hookOf?.[i] ?? 0;
    for (const k of kinds) {
      if (stretchMaterials && (k & FEATURE_STRETCH) && !(stretchMaterials[i] & (k & FEATURE_MIRROR ? 2 : 1))) continue;
      const word = features | (k & ~1);
      if (hook !== 0) {
        // A hooked material on geometry a hook cannot take yet is refused where it is placed (hooks.ts); its words get
        // custom indices here, which needs the forward pipelines.
        if (fp === null) fail('forwardVariantsFor: content with hooked materials needs the forward pipelines');
        if ((word & (FEATURE_MORPH | FEATURE_SECONDARY_UV)) !== 0 || (m.shader !== undefined && (word & FEATURE_STRETCH) !== 0)) continue;
        out.add(variantOf(customIndex(fp.features, hook, word, `material ${i} (${m.name})`), k & 1, alphaClass(m, glassFallback), m.doubleSided ? 1 : 0));
        continue;
      }
      const index = (word & ~FEATURE_LOW) === 0 ? word
        : fp !== null ? featureIndex(fp.features, word, `material ${i} (${m.name})`)
          : fail('forwardVariantsFor: content with morph targets, fog, additive materials, glass or stretch twins needs the forward pipelines');
      out.add(variantOf(index, k & 1, alphaClass(m, glassFallback), m.doubleSided ? 1 : 0));
    }
  }
  return out;
}
