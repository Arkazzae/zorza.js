// Forward variant numbers and the engine's feature-word table (forward-pipelines.ts describes the set of pipelines
// they number): arithmetic over the materials.ts feature words, shared by the WebGPU pipelines and the WebGL 2
// programs, so neither renderer loads the other's shaders to number a draw. forwardVariantsFor lists the variants a
// scene's content can draw with, at load.
//
// The loader of the material, mesh and line hook modules (the end of this file) is here too: hooked variants are
// indexed here, both renderers load this module anyway, and it is not in the hook modules' own import graph.
//
// The planning of per-axis scale (SceneOptions.stretch) is here as well: every 3D start runs it, it decides which
// variants a scene draws, and a file of its own cost a chunk.

import { EngineError, fail } from '../core/assert.ts';
import { DEFAULT_MATERIALS } from './content-defaults.ts';
import type { MaterialDesc, SceneContent } from '../scene-contract/content-types.ts';
import type { FogSpace } from './fog.ts';
import type { HookDef } from './hook-core.ts';
import type { PairSet } from './material-pairs.ts';
import {
  ALPHA_BLEND, alphaClass, FEATURE_GLASS, FEATURE_IMPOSTOR, UNLIT, FEATURE_COLORS, FEATURE_LOW, FEATURE_MIRROR, FEATURE_MORPH, FEATURE_SECONDARY_UV, FEATURE_SPECULAR_SHIFT, FEATURE_STRETCH, FEATURE_TEXTURES,
  featureSpecular, geometryFeatures, materialFeatures, materialFeatures2, SPECULAR_STATES, TEX_ALL,
} from './materials.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC } from './meshes.ts';
import type { ResolvedContent } from './content-defaults.ts';
import type { SceneOptions } from './renderer.ts';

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
 * pipeline arrays it indexes are shared by every scene. A feature word is two words (materials.ts): `word` and
 * `word2`, 0 for most. A pair with nothing above bit 11 and no second word is its own index, below
 * FEATURE_INDEX_FIRST, and is not stored. The others live in an open-addressed hash of typed arrays, so a lookup
 * (featureIndexOf, on the spawn path) allocates nothing whatever the bits.
 */
export interface FeatureTable {
  /** Hash places: the first word (as an int32). */
  readonly keys: Int32Array;
  /** The second word in the same place of `keys`. */
  readonly keys2: Int32Array;
  /** The index of the pair in the same place, 0 where empty (a stored index is at least FEATURE_INDEX_FIRST). */
  readonly values: Uint16Array;
  /** Index → first word, for every index given out (and the identity below FEATURE_INDEX_FIRST). */
  readonly words: Int32Array;
  /** Index → second word. */
  readonly words2: Int32Array;
  /** The next index to give out: FEATURE_INDEX_FIRST + the words given one so far. */
  next: number;
  /** Hooked words without a second word: key (word as uint32) × 256 + hook id → custom index (FEATURE_INDICES + block). */
  readonly custom: Map<number, number>;
  /** Hooked words with one: the second word → such a map (the three numbers do not fit one). */
  readonly custom2: Map<number, Map<number, number>>;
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
    keys: new Int32Array(1 << HASH_BITS), keys2: new Int32Array(1 << HASH_BITS), values: new Uint16Array(1 << HASH_BITS),
    words, words2: new Int32Array(FEATURE_INDICES + CUSTOM_BLOCKS), next: FEATURE_INDEX_FIRST,
    custom: new Map(), custom2: new Map(), customHook: new Uint8Array(CUSTOM_BLOCKS), customNext: FEATURE_INDICES,
  };
}

/** The hash place of a pair: where it is, or the empty place where it would go. */
function placeOf(table: FeatureTable, word: number, word2: number): number {
  const { keys, keys2, values } = table;
  let h = Math.imul(word ^ Math.imul(word2, 0x85ebca6b), 0x9e3779b1) >>> (32 - HASH_BITS);
  while (values[h] !== 0 && (keys[h] !== word || keys2[h] !== word2)) h = (h + 1) & HASH_MASK;
  return h;
}

/** Whether a pair is its own index: nothing above bit 11 of the first word, and no second word. */
export function isOwnIndex(word: number, word2: number): boolean {
  return (word & ~FEATURE_LOW) === 0 && word2 === 0;
}

/**
 * The index of the pair, given the next free one when the table has not met it yet. Load time (scene builds): fails,
 * naming `where` (the material), once one engine's life has used every index.
 */
