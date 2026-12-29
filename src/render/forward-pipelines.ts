// The closed set of forward pipelines: {static, skinned} × {opaque, mask,
// blend} × {back-face culled, double-sided} × the material's feature word.
// Cull mode is pipeline state in WebGPU, so double-sided doubles the base list
// (12 variants). The feature word (materials.ts FEATURE_*, ARCHITECTURE §20,
// Material features) is the OR of the material's half, its texture set and
// specular state, and the geometry's, its vertex colours and morph targets.
// Each word the engine meets gets an index from a table kept for the engine's
// life, because the pipeline arrays it indexes are shared by every scene; a word
// with nothing above bit 11 (texture set, vertex colours, specular state)
// is its own index. The variant is index × 12 + base variant: 0–61 439,
// below the custom pipelines of §20 (61 440–65 535), so the item variant stays
// 16 bits.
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
// The engine compiles no variant when it starts: a scene compiles the variants
// its materials need when it is created (ensureForwardVariants), before its
// first frame, and an edit those it adds. All creation is asynchronous.

import { PipelineTable } from './pipeline-table.ts';
import { FRAME_DIRECT, FRAME_IRRADIANCE_BOXES, FRAME_IRRADIANCE_GRID, FRAME_IRRADIANCE_SET, FRAME_TYPICAL, FRAME_VOLUME_GLASS, FRAME_VOLUME_FADE, frameSetName, frameSpecializedWgsl } from './forward-frame.ts';
import forwardWgsl, {
  forwardModuleName, forwardModuleWgsl, loadGlassText, loadImpostorText, MODULE_ADDITIVE, MODULE_BASE_UV, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_MORPH, MODULE_PLACED,
  MODULE_CLEARCOAT, MODULE_DISPERSION, MODULE_IMPOSTOR, MODULE_GLASS, MODULE_GLASS_FALLBACK, MODULE_SECONDARY_UV, MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import { fail } from '../core/assert.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import {
  CLEARCOAT_TEXTURES, DRAW_GROUP, FRAME_GROUP, GLASS_TEXTURES, hookTextureBindings, MATERIAL_GROUP, MATERIAL_GROUP_HOOK, MORPH_DRAW_GROUP, SPECULAR_TEXTURES, TARGETS_GROUP, VOLUME_GLASS_GROUP, VOLUME_FADE_GROUP, layoutEntries, type BindingDef,
} from './bindings.ts';
import { SECONDARY_UV_LAYOUT, vertexBufferLayout } from './vertex-layout.ts';
import {
  ALPHA_BLEND, ALPHA_MASK, FEATURE_ADDITIVE, FEATURE_BASE_UV, FEATURE_COLORS, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_MIRROR, FEATURE_MORPH,
  FEATURE_CLEARCOAT, FEATURE_CLEARCOAT_ALL, FEATURE_IMPOSTOR, FEATURE_CLEARCOAT_MAP, FEATURE_CLEARCOAT_NORMAL_MAP, FEATURE_CLEARCOAT_ROUGHNESS_MAP, GROUP_CLEARCOAT,
  FEATURE_DISPERSION, FEATURE_GLASS, FEATURE_GLASS_FALLBACK, FEATURE_VOLUME_FADE, FEATURE_TRANSMISSION_MAP, FEATURE_THICKNESS_MAP,
  FEATURE_SECONDARY_UV, FEATURE_STRETCH, FEATURE_TEXTURES, GROUP_ABSENT_SHIFT, GROUP_GLASS, GROUP_HOOK, GROUP_HOOK_TEXTURES_SHIFT, GROUP_SPECULAR, hookGroupOf, optional,
  coatGlassText,
  SPECULAR_BOTH_MAPS, SPECULAR_COLOR_MAP, SPECULAR_WEIGHT_MAP, TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UNLIT,
  UVX_ALL, UVX_EMISSIVE, UVX_NORMAL, UVX_ORM, featureSpecular, groupFeatures,
} from './materials.ts';
import { LAYOUT_SKINNED } from './meshes.ts';
import {
  BASE_VARIANTS,
  baseVariant,
  createFeatureTable,
  CUSTOM_BLOCKS,
  CUSTOM_VARIANT_FIRST,
  FEATURE_INDICES,
  receivesIrradianceGrid,
  variantHook,
  variantWord,
  variantWord2,
  type FeatureTable,
  hookTools,
} from './forward-variants.ts';
import { createHookRegistry, hookStreamLayout, isShaderDef, type HookDef, type HookRegistry } from './hook-core.ts';

