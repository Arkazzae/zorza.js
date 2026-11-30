// The closed set of forward pipelines: {static, skinned} × {opaque, mask,
// blend} × {back-face culled, double-sided} × material texture set. Cull mode
// is pipeline state in WebGPU, so double-sided doubles the base list (12
// variants); the texture set (which of the base colour, normal, ORM and
// emissive slots hold a texture) specialises the fragment stage through
// pipeline-overridable constants, so a slot without a texture is never
// sampled. One shader module and one pipeline layout serve every variant,
// except that a material which places a texture on its own (materials.ts
// UVX_*: three more bits of the texture set) is compiled from a second module,
// the same shader with the placement code (shaders/forward.wgsl.ts). That
// module is created by the first scene that has such a material, while it loads.
// An unlit material (materials.ts UNLIT, the last bit of the texture set) and a
// mesh with vertex colours (one bit above the texture set: a property of the
// geometry, not of the material) draw with the extended module, again created
// only by a scene that has one, and selected through the constants UNLIT and
// VERTEX_COLOR. A mesh with morph targets (again a property of the geometry)
// draws with the morph module, the extended one plus morph vertex entry points,
// under a pipeline layout whose group 2 adds the morph bindings: both made only
// by a scene that has such a mesh. Its variants are numbered from a range of
// their own through a table (morphVariant), not as one more factor of the
// product, so no other variant number changes and the 16-bit item variant holds.
// A KHR_materials_specular material (materials.ts SPECULAR_*, a field above the
// vertex colours) draws with the specular text of whichever module it needs and
// a pipeline layout whose group 1 has the two specular textures, both created
// only by a scene that has one.
//
// The engine compiles the 12 base variants of the common glTF texture set
// (base colour, normal, ORM) when it starts, overlapping device setup and
// downloads; a scene compiles the variants its materials need when it is
// created (ensureForwardVariants), before its first frame. All creation is
// asynchronous.

import forwardWgsl, { forwardExtendedWgsl, forwardMorphWgsl, forwardPlacedWgsl, forwardSpecularWgsl } from '../../shaders/forward.wgsl.ts';
import { fail } from '../core/assert.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { DRAW_GROUP, FRAME_GROUP, MATERIAL_GROUP, MORPH_DRAW_GROUP, SPECULAR_TEXTURES, layoutEntries } from './bindings.ts';
import { vertexBufferLayout } from './vertex-layout.ts';
import {
  ALPHA_BLEND, ALPHA_MASK, SPECULAR_BOTH_MAPS, SPECULAR_COLOR_MAP, SPECULAR_STATES, SPECULAR_WEIGHT_MAP, TEXTURE_SETS, TEX_ALL, TEX_BASE,
  TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UNLIT, UVX_ALL, UVX_EMISSIVE, UVX_NORMAL, UVX_ORM,
} from './materials.ts';
import { LAYOUT_SKINNED } from './meshes.ts';

export const DEPTH_FORMAT: GPUTextureFormat = 'depth32float';

/** Texture set compiled with the engine (the common glTF PBR set). */
export const TEX_DEFAULT = TEX_BASE | TEX_NORMAL | TEX_ORM;
/** layout × alpha × cull. */
export const BASE_VARIANTS = 12;
/**
 * Base variants × texture sets (16 sets of textures × 8 sets of textures placed on their own × unlit) × vertex
 * colours or not × specular states (materials.ts SPECULAR_*, 0 without KHR_materials_specular).
 */
export const PIPELINE_VARIANTS = BASE_VARIANTS * TEXTURE_SETS * 2 * SPECULAR_STATES;

/**
 * Variants of meshes with morph targets: numbered apart from the product above, from MORPH_VARIANT_FIRST up to
 * MORPH_VARIANT_END, so that no feature multiplies the variant space and no other variant changes its number
 * (ARCHITECTURE §6; §20, Material features, reserves feature-word bits for morph targets and replaces this range
 * when it is built). Each is a variant of the other features (its "source": what the same material draws on a
 * mesh without targets) given a morph index by morphVariant, the first time a scene build needs it, from a table
 * kept for the engine's life (the pipelines it indexes are shared by every scene): MORPH_VARIANT_FIRST + morph index ×
 * 12 + base variant. The range lies above the 30 720 variants the specular states make and below the 256
 * custom pipelines of §20 (65 280–65 535), so the item variant stays 16 bits.
 */
export const MORPH_VARIANT_FIRST = 4096 * BASE_VARIANTS;
export const MORPH_VARIANT_END = 65280;
/** Morph indices one engine can give out: 1 344 source variants (of 12 base variants each). */
export const MORPH_INDICES = (MORPH_VARIANT_END - MORPH_VARIANT_FIRST) / BASE_VARIANTS;

