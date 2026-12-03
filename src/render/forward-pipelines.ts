// The closed set of forward pipelines: {static, skinned} × {opaque, mask,
// blend} × {back-face culled, double-sided} × the material's feature word.
// Cull mode is pipeline state in WebGPU, so double-sided doubles the base list
// (12 variants). The feature word (materials.ts FEATURE_*, ARCHITECTURE §20,
// Material features) is the OR of the material's half, its texture set and
// specular state, and the geometry's, its vertex colours and morph targets.
// Each word the engine meets gets an index from a table kept for the engine's
// life, because the pipeline arrays it indexes are shared by every scene; a word
// with nothing above bit 11 (today's fields: texture set, vertex colours,
// specular state) is its own index, so its variant keeps the number it had
// before the word existed. The variant is index × 12 + base variant: 0–65 279,
// below the 256 custom pipelines of §20 (65 280–65 535), so the item variant
// stays 16 bits.
//
// The texture set (which of the base colour, normal, ORM and emissive slots
// hold a texture) specialises the fragment stage through pipeline-overridable
// constants, so a slot without a texture is never sampled. The word also picks
// the variant's module (moduleFeatures: placement, unlit and vertex colours,
// morph targets, specular, per-axis instance scale, fog, additive blending, an
// animated base-colour placement;
// shaders/forward.wgsl.ts forwardModuleWgsl), its
// group-1 layout (materials.ts groupFeatures: the specular textures) and its
// group 2 (the morph draw group for a mesh with morph targets). The default
// module and layout serve every word without such features; the others are
// created by the first scene that needs them, while it loads.
//
// The engine compiles the 12 base variants of the common glTF texture set
// (base colour, normal, ORM) when it starts, overlapping device setup and
// downloads; a scene compiles the variants its materials need when it is
// created (ensureForwardVariants), before its first frame. All creation is
// asynchronous.

import forwardWgsl, {
  forwardModuleName, forwardModuleWgsl, MODULE_ADDITIVE, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_MORPH, MODULE_PLACED,
  MODULE_DISPERSION, MODULE_GLASS, MODULE_GLASS_FALLBACK, MODULE_SECONDARY_UV, MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import { fail } from '../core/assert.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { DRAW_GROUP, FRAME_GROUP, GLASS_TEXTURES, MATERIAL_GROUP, MORPH_DRAW_GROUP, SPECULAR_TEXTURES, TARGETS_GROUP, layoutEntries } from './bindings.ts';
import { SECONDARY_UV_LAYOUT, vertexBufferLayout } from './vertex-layout.ts';
import {
  ALPHA_BLEND, ALPHA_MASK, FEATURE_ADDITIVE, FEATURE_BASE_UV, FEATURE_COLORS, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_LOW, FEATURE_MIRROR, FEATURE_MORPH,
  FEATURE_DISPERSION, FEATURE_GLASS, FEATURE_GLASS_FALLBACK, FEATURE_TRANSMISSION_MAP, FEATURE_THICKNESS_MAP, FEATURE_SPECULAR_SHIFT,
  FEATURE_SECONDARY_UV, FEATURE_STRETCH, FEATURE_TEXTURES, GROUP_GLASS, GROUP_SPECULAR,
  SPECULAR_BOTH_MAPS, SPECULAR_COLOR_MAP, SPECULAR_STATES, SPECULAR_WEIGHT_MAP, TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UNLIT,
  UVX_ALL, UVX_EMISSIVE, UVX_NORMAL, UVX_ORM, featureSpecular, groupFeatures,
} from './materials.ts';
import { LAYOUT_SKINNED } from './meshes.ts';

export const DEPTH_FORMAT: GPUTextureFormat = 'depth32float';
// Compact HDR has only five mantissa bits in blue. Keep subpixel precision when blending sRGB before the canvas.
export const DISPLAY_COLOR_FORMAT: GPUTextureFormat = 'rgba16float';

/** Texture set compiled with the engine (the common glTF PBR set). */
export const TEX_DEFAULT = TEX_BASE | TEX_NORMAL | TEX_ORM;
/** layout × alpha × cull. */
export const BASE_VARIANTS = 12;
/**
 * Words with nothing above bit 11 that can occur (texture set × vertex colours × specular states 0–4) are their own
 * index: 0–2 559. Any other word gets an index from here.
 */
export const FEATURE_INDEX_FIRST = SPECULAR_STATES << FEATURE_SPECULAR_SHIFT;
/** Variant numbers of the words that are their own index: 12 × 256 × 2 × 5, the numbers that existed before the word. */
export const PIPELINE_VARIANTS = FEATURE_INDEX_FIRST * BASE_VARIANTS;
/** The custom pipelines of ARCHITECTURE §20 (owner decision 10): variant numbers 65 280–65 535, forward and depth. */
export const CUSTOM_VARIANT_FIRST = 65280;
export const CUSTOM_VARIANTS = 256;
/** Indices the engine's words can have, 0–5 439: their variants end where the custom pipelines start. */
export const FEATURE_INDICES = CUSTOM_VARIANT_FIRST / BASE_VARIANTS;
/** Length of the arrays the draw lists index (forward and depth pipelines): every 16-bit variant number. */
export const VARIANT_SLOTS = CUSTOM_VARIANT_FIRST + CUSTOM_VARIANTS;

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
}

