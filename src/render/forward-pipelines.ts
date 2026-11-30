// The closed set of forward pipelines: {static, skinned} × {opaque, mask,
// blend} × {back-face culled, double-sided}. Cull mode is pipeline state in
// WebGPU, so double-sided doubles the variant list (12 pipelines, one shader
// module, one pipeline layout). All are created asynchronously at init.

import forwardWgsl from '../../shaders/forward.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { DRAW_GROUP, FRAME_GROUP, MATERIAL_GROUP, layoutEntries } from './bindings.ts';
import { vertexBufferLayout } from './vertex-layout.ts';
import { ALPHA_BLEND, ALPHA_MASK } from './materials.ts';
import { LAYOUT_SKINNED } from './meshes.ts';

export const DEPTH_FORMAT: GPUTextureFormat = 'depth32float';
export const PIPELINE_VARIANTS = 12;

/** layout (0 static, 1 skinned) × alpha (ALPHA_*) × cull (0 back, 1 none). */
export function pipelineVariant(layout: number, alpha: number, doubleSided: number): number {
  return layout * 6 + alpha * 2 + doubleSided;
}

export interface ForwardPipelines {
  readonly frameLayout: GPUBindGroupLayout;
  readonly materialLayout: GPUBindGroupLayout;
  readonly drawLayout: GPUBindGroupLayout;
  readonly pipelines: GPURenderPipeline[];
  readonly colorFormat: GPUTextureFormat;
  readonly sampleCount: number;
}

export async function createForwardPipelines(
  cache: PipelineCache, colorFormat: GPUTextureFormat, sampleCount: number,
): Promise<ForwardPipelines> {
  const module = await shaderModule(cache, 'forward', forwardWgsl);
  const frameLayout = bindGroupLayout(cache, 'forward.frame', layoutEntries(FRAME_GROUP));
  const materialLayout = bindGroupLayout(cache, 'forward.material', layoutEntries(MATERIAL_GROUP));
  const drawLayout = bindGroupLayout(cache, 'forward.draw', layoutEntries(DRAW_GROUP));
  const layout = pipelineLayout(cache, 'forward', [frameLayout, materialLayout, drawLayout]);
  const premultiplied: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  };
  const jobs: Promise<GPURenderPipeline>[] = [];
  for (let variant = 0; variant < PIPELINE_VARIANTS; variant++) {
    const vlayout = (variant / 6) | 0;
    const alpha = ((variant % 6) / 2) | 0;
    const doubleSided = variant & 1;
    const name = `forward.${vlayout === LAYOUT_SKINNED ? 'skinned' : 'static'}.${['opaque', 'mask', 'blend'][alpha]}.${doubleSided ? 'double' : 'back'}.${colorFormat}.x${sampleCount}`;
    jobs.push(renderPipeline(cache, name, {
      layout,
      vertex: {
        module,
        entryPoint: vlayout === LAYOUT_SKINNED ? 'vs_skinned' : 'vs_static',
        buffers: [vertexBufferLayout(vlayout === LAYOUT_SKINNED ? 'skinned' : 'static')],
      },
      fragment: {
        module,
        entryPoint: alpha === ALPHA_BLEND ? 'fs_blend' : alpha === ALPHA_MASK ? 'fs_mask' : 'fs_opaque',
        targets: [{ format: colorFormat, blend: alpha === ALPHA_BLEND ? premultiplied : undefined }],
      },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: doubleSided ? 'none' : 'back' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: alpha !== ALPHA_BLEND, depthCompare: 'greater-equal' },
      multisample: { count: sampleCount },
    }));
  }
  const pipelines = await Promise.all(jobs);
  return { frameLayout, materialLayout, drawLayout, pipelines, colorFormat, sampleCount };
}
