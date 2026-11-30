// The closed set of forward pipelines: {static, skinned} × {opaque, mask,
// blend} × {back-face culled, double-sided} × material texture set. Cull mode
// is pipeline state in WebGPU, so double-sided doubles the base list (12
// variants); the texture set (which of the base colour, normal, ORM and
// emissive slots hold a texture) specialises the fragment stage through
// pipeline-overridable constants, so a slot without a texture is never
// sampled. One shader module and one pipeline layout serve every variant.
//
// The engine compiles the 12 base variants of the common glTF texture set
// (base colour, normal, ORM) when it starts, overlapping device setup and
// downloads; a scene compiles the variants its materials need when it is
// created (ensureForwardVariants), before its first frame. All creation is
// asynchronous.

import forwardWgsl from '../../shaders/forward.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { DRAW_GROUP, FRAME_GROUP, MATERIAL_GROUP, layoutEntries } from './bindings.ts';
import { vertexBufferLayout } from './vertex-layout.ts';
import { ALPHA_BLEND, ALPHA_MASK, TEX_ALL, TEX_BASE, TEX_EMISSIVE, TEX_NORMAL, TEX_ORM } from './materials.ts';
import { LAYOUT_SKINNED } from './meshes.ts';

export const DEPTH_FORMAT: GPUTextureFormat = 'depth32float';

/** Texture set compiled with the engine (the common glTF PBR set). */
export const TEX_DEFAULT = TEX_BASE | TEX_NORMAL | TEX_ORM;
/** layout × alpha × cull. */
export const BASE_VARIANTS = 12;
/** Base variants × 16 texture sets. */
export const PIPELINE_VARIANTS = BASE_VARIANTS * 16;

/** layout (0 static, 1 skinned) × alpha (ALPHA_*) × cull (0 back, 1 none) × texture set (TEX_* bits). */
export function pipelineVariant(layout: number, alpha: number, doubleSided: number, textures = TEX_ALL): number {
  return textures * BASE_VARIANTS + layout * 6 + alpha * 2 + doubleSided;
}

/** The layout × alpha × cull part of a variant (what the depth-only shadow pipelines depend on). */
export function baseVariant(variant: number): number {
  return variant % BASE_VARIANTS;
}

export function variantTextures(variant: number): number {
  return (variant / BASE_VARIANTS) | 0;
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
  const base = baseVariant(variant), textures = variantTextures(variant);
  const vlayout = (base / 6) | 0;
  const alpha = ((base % 6) / 2) | 0;
  const doubleSided = base & 1;
  // Texture set ALL keeps the names the base variants always had.
  const name = `forward.${vlayout === LAYOUT_SKINNED ? 'skinned' : 'static'}.${['opaque', 'mask', 'blend'][alpha]}.${doubleSided ? 'double' : 'back'}.${fp.colorFormat}.x${fp.sampleCount}${textures === TEX_ALL ? '' : `.t${textures}`}`;
  return renderPipeline(fp.cache, name, {
    layout: fp.layout,
    vertex: {
      module: fp.module,
      entryPoint: vlayout === LAYOUT_SKINNED ? 'vs_skinned' : 'vs_static',
      buffers: [vertexBufferLayout(vlayout === LAYOUT_SKINNED ? 'skinned' : 'static')],
    },
    fragment: {
      module: fp.module,
      entryPoint: alpha === ALPHA_BLEND ? 'fs_blend' : alpha === ALPHA_MASK ? 'fs_mask' : 'fs_opaque',
      constants: {
        MAP_BASE: textures & TEX_BASE ? 1 : 0, MAP_NORMAL: textures & TEX_NORMAL ? 1 : 0,
        MAP_ORM: textures & TEX_ORM ? 1 : 0, MAP_EMISSIVE: textures & TEX_EMISSIVE ? 1 : 0,
      },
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