const HASH_BITS = 13;
const HASH_MASK = (1 << HASH_BITS) - 1;

export function createFeatureTable(): FeatureTable {
  const words = new Int32Array(FEATURE_INDICES);
  for (let i = 0; i < FEATURE_INDEX_FIRST; i++) words[i] = i;
  // 8 192 places for at most 2 880 words: a load of 35 % at the very most.
  return { keys: new Int32Array(1 << HASH_BITS), values: new Uint16Array(1 << HASH_BITS), words, next: FEATURE_INDEX_FIRST };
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
 * The module-level features of a word (shaders/forward.wgsl.ts MODULE_*): a texture placed on its own needs the
 * placement code, an unlit material or vertex colours the extended text, morph targets the morph text (the extended
 * one with its vertex entry points), and a specular state the specular text of whichever of these it needs. A stretch
 * twin row (and its mirror) needs the stretch text: whichever of these with the stretch entry points appended. Fog
 * needs the fog text of all that, stretch included, and an additive material that text with fs_additive appended. An
 * animated base-colour placement needs the base placement text of the one without additive (MODULE_BASE_UV).
 */
export function moduleFeatures(word: number): number {
  const morph = (word & FEATURE_MORPH) !== 0, stretch = (word & FEATURE_STRETCH) !== 0;
  return ((word & UVX_ALL) !== 0 ? MODULE_PLACED : 0)
    | (morph || stretch || (word & (UNLIT | FEATURE_COLORS)) !== 0 ? MODULE_EXTENDED : 0)
    | (morph ? MODULE_MORPH : 0)
    | (featureSpecular(word) !== 0 ? MODULE_SPECULAR : 0)
    | ((word & FEATURE_GLASS) !== 0 ? MODULE_GLASS : 0)
    | ((word & FEATURE_GLASS_FALLBACK) !== 0 ? MODULE_GLASS_FALLBACK : 0)
    | ((word & FEATURE_DISPERSION) !== 0 ? MODULE_DISPERSION : 0)
    | (stretch ? MODULE_STRETCH : 0)
    | ((word & FEATURE_FOG) !== 0 ? MODULE_FOG : 0)
    | ((word & FEATURE_DISPLAY_COLOR) !== 0 ? MODULE_DISPLAY_COLOR : 0)
    | ((word & FEATURE_ADDITIVE) !== 0 ? MODULE_ADDITIVE : 0)
    | ((word & FEATURE_BASE_UV) !== 0 ? MODULE_BASE_UV : 0)
    | ((word & FEATURE_SECONDARY_UV) !== 0 ? MODULE_SECONDARY_UV : 0);
}

/**
 * Group 1 of a set of group features (materials.ts GROUP_*): the engine's six bindings and each feature's textures at
 * their fixed numbers (the specular textures at 6 and 7). The plain layout without any; the others are created
 * through the cache by the first scene that has them.
 */
export function materialLayoutFor(fp: ForwardPipelines, features: number): GPUBindGroupLayout {
  if (features === 0) return fp.materialLayout;
  return bindGroupLayout(fp.cache, `forward.material${groupSuffix(features)}`, layoutEntries([
    ...MATERIAL_GROUP, ...(features & GROUP_SPECULAR ? SPECULAR_TEXTURES : []), ...(features & GROUP_GLASS ? GLASS_TEXTURES : []),
  ]));
}

/** Group 1 of KHR_materials_specular materials: the material group and the two specular textures. */
export function specularMaterialLayout(fp: ForwardPipelines): GPUBindGroupLayout {
  return materialLayoutFor(fp, GROUP_SPECULAR);
}

/** The pipeline layout of a variant: group 1 of its group features, group 2 the morph draw group for a mesh with morph targets. */
function pipelineLayoutFor(fp: ForwardPipelines, features: number, morph: boolean, targets: boolean): GPUPipelineLayout {
  if (features === 0) return morph ? (ensureMorphLayouts(fp), fp.morphLayout!) : fp.layout;
  const name = `forward${morph ? '.morph' : ''}${groupSuffix(features)}${targets ? '.targets' : ''}`;
  const layouts = [fp.frameLayout, materialLayoutFor(fp, features), morph ? ensureMorphLayouts(fp) : fp.drawLayout];
  if (targets) layouts.push(bindGroupLayout(fp.cache, 'forward.targets', layoutEntries(TARGETS_GROUP)));
  return pipelineLayout(fp.cache, name, layouts);
}

function groupSuffix(features: number): string {
  return `${features & GROUP_SPECULAR ? '.specular' : ''}${features & GROUP_GLASS ? '.glass' : ''}`;
}

export interface ForwardPipelines {
  readonly frameLayout: GPUBindGroupLayout;
  readonly materialLayout: GPUBindGroupLayout;
  readonly drawLayout: GPUBindGroupLayout;
  /**
   * Group 2 and the pipeline layout of the morph variants (MORPH_DRAW_GROUP): made by the first scene with
   * morph targets (ensureMorphLayouts), null until then, so other content creates nothing new.
   */
  morphDrawLayout: GPUBindGroupLayout | null;
  morphLayout: GPUPipelineLayout | null;
  /** The engine's feature word table (featureIndex), filled by scene builds. */
  readonly features: FeatureTable;
  /** Indexed by variant (VARIANT_SLOTS entries from creation); only compiled variants are set. */
  readonly pipelines: GPURenderPipeline[];
  readonly colorFormat: GPUTextureFormat;
  readonly sampleCount: number;
  readonly module: GPUShaderModule;
  readonly layout: GPUPipelineLayout;
  readonly cache: PipelineCache;
}

const PREMULTIPLIED: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

/** Group 2 and the pipeline layout of the morph variants, made once (load time, by a scene with morph targets). */
export function ensureMorphLayouts(fp: ForwardPipelines): GPUBindGroupLayout {
  if (fp.morphDrawLayout === null) {
    fp.morphDrawLayout = bindGroupLayout(fp.cache, 'forward.draw.morph', layoutEntries(MORPH_DRAW_GROUP));
    fp.morphLayout = pipelineLayout(fp.cache, 'forward.morph', [fp.frameLayout, fp.materialLayout, fp.morphDrawLayout]);
  }
  return fp.morphDrawLayout;
}

function compileVariant(fp: ForwardPipelines, variant: number): Promise<GPURenderPipeline> {
  if (!(variant >= 0 && variant < CUSTOM_VARIANT_FIRST && (variant / BASE_VARIANTS | 0) < fp.features.next)) {
    fail(`forward variant ${variant} has no feature word in the engine's table`);
  }
  const word = variantWord(fp.features, variant), base = baseVariant(variant);
  const set = word & FEATURE_TEXTURES, colors = word & FEATURE_COLORS ? 1 : 0, specular = featureSpecular(word);
  const morph = (word & FEATURE_MORPH) !== 0, fog = (word & FEATURE_FOG) !== 0;
  const displayColor = (word & FEATURE_DISPLAY_COLOR) !== 0;
  const glass = (word & FEATURE_GLASS) !== 0, glassFallback = (word & FEATURE_GLASS_FALLBACK) !== 0;
  const colorFormat = displayColor ? DISPLAY_COLOR_FORMAT : fp.colorFormat;
  // An additive material is blended (ALPHA_BLEND) and draws with fs_additive, under the same blend state (materials.ts FEATURE_ADDITIVE).
  const additive = (word & FEATURE_ADDITIVE) !== 0;
  // A stretch twin draws with the stretch entry points; its mirror twin with the same ones and clockwise front faces.
  const stretch = (word & FEATURE_STRETCH) !== 0, mirror = (word & FEATURE_MIRROR) !== 0;
  const textures = set & TEX_ALL, placed = (set & UVX_ALL) !== 0, unlit = (set & UNLIT) !== 0;
  const features = moduleFeatures(word), extended = (features & MODULE_EXTENDED) !== 0;
  const module = features === 0 ? fp.module : shaderModule(fp.cache, forwardModuleName(features), forwardModuleWgsl(features));
  const secondaryUv = (word & FEATURE_SECONDARY_UV) !== 0;
  const maps = {
    MAP_BASE: textures & TEX_BASE ? 1 : 0, MAP_NORMAL: textures & TEX_NORMAL ? 1 : 0,
    MAP_ORM: textures & TEX_ORM ? 1 : 0, MAP_EMISSIVE: textures & TEX_EMISSIVE ? 1 : 0,
  };
  const vlayout = (base / 6) | 0;
  const alpha = ((base % 6) / 2) | 0;
  const doubleSided = base & 1;
  // Texture set ALL keeps the names the base variants always had; the name is made from the features, not the number.
  const name = `forward.${vlayout === LAYOUT_SKINNED ? 'skinned' : 'static'}.${['opaque', 'mask', 'blend'][alpha]}.${doubleSided ? 'double' : 'back'}.${colorFormat}.x${fp.sampleCount}${set === TEX_ALL ? '' : `.t${set}`}${colors ? '.vc' : ''}${specular ? `.s${specular}` : ''}${morph ? '.morph' : ''}${stretch ? '.stretch' : ''}${mirror ? '.mirror' : ''}${fog ? '.fog' : ''}${additive ? '.additive' : ''}${word & FEATURE_BASE_UV ? '.baseuv' : ''}${displayColor ? '.srgb' : ''}${glass ? `.glass${(word >> 13) & 3}${glassFallback ? '.fallback' : ''}` : ''}${secondaryUv ? '.uv1' : ''}${word & FEATURE_DISPERSION ? '.dispersion' : ''}`;
  // The placement, extended and specular constants exist only in their modules; naming one the module lacks is an
  // error. Each is given to the stage that reads it: VERTEX_COLOR to the vertex stage, the others to the fragment stage.
  const placements = placed ? { UVX_NORMAL: set & UVX_NORMAL ? 1 : 0, UVX_ORM: set & UVX_ORM ? 1 : 0, UVX_EMISSIVE: set & UVX_EMISSIVE ? 1 : 0 } : {};
  const specularMaps = specular ? {
    MAP_SPECULAR: specular === SPECULAR_WEIGHT_MAP || specular === SPECULAR_BOTH_MAPS ? 1 : 0,
    MAP_SPECULAR_COLOR: specular === SPECULAR_COLOR_MAP || specular === SPECULAR_BOTH_MAPS ? 1 : 0,
  } : {};
  const glassMaps = glass ? {
    MAP_TRANSMISSION: word & FEATURE_TRANSMISSION_MAP ? 1 : 0,
    MAP_THICKNESS: word & FEATURE_THICKNESS_MAP ? 1 : 0,
  } : {};
  return renderPipeline(fp.cache, name, {
    layout: pipelineLayoutFor(fp, groupFeatures(word), morph, glass && !glassFallback),
    vertex: {
      module,
      entryPoint: (vlayout === LAYOUT_SKINNED ? 'vs_skinned' : 'vs_static') + (morph ? '_morph' : '') + (stretch ? '_stretch' : ''),
      buffers: secondaryUv ? [vertexBufferLayout(vlayout === LAYOUT_SKINNED ? 'skinned' : 'static'), SECONDARY_UV_LAYOUT]
        : [vertexBufferLayout(vlayout === LAYOUT_SKINNED ? 'skinned' : 'static')],
      ...(extended ? { constants: { VERTEX_COLOR: colors } } : {}),
    },
    fragment: {
      module,
      entryPoint: alpha === ALPHA_BLEND ? (additive ? 'fs_additive' : 'fs_blend') : alpha === ALPHA_MASK ? 'fs_mask' : 'fs_opaque',
      constants: features !== 0
        ? { ...maps, ...placements, ...(extended ? { UNLIT: unlit ? 1 : 0 } : {}), ...specularMaps, ...glassMaps }
        : maps,
      targets: [{ format: colorFormat, blend: alpha === ALPHA_BLEND ? PREMULTIPLIED : undefined }],
    },
    primitive: { topology: 'triangle-list', frontFace: mirror ? 'cw' : 'ccw', cullMode: doubleSided ? 'none' : 'back' },
    depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: alpha !== ALPHA_BLEND, depthCompare: 'greater-equal' },
    multisample: { count: fp.sampleCount },
  }).then(p => { fp.pipelines[variant] = p; return p; });
}

