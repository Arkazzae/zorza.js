// Depth-only pipelines for shadow maps, created with the forward pipelines at
// load (through the same cache) when the tier has shadows:
//   depth[variant]  indexed like the forward pipelines (forward-pipelines.ts:
//                   index × 12 + base variant; the feature word matters here
//                   only through its morph bit), so
//                   the static chunks' forward draw lists and the dynamic state
//                   order are replayed unchanged. Every
//                   variant draws both faces (thin single-sided geometry must
//                   still cast) with a slope-scaled bias that pushes occluder
//                   depth away from the light (negative under reverse-Z).
//                   Opaque variants are vertex-only; mask variants alpha-test.
//                   Blend variants are never used (blended surfaces do not cast).
//   clear           a tile back to depth 0 (reverse-Z far) under a viewport.

import { shadowDepthMorphWgsl, shadowDepthWgsl, shadowTileWgsl } from '../../shaders/shadow.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { vertexBufferLayout } from './vertex-layout.ts';
import { ALPHA_MASK } from './materials.ts';
import { LAYOUT_SKINNED } from './meshes.ts';
import { FEATURE_MORPH } from './materials.ts';
import {
  BASE_VARIANTS, baseVariant, DEPTH_FORMAT, ensureMorphLayouts, FEATURE_INDEX_FIRST, PIPELINE_VARIANTS, VARIANT_SLOTS, type ForwardPipelines,
} from './forward-pipelines.ts';

const VERTEX = 1;

/**
 * Caster-side bias. Slope scale in units of the primitive's depth slope per
 * texel; with a 5×5 PCF kernel the receiver also compares against texels up
 * to 2.5 texels away, which the receiver offsets (shadowParams) cover.
 */
export const SHADOW_SLOPE_BIAS = -1.5;
export const SHADOW_CONSTANT_BIAS = 0;

export interface ShadowPipelines {
  /** Group 0 of the depth pipelines: one uniform view matrix. */
  readonly viewLayout: GPUBindGroupLayout;
  /**
   * Indexed by forward variant (VARIANT_SLOTS entries): the variants of words that are their own index from the
   * start, those of words the engine's table gives an index to by fillShadowDepth.
   */
  readonly depth: GPURenderPipeline[];
  /** The depth pipelines by base variant (12; four distinct). */
  readonly byBase: readonly GPURenderPipeline[];
  /** Feature indices from FEATURE_INDEX_FIRST whose depth pipelines are set (fillShadowDepth). */
  filled: number;
  readonly clear: GPURenderPipeline;
  readonly cache: PipelineCache;
  readonly forward: ForwardPipelines;
  /** Settles when the four morph depth pipelines exist; null until a scene with morph targets asks. */
  morphReady: Promise<void> | null;
  /** The morph depth pipelines by base variant (12), once morphReady has settled. */
  readonly morphDepth: GPURenderPipeline[];
}

const DEPTH_STATE: GPUDepthStencilState = {
  format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'greater-equal',
  depthBias: SHADOW_CONSTANT_BIAS, depthBiasSlopeScale: SHADOW_SLOPE_BIAS, depthBiasClamp: 0,
};

/**
 * The depth pipeline of every variant in [from, to): four distinct ones, {static, skinned} × {opaque, mask}, from
 * `module` (entry points named with `suffix`) under `layout`.
 */
function depthJobs(
  cache: PipelineCache, module: GPUShaderModule, layout: GPUPipelineLayout, suffix: string, from: number, to: number,
): Promise<GPURenderPipeline>[] {
  const distinct = new Map<string, Promise<GPURenderPipeline>>();
  const jobs: Promise<GPURenderPipeline>[] = [];
  for (let variant = from; variant < to; variant++) {
    const base = baseVariant(variant);
    const vlayout = (base / 6) | 0;
    const alpha = ((base % 6) / 2) | 0;
    const skinned = vlayout === LAYOUT_SKINNED;
    const mask = alpha === ALPHA_MASK;
    const name = `shadow.depth.${skinned ? 'skinned' : 'static'}.${mask ? 'mask' : 'opaque'}${suffix ? `.${suffix}` : ''}`;
    let job = distinct.get(name);
    if (!job) {
      job = renderPipeline(cache, name, {
        layout,
        vertex: {
          module, entryPoint: (skinned ? 'vs_depth_skinned' : 'vs_depth_static') + (suffix ? `_${suffix}` : ''),
          buffers: [vertexBufferLayout(skinned ? 'skinned' : 'static')],
        },
        fragment: mask ? { module, entryPoint: 'fs_depth_mask', targets: [] } : undefined,
        primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
        depthStencil: DEPTH_STATE,
      });
      distinct.set(name, job);
    }
    jobs.push(job);
  }
  return jobs;
}