// Variant numbers and the feature table moved to forward-variants.ts (shared with the WebGL 2 renderer); WebGPU code
// keeps importing them from here.
export {
  BASE_VARIANTS, baseVariant, createFeatureTable, CUSTOM_VARIANT_FIRST, CUSTOM_VARIANTS, FEATURE_INDEX_FIRST, FEATURE_INDICES, featureIndex,
  featureIndexOf, featureWord, isOwnIndex, holdsWords, variantWord2, PIPELINE_VARIANTS, pipelineVariant, VARIANT_SLOTS, variantColors, variantOf, variantSpecular, variantTextures,
  variantWord, type FeatureTable,
} from './forward-variants.ts';

export const DEPTH_FORMAT: GPUTextureFormat = 'depth32float';
// Compact HDR has only five mantissa bits in blue. Keep subpixel precision when blending sRGB before the canvas.
export const DISPLAY_COLOR_FORMAT: GPUTextureFormat = 'rgba16float';

/** The common glTF PBR texture set: base colour, normal and ORM. */
export const TEX_DEFAULT = TEX_BASE | TEX_NORMAL | TEX_ORM;
/**
 * The module-level features of a word (shaders/forward.wgsl.ts MODULE_*): a texture placed on its own needs the
 * placement code, an unlit material or vertex colours the extended text, morph targets the morph text (the extended
 * one with its vertex entry points), and a specular state the specular text of whichever of these it needs. A stretch
 * twin row (and its mirror) needs the stretch text: whichever of these with the stretch entry points appended. Fog
 * needs the fog text of all that, stretch included, and an additive material that text with fs_additive appended. An
 * animated base-colour placement needs the base placement text of the one without additive (MODULE_BASE_UV).
 */
export function moduleFeatures(word: number, _word2 = 0): number {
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
    | ((word & FEATURE_SECONDARY_UV) !== 0 ? MODULE_SECONDARY_UV : 0)
    | ((word & FEATURE_CLEARCOAT) !== 0 ? MODULE_CLEARCOAT : 0)
    | ((word & FEATURE_IMPOSTOR) !== 0 ? MODULE_IMPOSTOR : 0);
}

/**
 * Group 1 of a set of group features (materials.ts GROUP_*): the engine's six bindings and each feature's textures at
 * their fixed numbers (the specular textures at 6 and 7), and with GROUP_HOOK the parameter array visible to the vertex
 * stage too. The plain layout without any; the others are created through the cache by the first scene that has them.
 */
export function materialLayoutFor(fp: ForwardPipelines, features: number): GPUBindGroupLayout {
  if (features === 0) return fp.materialLayout;
  return bindGroupLayout(fp.cache, `forward.material${groupSuffix(features)}`, layoutEntries(materialBindings(features)));
}

/** The bindings of group 1 for a set of group features, the plain ones without any. */
export function materialBindings(features: number): BindingDef[] {
  return [
    ...(features & GROUP_HOOK ? MATERIAL_GROUP_HOOK : MATERIAL_GROUP),
    // Less those a coat over glass leaves out (GROUP_ABSENT_SHIFT).
    ...[...(features & GROUP_SPECULAR ? SPECULAR_TEXTURES : []), ...(features & GROUP_GLASS ? GLASS_TEXTURES : []), ...(features & GROUP_CLEARCOAT ? CLEARCOAT_TEXTURES : [])]
      .filter((_, k) => !((features >>> (GROUP_ABSENT_SHIFT + k)) & 1)),
    ...(optional.m?.bindings(features) ?? []),
    ...hookTextureBindings(features),
  ];
}

