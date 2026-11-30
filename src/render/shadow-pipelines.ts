// Depth-only pipelines for shadow maps, created with the forward pipelines at
// load (through the same cache) when the tier has shadows:
//   depth[variant]  indexed like the forward pipelines (forward-pipelines.ts
//                   pipelineVariant; the texture set does not matter here), so
//                   the static chunks' forward draw lists and the dynamic state
//                   order are replayed unchanged. Every
//                   variant draws both faces (thin single-sided geometry must
//                   still cast) with a slope-scaled bias that pushes occluder
//                   depth away from the light (negative under reverse-Z).
//                   Opaque variants are vertex-only; mask variants alpha-test.
//                   Blend variants are never used (blended surfaces do not cast).
//   clear           a tile back to depth 0 (reverse-Z far) under a viewport.

import { shadowDepthWgsl, shadowTileWgsl } from '../../shaders/shadow.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { vertexBufferLayout } from './vertex-layout.ts';
import { ALPHA_MASK } from './materials.ts';
import { LAYOUT_SKINNED } from './meshes.ts';
import { baseVariant, DEPTH_FORMAT, PIPELINE_VARIANTS, type ForwardPipelines } from './forward-pipelines.ts';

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
  readonly depth: GPURenderPipeline[];
  readonly clear: GPURenderPipeline;
}

export async function createShadowPipelines(cache: PipelineCache, forward: ForwardPipelines): Promise<ShadowPipelines> {
  const [depthModule, tileModule] = await Promise.all([
    shaderModule(cache, 'shadow.depth', shadowDepthWgsl),
    shaderModule(cache, 'shadow.tile', shadowTileWgsl),
  ]);
  const viewLayout = bindGroupLayout(cache, 'shadow.view', [{ binding: 0, visibility: VERTEX, buffer: { type: 'uniform' } }]);
  const layout = pipelineLayout(cache, 'shadow.depth', [viewLayout, forward.materialLayout, forward.drawLayout]);
  const depthState: GPUDepthStencilState = {
    format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'greater-equal',
    depthBias: SHADOW_CONSTANT_BIAS, depthBiasSlopeScale: SHADOW_SLOPE_BIAS, depthBiasClamp: 0,
  };
  // Four distinct pipelines: {static, skinned} × {opaque, mask}; variants map onto them.
  const distinct = new Map<string, Promise<GPURenderPipeline>>();
  const jobs: Promise<GPURenderPipeline>[] = [];
  for (let variant = 0; variant < PIPELINE_VARIANTS; variant++) {
    const base = baseVariant(variant);
    const vlayout = (base / 6) | 0;
    const alpha = ((base % 6) / 2) | 0;
    const skinned = vlayout === LAYOUT_SKINNED;
    const mask = alpha === ALPHA_MASK;
    const name = `shadow.depth.${skinned ? 'skinned' : 'static'}.${mask ? 'mask' : 'opaque'}`;
    let job = distinct.get(name);
    if (!job) {
      job = renderPipeline(cache, name, {
        layout,
        vertex: { module: depthModule, entryPoint: skinned ? 'vs_depth_skinned' : 'vs_depth_static', buffers: [vertexBufferLayout(skinned ? 'skinned' : 'static')] },
        fragment: mask ? { module: depthModule, entryPoint: 'fs_depth_mask', targets: [] } : undefined,
        primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
        depthStencil: depthState,
      });
      distinct.set(name, job);
    }
    jobs.push(job);
  }
  const tileState: GPUDepthStencilState = { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'always' };
  const [clear, ...depth] = await Promise.all([
    renderPipeline(cache, 'shadow.clear', {
      layout: pipelineLayout(cache, 'shadow.clear', []),
      vertex: { module: tileModule, entryPoint: 'vs_tile' },
      primitive: { topology: 'triangle-list' },
      depthStencil: tileState,
    }),
    ...jobs,
  ]);
  return { viewLayout, depth, clear };
}
