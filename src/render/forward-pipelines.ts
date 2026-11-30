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
// VERTEX_COLOR.
//
// The engine compiles the 12 base variants of the common glTF texture set
// (base colour, normal, ORM) when it starts, overlapping device setup and
// downloads; a scene compiles the variants its materials need when it is
// created (ensureForwardVariants), before its first frame. All creation is
// asynchronous.

import forwardWgsl, { forwardExtendedWgsl, forwardPlacedWgsl } from '../../shaders/forward.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { DRAW_GROUP, FRAME_GROUP, MATERIAL_GROUP, layoutEntries } from './bindings.ts';
import { vertexBufferLayout } from './vertex-layout.ts';
import {
  ALPHA_BLEND, ALPHA_MASK, TEXTURE_SETS, TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM, UNLIT, UVX_ALL, UVX_EMISSIVE, UVX_NORMAL,
  UVX_ORM,
} from './materials.ts';
import { LAYOUT_SKINNED } from './meshes.ts';

export const DEPTH_FORMAT: GPUTextureFormat = 'depth32float';

/** Texture set compiled with the engine (the common glTF PBR set). */
export const TEX_DEFAULT = TEX_BASE | TEX_NORMAL | TEX_ORM;
/** layout × alpha × cull. */
export const BASE_VARIANTS = 12;
/**
 * Base variants × texture sets (16 sets of textures × 8 sets of textures placed on their own × unlit) × vertex
 * colours or not.
 */
export const PIPELINE_VARIANTS = BASE_VARIANTS * TEXTURE_SETS * 2;

/**
 * layout (0 static, 1 skinned) × alpha (ALPHA_*) × cull (0 back, 1 none) × texture set (TEX_*, UVX_* and UNLIT bits,
 * materialTextures) × vertex colours (1 when the geometry's mesh has MeshDesc.vertexColors).
 */
export function pipelineVariant(layout: number, alpha: number, doubleSided: number, textures = TEX_ALL, colors = 0): number {
  return (colors * TEXTURE_SETS + textures) * BASE_VARIANTS + layout * 6 + alpha * 2 + doubleSided;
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
  return (variant / (BASE_VARIANTS * TEXTURE_SETS)) | 0;
}

export interface ForwardPipelines {
  readonly frameLayout: GPUBindGroupLayout;
  readonly materialLayout: GPUBindGroupLayout;
  readonly drawLayout: GPUBindGroupLayout;
  /** Indexed by pipelineVariant; only compiled variants are set. */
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

function compileVariant(fp: ForwardPipelines, variant: number): Promise<GPURenderPipeline> {
  const base = baseVariant(variant), set = variantTextures(variant), colors = variantColors(variant);
  const textures = set & TEX_ALL, placed = (set & UVX_ALL) !== 0, unlit = (set & UNLIT) !== 0;
  const extended = unlit || colors !== 0;
  // Only a material that places a texture on its own needs the module with the placement code, and only an
  // unlit material or a mesh with vertex colours the extended one.
  const module = extended
    ? shaderModule(fp.cache, placed ? 'forward.placed.extended' : 'forward.extended', forwardExtendedWgsl(placed))
    : placed ? shaderModule(fp.cache, 'forward.placed', forwardPlacedWgsl()) : fp.module;
  const maps = {
    MAP_BASE: textures & TEX_BASE ? 1 : 0, MAP_NORMAL: textures & TEX_NORMAL ? 1 : 0,
    MAP_ORM: textures & TEX_ORM ? 1 : 0, MAP_EMISSIVE: textures & TEX_EMISSIVE ? 1 : 0,
  };
  const vlayout = (base / 6) | 0;
  const alpha = ((base % 6) / 2) | 0;
  const doubleSided = base & 1;
  // Texture set ALL keeps the names the base variants always had.
  const name = `forward.${vlayout === LAYOUT_SKINNED ? 'skinned' : 'static'}.${['opaque', 'mask', 'blend'][alpha]}.${doubleSided ? 'double' : 'back'}.${fp.colorFormat}.x${fp.sampleCount}${set === TEX_ALL ? '' : `.t${set}`}${colors ? '.vc' : ''}`;
  // The placement and extended constants exist only in their modules; naming one the module lacks is an error.
  // Each is given to the stage that reads it: VERTEX_COLOR to the vertex stage, the others to the fragment stage.
  const placements = placed ? { UVX_NORMAL: set & UVX_NORMAL ? 1 : 0, UVX_ORM: set & UVX_ORM ? 1 : 0, UVX_EMISSIVE: set & UVX_EMISSIVE ? 1 : 0 } : {};
  return renderPipeline(fp.cache, name, {
    layout: fp.layout,
    vertex: {
      module,
      entryPoint: vlayout === LAYOUT_SKINNED ? 'vs_skinned' : 'vs_static',
      buffers: [vertexBufferLayout(vlayout === LAYOUT_SKINNED ? 'skinned' : 'static')],
      ...(extended ? { constants: { VERTEX_COLOR: colors } } : {}),
    },
    fragment: {
      module,
      entryPoint: alpha === ALPHA_BLEND ? 'fs_blend' : alpha === ALPHA_MASK ? 'fs_mask' : 'fs_opaque',
      constants: placed || extended ? { ...maps, ...placements, ...(extended ? { UNLIT: unlit ? 1 : 0 } : {}) } : maps,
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
    frameLayout, materialLayout, drawLayout, pipelines: new Array<GPURenderPipeline>(PIPELINE_VARIANTS),
    colorFormat, sampleCount, module, layout, cache,
  };
  const initial: number[] = [];
  for (let base = 0; base < BASE_VARIANTS; base++) initial.push(TEX_DEFAULT * BASE_VARIANTS + base);
  return { forward, ready: ensureForwardVariants(forward, initial) };
}