/** Group 1 of KHR_materials_specular materials: the material group and the two specular textures. */
export function specularMaterialLayout(fp: ForwardPipelines): GPUBindGroupLayout {
  return materialLayoutFor(fp, GROUP_SPECULAR);
}

const FADE = { name: 'volume-fade', group: VOLUME_FADE_GROUP };

/** The pipeline layout of a variant: group 1 of its group features, group 2 the morph draw group for a mesh with morph targets. */
function pipelineLayoutFor(
  fp: ForwardPipelines, features: number, morph: boolean, targets: boolean, volumeGlass: boolean, extra: HookDef['sceneDepth'] | typeof FADE,
): GPUPipelineLayout {
  if (features === 0 && !extra) return morph ? (ensureMorphLayouts(fp), fp.morphLayout!) : fp.layout;
  const name = `forward${morph ? '.morph' : ''}${groupSuffix(features)}${targets ? (volumeGlass ? '.volume-glass' : '.targets') : ''}${extra ? `.${extra.name}` : ''}`;
  const layouts = [fp.frameLayout, materialLayoutFor(fp, features), morph ? ensureMorphLayouts(fp) : fp.drawLayout];
  if (targets) layouts.push(bindGroupLayout(fp.cache, volumeGlass ? 'forward.volume-glass' : 'forward.targets',
    layoutEntries(volumeGlass ? VOLUME_GLASS_GROUP : TARGETS_GROUP)));
  // Group 2 remains the mesh's draw layout, including for a plain untextured material.
  if (extra) layouts.push(bindGroupLayout(fp.cache, `forward.${extra.name}`, layoutEntries(extra.group)));
  return pipelineLayout(fp.cache, name, layouts);
}

function groupSuffix(features: number): string {
  const textures = (features >>> GROUP_HOOK_TEXTURES_SHIFT) & 15, absent = features >>> GROUP_ABSENT_SHIFT;
  return `${features & GROUP_SPECULAR ? '.specular' : ''}${features & GROUP_GLASS ? '.glass' : ''}${features & GROUP_CLEARCOAT ? '.clearcoat' : ''}${features & GROUP_HOOK ? '.hook' : ''}${textures > 0 ? `.t${textures}` : ''}${absent ? `.a${absent}` : ''}`;
}

