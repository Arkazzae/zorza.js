// Loaded only when a scene requests a screen hook. A scene can render through multiple canvas
// views, so each depth texture has its own cached group. Resizing or dropping a view releases its key.
import outputWgsl, { OUTPUT_TRANSPARENT_WGSL } from '../../shaders/output.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBufferWithData } from '../gpu/resources-webgpu.ts';
import type { OutputPass, ScreenOutput } from './output-pass.ts';
import type { PostChain } from './post-chain.ts';
import { initDepthResolve } from './post-depth-pass.ts';
import { composeScreenHook, type ScreenParamValues } from './screen-hooks.ts';

/** Prepare the hooked pipeline at scene load. Wait for the caller's ownership check before allocating the scene buffer. */
export async function screenOutputPipeline(cache: PipelineCache, pass: OutputPass, values: ScreenParamValues, post: PostChain, samples: number) {
  const { device } = cache, { def } = values;
  if (def.depth && samples > 1 && post.depth === null) post.depth = await initDepthResolve(cache);
  const variant = pass.transparent ? '.transparent' : '';
  const module = shaderModule(cache, `output.screen.${def.name}${variant}`, composeScreenHook(pass.transparent ? OUTPUT_TRANSPARENT_WGSL : outputWgsl, def));
  const entries: GPUBindGroupLayoutEntry[] = [];
  if (def.blocks) entries.push({ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } });
  if (def.depth) entries.push({ binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } });
  const key = `output.screen${def.blocks ? '.params' : ''}${def.depth ? '.depth' : ''}`;
  const layout = entries.length === 0 ? null : bindGroupLayout(cache, key, entries);
  const pipeline = await renderPipeline(cache, `output.screen.${def.name}${variant}.${pass.canvasFormat}`, {
    layout: layout === null ? pipelineLayout(cache, 'output', [pass.layout]) : pipelineLayout(cache, key, [pass.layout, layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_output', targets: [{ format: pass.canvasFormat }] },
    primitive: { topology: 'triangle-list' },
  });
  return (mem: GpuMemory): ScreenOutput => {
    const buffer = def.blocks === 0 ? null : createBufferWithData(device, mem, 'screen.params', values.data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    values.dirty = false;
    const groups = def.depth ? new WeakMap<GPUTextureView, GPUBindGroup>() : null;
    const bind = (view?: GPUTextureView) => {
      const entries: GPUBindGroupEntry[] = [];
      if (buffer) entries.push({ binding: 0, resource: { buffer } });
      if (view) entries.push({ binding: 1, resource: view });
      return device.createBindGroup({ label: `screen.${def.name}`, layout: layout!, entries });
    };
    const params = !def.depth && layout ? bind() : null;
    function group(view: GPUTextureView | null): GPUBindGroup | null {
      if (!groups) return params;
      let g = groups.get(view!);
      if (!g) groups.set(view!, g = bind(view!));
      return g;
    }
    return { pipeline, values, buffer, group };
  };
}