/** Compiles the variants in `variants` that do not exist yet (load time). */
export async function ensureForwardVariants(fp: ForwardPipelines, variants: Iterable<number>): Promise<void> {
  const jobs: Promise<GPURenderPipeline>[] = [];
  for (const v of variants) if (fp.pipelines[v] === undefined) jobs.push(compileVariant(fp, v));
  await Promise.all(jobs);
}

/**
 * The forward pipeline set: module and layouts at once, and the base variants of the common
 * texture set (TEX_DEFAULT) issued for compilation; `ready` settles when they exist.
 */
export function createForwardPipelines(
  cache: PipelineCache, colorFormat: GPUTextureFormat, sampleCount: number,
): { forward: ForwardPipelines; ready: Promise<void> } {
  const module = shaderModule(cache, 'forward', forwardWgsl);
  const frameLayout = bindGroupLayout(cache, 'forward.frame', layoutEntries(FRAME_GROUP));
  const materialLayout = bindGroupLayout(cache, 'forward.material', layoutEntries(MATERIAL_GROUP));
  const drawLayout = bindGroupLayout(cache, 'forward.draw', layoutEntries(DRAW_GROUP));
  const layout = pipelineLayout(cache, 'forward', [frameLayout, materialLayout, drawLayout]);
  const forward: ForwardPipelines = {
    frameLayout, materialLayout, drawLayout, morphDrawLayout: null, morphLayout: null, features: createFeatureTable(),
    // Every 16-bit variant number from the start (fast holey elements), so no scene build lengthens the array.
    pipelines: new Array<GPURenderPipeline>(VARIANT_SLOTS),
    colorFormat, sampleCount, module, layout, cache,
  };
  const initial: number[] = [];
  for (let base = 0; base < BASE_VARIANTS; base++) initial.push(TEX_DEFAULT * BASE_VARIANTS + base);
  return { forward, ready: ensureForwardVariants(forward, initial) };
}