export interface ForwardPipelines {
  irradianceText?: (text: string, frame: number) => string;
  directText?: (text: string, name: string) => string;
  volumeText?: typeof import('../../shaders/volume-glass.wgsl.ts');
  /** Set by frame-extension.ts: the pipelines to compile a frame set with, for the sets an optional entry adds. */
  alt?: (fp: ForwardPipelines, frame: number) => ForwardPipelines;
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
  /** The engine's hooks (SceneOptions.hooks), by the id their custom variants carry (forward-variants.ts customIndex). */
  readonly hooks: HookRegistry;
  /** By variant (pipeline-table.ts); only compiled variants are set. Frame set 0's. */
  readonly pipelines: PipelineTable;
  /**
   * Each frame set's pipelines (forward-frame.ts), indexed as `pipelines` is, which is set 0's: a scene draws with its
   * frame set's (pipelinesFor), its variants compiled from the forward text with what the set rules out made constant.
   */
  readonly byFrame: Map<number, PipelineTable>;
  readonly colorFormat: GPUTextureFormat;
  /** The canvas's format: what a FRAME_DIRECT pipeline draws into (direct-pass.ts). */
  readonly canvasFormat: GPUTextureFormat;
  readonly sampleCount: number;
  /** The base forward module (no module features) in the typical frame set (forward-frame.ts FRAME_TYPICAL). */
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

/** Frame set `frame`'s pipelines, indexed by variant (made empty the first time a scene asks for the set). */
export function pipelinesFor(fp: ForwardPipelines, frame: number): PipelineTable {
  let table = fp.byFrame.get(frame);
  if (table === undefined) {
    table = new PipelineTable();
    fp.byFrame.set(frame, table);
  }
  return table;
}

function compileVariant(fp: ForwardPipelines, variant: number, frame: number): Promise<GPURenderPipeline> {
  const index = (variant / BASE_VARIANTS) | 0;
  const engine = variant >= 0 && variant < CUSTOM_VARIANT_FIRST && index < fp.features.next;
  const custom = index >= FEATURE_INDICES && index < fp.features.customNext && index < FEATURE_INDICES + CUSTOM_BLOCKS;
  if (!engine && !custom) fail(`forward variant ${variant} has no feature word in the engine's table`);
  // A hooked material's variant: the engine's pipeline of its word, from the forward module with the hook composed (hooks.ts).
  const hook = custom ? fp.hooks.list[variantHook(fp.features, variant)]! : null;
  // A rung-2 definition's variant: the same word's text with the definition and its entry points appended (material-shaders.ts).
  const shader = hook !== null && isShaderDef(hook) ? hook : null;
  const word = variantWord(fp.features, variant), base = baseVariant(variant);
  const word2 = variantWord2(fp.features, variant);
  // Bits 19 to 23 name a render state (render-states.ts), which changes the text for some states alone.
  const textWord2 = optional.m?.render?.textWord(word2) ?? word2;
  const set = word & FEATURE_TEXTURES, colors = word & FEATURE_COLORS ? 1 : 0, specular = featureSpecular(word);
  const morph = (word & FEATURE_MORPH) !== 0, fog = (word & FEATURE_FOG) !== 0;
  const displayColor = (word & FEATURE_DISPLAY_COLOR) !== 0;
  const glass = (word & FEATURE_GLASS) !== 0, glassFallback = (word & FEATURE_GLASS_FALLBACK) !== 0;
  // A coat over glass has a text per set of optional maps it samples (shaders/coat-glass.wgsl.ts).
  const coatGlass = glass && (word & FEATURE_CLEARCOAT) !== 0 ? coatGlassText.wgsl! : null;
  // A frame set that draws straight into the canvas (forward-frame.ts FRAME_DIRECT) targets the canvas's format.
  const colorFormat = displayColor ? DISPLAY_COLOR_FORMAT : (frame & FRAME_DIRECT) !== 0 ? fp.canvasFormat : fp.colorFormat;
  // An additive material is blended (ALPHA_BLEND) and draws with fs_additive, under the same blend state (materials.ts FEATURE_ADDITIVE).
  const additive = (word & FEATURE_ADDITIVE) !== 0;
  // A stretch twin draws with the stretch entry points; its mirror twin with the same ones and clockwise front faces.
  const stretch = (word & FEATURE_STRETCH) !== 0, mirror = (word & FEATURE_MIRROR) !== 0;
  const textures = set & TEX_ALL, placed = (set & UVX_ALL) !== 0, unlit = (set & UNLIT) !== 0;
  const volumeGlass = glass && !glassFallback && (frame & FRAME_VOLUME_GLASS) !== 0;
  const volumeFade = (word & FEATURE_VOLUME_FADE) !== 0 && (frame & FRAME_VOLUME_FADE) !== 0;
  const features = moduleFeatures(word, textWord2), extended = (features & MODULE_EXTENDED) !== 0;
  // The frame set's constants go in after every other edit (forward-frame.ts), so set 0 compiles the text of before.
  const frameName = frameSetName(frame);
  const alpha = ((base % 6) / 2) | 0;
  const irradiance = (frame & FRAME_IRRADIANCE_GRID) !== 0 && receivesIrradianceGrid(word, alpha, hook) ? fp.irradianceText : undefined;
  const moduleFrame = irradiance === undefined ? frame & ~(FRAME_IRRADIANCE_GRID | FRAME_IRRADIANCE_SET | FRAME_IRRADIANCE_BOXES) : frame;
  // The screen-space effects' extra outputs, on the surfaces they read (screen-inputs.ts).
  const inputs = alpha === ALPHA_BLEND || glass ? undefined : pipelinesFor(fp, frame).inputs;
  const moduleName = `${forwardModuleName(features)}${coatGlass ? `.cg${coatGlass.maps(word)}` : ''}${hook !== null ? `.hook${hook.id}` : ''}${volumeFade ? '.volume-fade' : ''}${frameSetName(moduleFrame)}${textWord2 ? `.w${textWord2 >>> 0}` : ''}`;
  // The cache keeps modules, so build a module's text only on its first use.
  const forwardText = (): string => {
    const stock = coatGlass !== null ? coatGlass.text(forwardModuleWgsl(features), word) : forwardModuleWgsl(features);
    // The optional family's text is an edit of the composed one (shaders/lobes.wgsl.ts).
    const moduleText = textWord2 ? optional.m!.wgsl!(stock, textWord2) : stock;
    const text = irradiance?.(moduleText, frame) ?? moduleText;
    let composed = volumeGlass ? fp.volumeText!.volumeGlassWgsl(text, fog)
      : hook === null ? text : shader !== null
        ? hookTools().shaders.shaderForwardWgsl(text, shader)
        : hookTools().hooks.hookForwardWgsl(text, hook);
    if (volumeFade && !volumeGlass) composed = fp.volumeText!.volumeFadeWgsl(composed, fog, additive);
    composed = frameSpecializedWgsl(composed, moduleFrame, moduleName);
    return (frame & FRAME_DIRECT) !== 0 ? fp.directText!(composed, moduleName) : composed;
  };
  const module = inputs ? inputs.module(fp.cache, moduleName, forwardText)
    : hook === null && features === 0 && moduleFrame === FRAME_TYPICAL && !textWord2 ? fp.module
      : fp.cache.shaderModules.get(moduleName) ?? shaderModule(fp.cache, moduleName, forwardText());
  const secondaryUv = (word & FEATURE_SECONDARY_UV) !== 0;
  const maps = {
    MAP_BASE: textures & TEX_BASE ? 1 : 0, MAP_NORMAL: textures & TEX_NORMAL ? 1 : 0,
    MAP_ORM: textures & TEX_ORM ? 1 : 0, MAP_EMISSIVE: textures & TEX_EMISSIVE ? 1 : 0,
  };
  const vlayout = (base / 6) | 0;
  const doubleSided = base & 1;
  // Texture set ALL keeps the names the base variants always had; the name is made from the features, not the number.
  const name = `forward.${vlayout === LAYOUT_SKINNED ? 'skinned' : 'static'}.${['opaque', 'mask', 'blend'][alpha]}.${doubleSided ? 'double' : 'back'}.${colorFormat}.x${fp.sampleCount}${set === TEX_ALL ? '' : `.t${set}`}${colors ? '.vc' : ''}${specular ? `.s${specular}` : ''}${morph ? '.morph' : ''}${stretch ? '.stretch' : ''}${mirror ? '.mirror' : ''}${fog ? '.fog' : ''}${additive ? '.additive' : ''}${word & FEATURE_BASE_UV ? '.baseuv' : ''}${displayColor ? '.srgb' : ''}${glass ? `.glass${(word >> 13) & 3}${glassFallback ? '.fallback' : ''}` : ''}${secondaryUv ? '.uv1' : ''}${word & FEATURE_DISPERSION ? '.dispersion' : ''}${word & FEATURE_CLEARCOAT ? `.cc${(word & FEATURE_CLEARCOAT_ALL) >>> 17}` : ''}${hook !== null ? `.hook-${hook.name}` : ''}${volumeFade ? '.volume-fade' : ''}${word2 !== 0 ? `.w${word2 >>> 0}` : ''}${inputs ? '.inputs' : ''}${frameName}`;
  // The placement, extended and specular constants exist only in their modules; naming one the module lacks is an
  // error. Each is given to the stage that reads it: VERTEX_COLOR to the vertex stage, the others to the fragment stage.
  const placements = placed ? { UVX_NORMAL: set & UVX_NORMAL ? 1 : 0, UVX_ORM: set & UVX_ORM ? 1 : 0, UVX_EMISSIVE: set & UVX_EMISSIVE ? 1 : 0 } : {};
  const specularMaps = specular ? {
    MAP_SPECULAR: specular === SPECULAR_WEIGHT_MAP || specular === SPECULAR_BOTH_MAPS ? 1 : 0,
    MAP_SPECULAR_COLOR: specular === SPECULAR_COLOR_MAP || specular === SPECULAR_BOTH_MAPS ? 1 : 0,
  } : {};
  const coatMaps = word & FEATURE_CLEARCOAT ? {
    MAP_CLEARCOAT: word & FEATURE_CLEARCOAT_MAP ? 1 : 0,
    MAP_CLEARCOAT_ROUGHNESS: word & FEATURE_CLEARCOAT_ROUGHNESS_MAP ? 1 : 0,
    MAP_CLEARCOAT_NORMAL: word & FEATURE_CLEARCOAT_NORMAL_MAP ? 1 : 0,
  } : {};
  const glassMaps = glass ? {
    MAP_TRANSMISSION: word & FEATURE_TRANSMISSION_MAP ? 1 : 0,
    MAP_THICKNESS: word & FEATURE_THICKNESS_MAP ? 1 : 0,
  } : {};
  const depthStencil: GPUDepthStencilState = { format: DEPTH_FORMAT, depthWriteEnabled: alpha !== ALPHA_BLEND, depthCompare: 'greater-equal' };
  const target: GPUColorTargetState = { format: colorFormat, blend: alpha === ALPHA_BLEND ? PREMULTIPLIED : undefined };
  optional.m?.render?.pipeline(depthStencil, target, word2);
  return renderPipeline(fp.cache, name, {
    // A vertex hook with parameters reads the material's hook block in the vertex stage, and a hook's textures are
    // bound after the engine's (materials.ts hookGroupOf).
    layout: pipelineLayoutFor(fp, groupFeatures(word, word2) | (hook !== null ? hookGroupOf(hook) : 0), morph, glass && !glassFallback, volumeGlass, volumeFade ? FADE : hook?.sceneDepth),
    vertex: {
      module,
      entryPoint: shader !== null ? (vlayout === LAYOUT_SKINNED ? 'vs_shader_skinned' : 'vs_shader_static')
        : (vlayout === LAYOUT_SKINNED ? 'vs_skinned' : 'vs_static') + (morph ? '_morph' : '') + (stretch ? '_stretch' : ''),
      // A hook that reads mesh vertex attributes takes its stream at slot 1 (hooks.ts hookStreamLayout; hook-streams.ts).
      buffers: secondaryUv ? [vertexBufferLayout(vlayout === LAYOUT_SKINNED ? 'skinned' : 'static'), SECONDARY_UV_LAYOUT]
        : hook !== null && hook.attributes.length > 0 ? [vertexBufferLayout(vlayout === LAYOUT_SKINNED ? 'skinned' : 'static'), hookStreamLayout(hook)]
          : [vertexBufferLayout(vlayout === LAYOUT_SKINNED ? 'skinned' : 'static')],
      ...(extended && shader === null ? { constants: { VERTEX_COLOR: colors } } : {}),
    },
    fragment: {
      module,
      entryPoint: shader !== null ? (alpha === ALPHA_BLEND ? 'fs_shader_blend' : alpha === ALPHA_MASK ? 'fs_shader_mask' : 'fs_shader_opaque')
        : alpha === ALPHA_BLEND ? (additive ? 'fs_additive' : 'fs_blend') : alpha === ALPHA_MASK ? 'fs_mask' : 'fs_opaque',
      // A definition's entry points read none of the engine's material constants.
      constants: shader !== null ? {} : (features !== 0 || volumeFade)
        ? { ...maps, ...placements, ...(extended ? { UNLIT: unlit ? 1 : 0 } : {}), ...specularMaps, ...glassMaps, ...coatMaps, ...((volumeGlass || volumeFade) ? { VOLUME_DIVISOR: fp.sampleCount === 1 ? 4 : 2 } : {}) }
        : maps,
      targets: inputs?.targets(target) ?? [target],
    },
    primitive: { topology: 'triangle-list', frontFace: mirror ? 'cw' : 'ccw', cullMode: doubleSided ? 'none' : 'back' },
    depthStencil,
    multisample: { count: fp.sampleCount },
  }).then(p => { pipelinesFor(fp, frame).set(variant, p); return p; });
}

/** Compiles the variants in `variants` that frame set `frame` does not have yet (load time). */
export async function ensureForwardVariants(fp: ForwardPipelines, variants: Iterable<number>, frame = 0): Promise<void> {
  fp = fp.alt?.(fp, frame) ?? fp;
  const pipelines = pipelinesFor(fp, frame);
  const todo: number[] = [];
  for (const v of variants) if (pipelines.get(v) === undefined) todo.push(v);
  const draws = (bit: number): boolean => todo.some((v) => (variantWord(fp.features, v) & bit) !== 0);
  // An impostor's text loads only for a scene that draws one (shaders/forward.wgsl.ts loadImpostorText).
  if (draws(FEATURE_IMPOSTOR)) await loadImpostorText();
  // As the glass text does for a scene with glass. createScene has loaded it by now (renderer.ts), so no turn passes
  // here in which the engine could be destroyed before the compiles; only an edit's first glass waits.
  const glass = draws(FEATURE_GLASS) ? loadGlassText() : undefined;
  if (glass !== undefined) await glass;
  await Promise.all(todo.map((v) => compileVariant(fp, v, frame)));
}

/**
 * The forward pipeline set: the module of the typical frame set and the layouts, at once. No variant is compiled here:
 * each scene compiles the ones it draws (ensureForwardVariants).
 */
export function createForwardPipelines(
  cache: PipelineCache, colorFormat: GPUTextureFormat, sampleCount: number, canvasFormat: GPUTextureFormat = colorFormat,
): ForwardPipelines {
  const module = shaderModule(cache, `forward${frameSetName(FRAME_TYPICAL)}`, frameSpecializedWgsl(forwardWgsl, FRAME_TYPICAL, 'forward'));
  const frameLayout = bindGroupLayout(cache, 'forward.frame', layoutEntries(FRAME_GROUP));
  const materialLayout = bindGroupLayout(cache, 'forward.material', layoutEntries(MATERIAL_GROUP));
  const drawLayout = bindGroupLayout(cache, 'forward.draw', layoutEntries(DRAW_GROUP));
  const layout = pipelineLayout(cache, 'forward', [frameLayout, materialLayout, drawLayout]);
  const forward: ForwardPipelines = {
    frameLayout, materialLayout, drawLayout, morphDrawLayout: null, morphLayout: null, features: createFeatureTable(), hooks: createHookRegistry(),
    pipelines: new PipelineTable(), byFrame: new Map(),
    colorFormat, canvasFormat, sampleCount, module, layout, cache,
  };
  forward.byFrame.set(0, forward.pipelines);
  return forward;
}