export function featureIndex(table: FeatureTable, word: number, where: string, word2 = 0): number {
  word |= 0;
  word2 |= 0;
  if (isOwnIndex(word, word2)) {
    if (word >= FEATURE_INDEX_FIRST) fail(`${where}: feature word ${word}: there is no specular state ${featureSpecular(word)}`);
    return word;
  }
  const h = placeOf(table, word, word2);
  if (table.values[h] !== 0) return table.values[h];
  if (table.next >= FEATURE_INDICES) {
    fail(`${where}: more than ${FEATURE_INDICES - FEATURE_INDEX_FIRST} combinations of material features (morph targets and others) on one engine's life; the engine's pipeline variants are all given out`);
  }
  const index = table.next++;
  table.keys[h] = word;
  table.keys2[h] = word2;
  table.values[h] = index;
  table.words[index] = word;
  table.words2[index] = word2;
  return index;
}

/** The map and key a hooked pair's custom index is stored under; the map of a new second word is made. */
export function customSlot(table: FeatureTable, hook: number, word: number, word2: number): { readonly map: Map<number, number>; readonly key: number } {
  let map = table.custom;
  if (word2 !== 0) {
    let own = table.custom2.get(word2 | 0);
    if (own === undefined) table.custom2.set(word2 | 0, own = new Map());
    map = own;
  }
  return { map, key: (word >>> 0) * 256 + hook };
}

/**
 * The custom index of a pair drawn with hook `hook` (1–255), given the next free block when the table has not met them
 * yet. Load time: fails, naming `where`, once one engine's life has used every block (ARCHITECTURE §20's cap).
 */
export function customIndex(table: FeatureTable, hook: number, word: number, where: string, word2 = 0): number {
  const { map, key } = customSlot(table, hook, word, word2);
  const known = map.get(key);
  if (known !== undefined) return known;
  if (table.customNext >= FEATURE_INDICES + CUSTOM_BLOCKS) {
    fail(`${where}: more than ${CUSTOM_BLOCKS} combinations of hook and material features on one engine's life; the custom pipelines of ARCHITECTURE §20 are all given out`);
  }
  const index = table.customNext++;
  map.set(key, index);
  table.customHook[index - FEATURE_INDICES] = hook;
  table.words[index] = word;
  table.words2[index] = word2;
  return index;
}

/** The index a pair has with hook `hook` (0: none) in a built scene, or −1 when the table has not met it. Allocation-free. */
export function wordIndexOf(table: FeatureTable, word: number, hook: number, word2 = 0): number {
  if (hook === 0) return featureIndexOf(table, word, word2);
  const map = word2 === 0 ? table.custom : table.custom2.get(word2 | 0);
  return map?.get((word >>> 0) * 256 + hook) ?? -1;
}

/**
 * wordIndexOf for a material on a row. A hook's program reads no second UV set, so a hooked pair on geometry with one
 * takes the index of the word without it, unless the material reads the set itself (`reads`, its secondaryOf).
 */
export function rowIndexOf(table: FeatureTable, word: number, hook: number, word2: number, reads: number | undefined): number {
  const index = wordIndexOf(table, word, hook, word2);
  return index >= 0 || reads ? index : wordIndexOf(table, word & ~FEATURE_SECONDARY_UV, hook, word2);
}

/** The hook id of a variant (0 for an engine variant). */
export function variantHook(table: FeatureTable, variant: number): number {
  const index = (variant / BASE_VARIANTS) | 0;
  return index >= FEATURE_INDICES ? table.customHook[index - FEATURE_INDICES] : 0;
}

/** The index of a pair the table already holds (spawns of a built scene); 0 for one it never met. Allocation-free. */
export function featureIndexOf(table: FeatureTable, word: number, word2 = 0): number {
  return isOwnIndex(word, word2) ? word : table.values[placeOf(table, word | 0, word2 | 0)];
}