export async function createShadowPipelines(cache: PipelineCache, forward: ForwardPipelines): Promise<ShadowPipelines> {
  const depthModule = shaderModule(cache, 'shadow.depth', shadowDepthWgsl);
  const tileModule = shaderModule(cache, 'shadow.tile', shadowTileWgsl);
  const viewLayout = bindGroupLayout(cache, 'shadow.view', [{ binding: 0, visibility: VERTEX, buffer: { type: 'uniform' } }]);
  const layout = pipelineLayout(cache, 'shadow.depth', [viewLayout, forward.materialLayout, forward.drawLayout]);
  // Four distinct pipelines: {static, skinned} × {opaque, mask}; variants map onto them through their base variant, so
  // the table is built from the 12 base variants and spread over every variant number, not by walking all of them.
  // Variants of words with an index from the engine's table get theirs from fillShadowDepth (and those of meshes with
  // morph targets from ensureShadowMorph's pipelines), once a scene has such a word.
  const jobs = depthJobs(cache, depthModule, layout, '', 0, BASE_VARIANTS);
  const tileState: GPUDepthStencilState = { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'always' };
  const [clear, ...byBase] = await Promise.all([
    renderPipeline(cache, 'shadow.clear', {
      layout: pipelineLayout(cache, 'shadow.clear', []),
      vertex: { module: tileModule, entryPoint: 'vs_tile' },
      primitive: { topology: 'triangle-list' },
      depthStencil: tileState,
    }),
    ...jobs,
  ]);
  // Every 16-bit variant number from the start, as the forward array; the custom range stays empty.
  const depth = new Array<GPURenderPipeline>(VARIANT_SLOTS);
  for (let variant = 0; variant < PIPELINE_VARIANTS; variant++) depth[variant] = byBase[baseVariant(variant)];
  return { viewLayout, depth, byBase, filled: FEATURE_INDEX_FIRST, clear, cache, forward, morphReady: null, morphDepth: [] };
}

/**
 * The depth pipelines of the variants of meshes with morph targets (4 more: shadows/morph module, the forward
 * morph draw group), made once by the first scene with such a mesh, while it loads.
 */
export function ensureShadowMorph(sp: ShadowPipelines): Promise<void> {
  if (sp.morphReady === null) {
    const module = shaderModule(sp.cache, 'shadow.depth.morph', shadowDepthMorphWgsl);
    const drawLayout = ensureMorphLayouts(sp.forward);
    const layout = pipelineLayout(sp.cache, 'shadow.depth.morph', [sp.viewLayout, sp.forward.materialLayout, drawLayout]);
    // One per base variant; four distinct pipelines.
    const jobs = depthJobs(sp.cache, module, layout, 'morph', 0, BASE_VARIANTS);
    sp.morphReady = Promise.all(jobs).then(pipelines => { for (let b = 0; b < BASE_VARIANTS; b++) sp.morphDepth[b] = pipelines[b]; });
  }
  return sp.morphReady;
}

/**
 * Points the variants of every word the engine's table has given an index since the last call (forward-pipelines.ts
 * featureIndex) at their depth pipelines, so the shadow views replay the forward lists' draws of them: those of meshes
 * with morph targets at the morph depth pipelines, which a scene with such a mesh has awaited (ensureShadowMorph)
 * before it calls this. Load time.
 */
export function fillShadowDepth(sp: ShadowPipelines): void {
  const table = sp.forward.features;
  for (; sp.filled < table.next; sp.filled++) {
    const morph = (table.words[sp.filled] & FEATURE_MORPH) !== 0;
    if (morph && sp.morphDepth.length === 0) return;
    const source = morph ? sp.morphDepth : sp.byBase;
    for (let b = 0; b < BASE_VARIANTS; b++) sp.depth[sp.filled * BASE_VARIANTS + b] = source[b];
  }
}