/**
 * layout (0 static, 1 skinned) × alpha (ALPHA_*) × cull (0 back, 1 none) × texture set (TEX_*, UVX_* and UNLIT bits,
 * materialTextures) × vertex colours (1 when the geometry's mesh has MeshDesc.vertexColors) × specular state
 * (materialSpecular). The specular state is the highest field, so a variant without it keeps the number it had,
 * and a variant with no colours the number it had before they existed. A mesh with morph targets draws with
 * morphVariant of this.
 */
export function pipelineVariant(layout: number, alpha: number, doubleSided: number, textures = TEX_ALL, colors = 0, specular = 0): number {
  return ((specular * 2 + colors) * TEXTURE_SETS + textures) * BASE_VARIANTS + layout * 6 + alpha * 2 + doubleSided;
}

/** The layout × alpha × cull part of a variant (what the depth-only shadow pipelines depend on). */
export function baseVariant(variant: number): number {
  return variant % BASE_VARIANTS;
}

/** The material's texture set in a variant. */
export function variantTextures(variant: number): number {
  return ((variant / BASE_VARIANTS) | 0) % TEXTURE_SETS;
}

/** 1 when the variant reads vertex colours from uv.zw. */
export function variantColors(variant: number): number {
  return ((variant / (BASE_VARIANTS * TEXTURE_SETS)) | 0) & 1;
}

/** The variant's specular state (materials.ts SPECULAR_*; 0 without KHR_materials_specular). */
export function variantSpecular(variant: number): number {
  return (variant / (BASE_VARIANTS * TEXTURE_SETS * 2)) | 0;
}

/**
 * Group 1 of KHR_materials_specular materials: the material group and the two specular textures (bindings.ts
 * SPECULAR_TEXTURES). Created through the cache by the first scene that has such a material.
 */
export function specularMaterialLayout(fp: ForwardPipelines): GPUBindGroupLayout {
  return bindGroupLayout(fp.cache, 'forward.material.specular', layoutEntries([...MATERIAL_GROUP, ...SPECULAR_TEXTURES]));
}

/** The pipeline layout of specular variants: the specular group 1, and the morph group 2 for a mesh with morph targets. */
function specularPipelineLayout(fp: ForwardPipelines, morph: boolean): GPUPipelineLayout {
  return morph
    ? pipelineLayout(fp.cache, 'forward.morph.specular', [fp.frameLayout, specularMaterialLayout(fp), ensureMorphLayouts(fp)])
    : pipelineLayout(fp.cache, 'forward.specular', [fp.frameLayout, specularMaterialLayout(fp), fp.drawLayout]);
}

/** 1 when the variant draws a mesh with morph targets (group 2 is then the morph draw group). */
export function variantMorph(variant: number): number {
  return variant >= MORPH_VARIANT_FIRST && variant < MORPH_VARIANT_END ? 1 : 0;
}

/**
 * The morph twin of `variant` (a variant of pipelineVariant): its number, given a morph index if its source has
 * none yet. Load time (scene builds); fails when one engine's life has used every morph index.
 */
export function morphVariant(fp: ForwardPipelines, variant: number): number {
  const table = ensureMorphTable(fp), source = (variant / BASE_VARIANTS) | 0;
  let index = table.indexOf[source];
  if (index < 0) {
    if (table.count >= MORPH_INDICES) fail(`more than ${MORPH_INDICES} material and vertex-colour combinations on meshes with morph targets in one engine`);
    index = table.count++;
    table.indexOf[source] = index;
    table.sourceOf[index] = source;
  }
  return MORPH_VARIANT_FIRST + index * BASE_VARIANTS + (variant % BASE_VARIANTS);
}

/** The morph twin of `variant` from a table that already holds its source (spawns of a built scene). Allocation-free. */
export function morphVariantOf(table: MorphVariants, variant: number): number {
  return MORPH_VARIANT_FIRST + table.indexOf[(variant / BASE_VARIANTS) | 0] * BASE_VARIANTS + (variant % BASE_VARIANTS);
}

/** The variant a morph variant is the twin of. */
export function morphSource(table: MorphVariants, variant: number): number {
  const k = variant - MORPH_VARIANT_FIRST;
  return table.sourceOf[(k / BASE_VARIANTS) | 0] * BASE_VARIANTS + (k % BASE_VARIANTS);
}

/** The engine's morph index table: source (variant / 12) → index, and back. Never reordered while the engine lives. */
export interface MorphVariants {
  readonly indexOf: Int32Array;
  readonly sourceOf: Int32Array;
  count: number;
}