/** Whether `index` is the pair's: a lookup of a pair the table never met answers another's. Allocation-free. */
export function holdsWords(table: FeatureTable, index: number, word: number, word2: number): boolean {
  return table.words[index] === (word | 0) && table.words2[index] === (word2 | 0);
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

/** The second feature word of a variant whose index the table has given out; 0 for one that is its own index. */
export function variantWord2(table: FeatureTable, variant: number): number {
  return table.words2[(variant / BASE_VARIANTS) | 0];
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
 * `fp`. `pairs` (SceneOptions.materialPairs, material-pairs.ts) gives each material the kinds it is asked for in
 * place of every kind, and takes back those it got a variant for.
 */
export function forwardVariantsFor(
  content: SceneContent, fp: { readonly features: FeatureTable } | null = null, fog: FogSpace | null = null, twins?: ArrayLike<number>, glassFallback = false,
  hookOf?: ArrayLike<number>, stretchMaterials?: Uint8Array, pairs?: PairSet,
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
    const features = materialFeatures(m, fog, glassFallback), word2 = materialFeatures2(m), hook = hookOf?.[i] ?? 0;
    for (const k of pairs ? pairs.used.get(i) ?? [] : kinds) {
      if (stretchMaterials && (k & FEATURE_STRETCH) && !(stretchMaterials[i] & (k & FEATURE_MIRROR ? 2 : 1))) continue;
      // An impostor draws on impostor quads only (impostor-checks.ts), and its text replaces the vertex entry of a plain one.
      if ((features & FEATURE_IMPOSTOR) !== 0 && (k & (FEATURE_MORPH | FEATURE_SECONDARY_UV | LAYOUT_SKINNED)) !== 0) continue;
      const word = features | (k & ~1);
      if (hook !== 0) {
        // A hooked material on geometry a hook cannot take yet is refused where it is placed (hooks.ts); its words get
        // custom indices here, which needs the forward pipelines.
        if (fp === null) fail('forwardVariantsFor: content with hooked materials needs the forward pipelines');
        if ((word & FEATURE_MORPH) !== 0 || (m.shader !== undefined && (word & FEATURE_STRETCH) !== 0) || ((word & FEATURE_SECONDARY_UV) !== 0 && m.secondaryUv?.length)) continue;
        out.add(variantOf(customIndex(fp.features, hook, word & ~FEATURE_SECONDARY_UV, `material ${i} (${m.name})`, word2), k & 1, alphaClass(m, glassFallback), m.doubleSided ? 1 : 0));
        pairs?.add(i, k);
        continue;
      }
      const index = isOwnIndex(word, word2) ? word
        : fp !== null ? featureIndex(fp.features, word, `material ${i} (${m.name})`, word2)
          : fail('forwardVariantsFor: content with morph targets, fog, additive materials, glass or stretch twins needs the forward pipelines');
      out.add(variantOf(index, k & 1, alphaClass(m, glassFallback), m.doubleSided ? 1 : 0));
      pairs?.add(i, k);
    }
  }
  return out;
}

// Material, mesh and line hooks share a registry and load together. Screen hooks have a separate
// registry and compilation path. Both renderers load them independently, including for validation.

/** The modules hookTools() gives, once loaded. */
export interface HookTools {
  readonly hooks: typeof import('./hooks.ts');
  readonly lines: typeof import('./line-hooks.ts');
  readonly shaders: typeof import('./material-shaders.ts');
  readonly streams: typeof import('./hook-streams.ts');
}

let tools: HookTools | null = null;

/** Loads the hook modules (once; later calls return the same). */
export async function loadHookTools(): Promise<HookTools> {
  if (tools === null) {
    const [hooks, lines, shaders, streams] = await Promise.all([
      import('./hooks.ts'), import('./line-hooks.ts'), import('./material-shaders.ts'), import('./hook-streams.ts'),
    ]);
    tools ??= { hooks, lines, shaders, streams };
  }
  return tools;
}

/** The loaded hook modules; only code that runs for content whose scene awaited loadHookTools may call it. */
export function hookTools(): HookTools {
  if (tools === null) throw new EngineError('forward-variants.ts: the hook modules are used before loadHookTools');
  return tools;
}

interface HookOptions {
  readonly hooks?: unknown;
  readonly screen?: unknown;
  readonly screenParams?: unknown;
  readonly lineHooks?: unknown;
  readonly shaders?: unknown;
}

/** Parameters without a screen still need the screen module's diagnostic. */
export function usesScreenHook(options: HookOptions): boolean {
  return options.screen !== undefined || options.screenParams !== undefined;
}

/** Include malformed registrations and material references to undeclared hooks for validation. */
export function usesGeometryHooks(
  options: HookOptions,
  materials: readonly (MaterialDesc | null | undefined)[] | undefined,
): boolean {
  if (options.hooks !== undefined || options.lineHooks !== undefined
    || options.shaders !== undefined) return true;
  if (materials === undefined) return false;
  for (const m of materials) {
    if (m !== null && typeof m === 'object' && ((m as { hook?: unknown }).hook !== undefined || (m as { shader?: unknown }).shader !== undefined)) return true;
  }
  return false;
}

// Keep the scale planner out of the ordinary uniform-scale startup on both backends.

export type StretchOptions = Pick<SceneOptions, 'stretch' | 'editable' | 'mergeStatics'>;
export interface StretchPlan {
  listed: Uint8Array;
  twins: Uint8Array;
  stretchMaterials?: Uint8Array;
  /** WebGPU: SceneOptions.stretch's list, which `listed` is again once the scene's statics spawned (renderer.ts). */
  own?: Uint8Array;
}

/** All exceptional values, including invalid input, reach the full scale validator before upload. */
export async function planStretch(
  content: ResolvedContent, opts: StretchOptions, readsTargets: ((material: number) => boolean) | null,
  vertexStage?: (material: number) => boolean,
): Promise<StretchPlan> {
  if (opts.stretch || content.meshes.some(m => m.stretch === true) || content.statics.some(s => typeof s.scale !== 'number' || !(s.scale > 0 && s.scale < Infinity))) {
    return (await import('./stretch-plan.ts')).buildStretchPlan(content, opts, readsTargets, vertexStage);
  }
  const n = content.meshes.length;
  return { listed: new Uint8Array(n), twins: new Uint8Array(n) };
}
