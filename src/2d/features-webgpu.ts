// The WebGPU side of a scene's features (scene-features.ts), loaded by variants-webgpu.ts with the first scene that
// declares one: pipelines of quads that read one of up to 16 textures by their slot, the upload of the slot words, and
// the bind group of each batch's textures, kept per scene and reused while a batch binds the same views.

import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { quadDescriptor } from './quad.ts';
import { batchShader } from './features-webgpu-shaders.ts';
import { BATCH_TEXTURES } from './scene-features.ts';
import type { DrawScene } from './scene.ts';
import type { GpuBase2D, GpuTextureRecord } from './webgpu.ts';

export interface PipelinePair2D { canvas: GPURenderPipeline; target: GPURenderPipeline | null; bloom: GPURenderPipeline | null }

/** What variants-webgpu.ts lends: its device objects, and its compile of one pipeline for every declared output. */
export interface GpuFeatureContext2D {
  readonly base: GpuBase2D;
  readonly cache: PipelineCache;
  compile(key: string, make: (output: GPUTextureFormat) => Promise<GPURenderPipeline>, store: (pair: PipelinePair2D) => void,
    waits: Promise<void>[]): void;
  blend(mode: number): GPUBlendState;
  readonly emissionBuffer: GPUVertexBufferLayout;
}

const itemBuffer: GPUVertexBufferLayout = {
  arrayStride: 4, stepMode: 'instance', attributes: [{ shaderLocation: 5, format: 'uint32', offset: 0 }],
};

/** A set of views bound together, and their bind group. */
interface BoundViews { readonly views: GPUTextureView[]; group: GPUBindGroup }
export type GpuFeatures2D = ReturnType<typeof createGpuFeatures2D>;

export function createGpuFeatures2D({ base, cache, compile, blend, emissionBuffer }: GpuFeatureContext2D) {
  const device = base.gpu.device, queue = device.queue;
  const layoutEntries: GPUBindGroupLayoutEntry[] = [], entries: GPUBindGroupEntry[] = [];
  for (let binding = 0; binding < BATCH_TEXTURES; binding++) {
    layoutEntries.push({ binding, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } });
    entries.push({ binding, resource: null! });
  }
  const layout = bindGroupLayout(cache, '2d batch textures', layoutEntries);
  const batchLayout = pipelineLayout(cache, '2d batch pipeline', [base.quads.frameLayout, layout]);
  const descriptor: GPUBindGroupDescriptor = { label: '2d batch textures', layout, entries };
  /** Batched quads by blend code, plus 3 with emission. */
  const batched: PipelinePair2D[] = [];

  function make(output: GPUTextureFormat, mode: number, emission: boolean): Promise<GPURenderPipeline> {
    const module = shaderModule(cache, `2d batched${emission ? ' emissive' : ''} quads`, batchShader(emission, base.options.transparent));
    const desc = quadDescriptor(module, batchLayout, output, blend(mode), emission ? emissionBuffer : undefined);
    desc.vertex.buffers = [...desc.vertex.buffers!, itemBuffer];
    return renderPipeline(cache, `2d batched quads ${output} blend ${mode}${emission ? ' emissive' : ''}`, desc);
  }

  return {
    batched,
    /** Starts the batched variants of a scene's blend modes (in variants-webgpu.ts prepareStyles). */
    prepare(blends: number, emission: boolean, waits: Promise<void>[]): void {
      for (let mode = 0; mode < 3; mode++) {
        const index = mode + (emission ? 3 : 0);
        if ((blends & (1 << mode)) === 0 || batched[index]) continue;
        compile(`batch ${index}`, output => make(output, mode, emission), pair => { batched[index] = pair; }, waits);
      }
    },
    /** Uploads the slot words of the quads the scene just gathered; returns the bytes. */
    upload(scene: DrawScene<GpuTextureRecord, GPUBuffer>): number {
      const features = scene.features!, bytes = scene.uploadCount * 4, start = scene.firstUpload * 4;
      if (features.reuseSlots) return 0;
      if (bytes) queue.writeBuffer(features.itemBuffer, start, features.items.buffer, start, bytes);
      return bytes;
    },
    /** The bind group of a batch's textures: one the scene made before for the same views, or a new one it keeps. */
    group(scene: DrawScene<GpuTextureRecord, GPUBuffer>, batch: number): GPUBindGroup {
      const features = scene.features!, bound = (features.gpu ??= []) as (BoundViews | undefined)[];
      const textures = features.slotTextures, count = features.slotCounts[batch], first = scene.batchStart[batch];
      // One slot per live draw. A fixed-size FIFO would miss on every draw as soon as the scene outgrew it.
      if (bound.length > scene.batchCount) bound.length = scene.batchCount;
      const spare = textures[first]!.view;
      const kept = bound[batch] ??= { views: Array<GPUTextureView>(BATCH_TEXTURES), group: null! };
      let changed = false;
      for (let k = 0; k < BATCH_TEXTURES; k++) {
        const view = k < count ? textures[first + k]!.view : spare;
        if (kept.views[k] !== view) changed = true;
        entries[k].resource = kept.views[k] = view;
      }
      if (changed) {
        try {
          kept.group = device.createBindGroup(descriptor);
        } catch (error) {
          // The cached views already describe the new batch. Never reuse its old bindings on retry.
          bound[batch] = undefined;
          throw error;
        }
      }
      return kept.group;
    },
  };
}