function ensureMorphTable(fp: ForwardPipelines): MorphVariants {
  if (fp.morphVariants === null) {
    fp.morphVariants = { indexOf: new Int32Array(MORPH_VARIANT_FIRST / BASE_VARIANTS).fill(-1), sourceOf: new Int32Array(MORPH_INDICES), count: 0 };
    // The arrays the draw lists index reach the morph range; a length set first keeps them in fast (not dictionary) elements.
    fp.pipelines.length = MORPH_VARIANT_END;
  }
  return fp.morphVariants;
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
  /** The morph index table (morphVariant), made by the first scene with morph targets. */
  morphVariants: MorphVariants | null;
  /** Indexed by pipelineVariant (and morphVariant); only compiled variants are set. */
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
  const morph = variantMorph(variant);
  // A morph variant compiles as its source does, from the morph module.
  const source = morph !== 0 ? morphSource(fp.morphVariants!, variant) : variant;
  const base = baseVariant(source), set = variantTextures(source), colors = variantColors(source), specular = variantSpecular(source);
  const textures = set & TEX_ALL, placed = (set & UVX_ALL) !== 0, unlit = (set & UNLIT) !== 0;
  const extended = unlit || colors !== 0 || morph !== 0;
  // Only a material that places a texture on its own needs the module with the placement code, only an
  // unlit material or a mesh with vertex colours the extended one, only a mesh with morph targets the
  // morph one (the extended text plus its vertex entry points), and only a KHR_materials_specular material
  // the specular text of whichever of these it needs.
  const moduleName = `forward${placed ? '.placed' : ''}${morph ? '.morph' : extended ? '.extended' : ''}${specular ? '.specular' : ''}`;
  const module = specular
    ? shaderModule(fp.cache, moduleName, forwardSpecularWgsl(placed, extended, morph !== 0))
    : morph !== 0
      ? shaderModule(fp.cache, moduleName, forwardMorphWgsl(placed))
      : extended
        ? shaderModule(fp.cache, moduleName, forwardExtendedWgsl(placed))
        : placed ? shaderModule(fp.cache, moduleName, forwardPlacedWgsl()) : fp.module;
  const maps = {
    MAP_BASE: textures & TEX_BASE ? 1 : 0, MAP_NORMAL: textures & TEX_NORMAL ? 1 : 0,
    MAP_ORM: textures & TEX_ORM ? 1 : 0, MAP_EMISSIVE: textures & TEX_EMISSIVE ? 1 : 0,
  };
  const vlayout = (base / 6) | 0;
  const alpha = ((base % 6) / 2) | 0;
  const doubleSided = base & 1;
  // Texture set ALL keeps the names the base variants always had.
  const name = `forward.${vlayout === LAYOUT_SKINNED ? 'skinned' : 'static'}.${['opaque', 'mask', 'blend'][alpha]}.${doubleSided ? 'double' : 'back'}.${fp.colorFormat}.x${fp.sampleCount}${set === TEX_ALL ? '' : `.t${set}`}${colors ? '.vc' : ''}${specular ? `.s${specular}` : ''}${morph ? '.morph' : ''}`;
  // The placement, extended and specular constants exist only in their modules; naming one the module lacks is an
  // error. Each is given to the stage that reads it: VERTEX_COLOR to the vertex stage, the others to the fragment stage.
  const placements = placed ? { UVX_NORMAL: set & UVX_NORMAL ? 1 : 0, UVX_ORM: set & UVX_ORM ? 1 : 0, UVX_EMISSIVE: set & UVX_EMISSIVE ? 1 : 0 } : {};
  const specularMaps = specular ? {
    MAP_SPECULAR: specular === SPECULAR_WEIGHT_MAP || specular === SPECULAR_BOTH_MAPS ? 1 : 0,
    MAP_SPECULAR_COLOR: specular === SPECULAR_COLOR_MAP || specular === SPECULAR_BOTH_MAPS ? 1 : 0,
  } : {};
  if (morph !== 0) ensureMorphLayouts(fp);
  return renderPipeline(fp.cache, name, {
    layout: specular ? specularPipelineLayout(fp, morph !== 0) : morph !== 0 ? fp.morphLayout! : fp.layout,
    vertex: {
      module,
      entryPoint: (vlayout === LAYOUT_SKINNED ? 'vs_skinned' : 'vs_static') + (morph !== 0 ? '_morph' : ''),
      buffers: [vertexBufferLayout(vlayout === LAYOUT_SKINNED ? 'skinned' : 'static')],
      ...(extended ? { constants: { VERTEX_COLOR: colors } } : {}),
    },
    fragment: {
      module,
      entryPoint: alpha === ALPHA_BLEND ? 'fs_blend' : alpha === ALPHA_MASK ? 'fs_mask' : 'fs_opaque',
      constants: placed || extended || specular
        ? { ...maps, ...placements, ...(extended ? { UNLIT: unlit ? 1 : 0 } : {}), ...specularMaps }
        : maps,
      targets: [{ format: fp.colorFormat, blend: alpha === ALPHA_BLEND ? PREMULTIPLIED : undefined }],
    },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: doubleSided ? 'none' : 'back' },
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
    frameLayout, materialLayout, drawLayout, morphDrawLayout: null, morphLayout: null, morphVariants: null,
    pipelines: new Array<GPURenderPipeline>(PIPELINE_VARIANTS),
    colorFormat, sampleCount, module, layout, cache,
  };
  const initial: number[] = [];
  for (let base = 0; base < BASE_VARIANTS; base++) initial.push(TEX_DEFAULT * BASE_VARIANTS + base);
  return { forward, ready: ensureForwardVariants(forward, initial) };
}
