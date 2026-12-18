// Loaded only when a scene requests a screen hook. A hook without depth is composed into the output pass. One that
// reads depth runs as a pass of its own before the temporal resolve (screen-depth-pass.ts, loaded here only for such a
// hook), and the output pass draws with the engine's pipeline, running no stage of it.
import outputWgsl, { OUTPUT_TRANSPARENT_WGSL } from '../../shaders/output.wgsl.ts';
import { bindGroupLayout, issueChecked, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBufferWithData } from '../gpu/resources-webgpu.ts';
import type { OutputPass, ScreenOutput } from './output-pass.ts';
import type { PostChain } from './post-chain.ts';
import { initDepthResolve } from './post-depth-pass.ts';
import type { ScreenDepthPass } from './screen-depth-pass.ts';
import { composeScreenHook, type ScreenParamValues } from './screen-hooks.ts';

/** A scene's screen hook: in the output pass, or (a hook that reads depth) its own pass with the engine's output. */
export interface SceneScreen extends ScreenOutput {
  readonly depthPass: ScreenDepthPass | null;
}

/**
 * Prepare the hooked pipeline at scene load, for a scene of colour format `format`. Wait for the caller's ownership
 * check before allocating the scene buffer.
 */
export async function screenOutputPipeline(
  cache: PipelineCache, pass: OutputPass, values: ScreenParamValues, post: PostChain, samples: number, format: GPUTextureFormat,
): Promise<(mem: GpuMemory) => SceneScreen> {
  const { device } = cache, { def } = values;
  if (def.depth && samples > 1 && post.depth === null) post.depth = await initDepthResolve(cache);
  if (def.depth) {
    const { screenDepthPipeline } = await import('./screen-depth-pass.ts');
    const make = await issueChecked(cache, () => screenDepthPipeline(cache, def, format, pass.transparent));
    return (mem) => {
      const buffer = def.blocks === 0 ? null : createBufferWithData(device, mem, 'screen.params', values.data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      values.dirty = false;
      return { pipeline: pass.pipeline, values, buffer, group: null, depthPass: make(mem, pass.frameBuffer, buffer) };
    };
  }
  const variant = pass.transparent ? '.transparent' : '';
  const module = shaderModule(cache, `output.screen.${def.name}${variant}`, composeScreenHook(pass.transparent ? OUTPUT_TRANSPARENT_WGSL : outputWgsl, def));
  const entries: GPUBindGroupLayoutEntry[] = [];
  if (def.blocks) entries.push({ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } });
  const key = `output.screen${def.blocks ? '.params' : ''}`;
  const layout = entries.length === 0 ? null : bindGroupLayout(cache, key, entries);
  const pipeline = await renderPipeline(cache, `output.screen.${def.name}${variant}.${pass.canvasFormat}`, {
    layout: layout === null ? pipelineLayout(cache, 'output', [pass.layout]) : pipelineLayout(cache, key, [pass.layout, layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_output', targets: [{ format: pass.canvasFormat }] },
    primitive: { topology: 'triangle-list' },
  });
  return (mem: GpuMemory): SceneScreen => {
    const buffer = def.blocks === 0 ? null : createBufferWithData(device, mem, 'screen.params', values.data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    values.dirty = false;
    const params = layout && buffer ? device.createBindGroup({ label: `screen.${def.name}`, layout, entries: [{ binding: 0, resource: { buffer } }] }) : null;
    return { pipeline, values, buffer, group: params, depthPass: null };
  };
}
