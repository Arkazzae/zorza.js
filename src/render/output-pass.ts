// Output pass: grades the resolved HDR scene colour to the canvas in one
// full-screen triangle (shaders/output.wgsl.ts). Its bind group holds every
// post input; it is rebuilt only when one of them is (re)allocated: resize,
// an effect switched on for the first time, or a new LUT size.

import outputWgsl, { OUTPUT_TRANSPARENT_WGSL } from '../../shaders/output.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { layoutEntries } from './bindings.ts';
import { OUTPUT_GROUP } from './output-bindings.ts';
import { SCREEN_PARAMS_GROUP } from './hook-core.ts';
import { hookTools } from './hook-tools.ts';
import type { ScreenHookDef } from './screen-hooks.ts';
import type { RenderTargets } from './targets.ts';

export interface OutputPass {
  readonly pipeline: GPURenderPipeline;
  readonly layout: GPUBindGroupLayout;
  readonly canvasFormat: GPUTextureFormat;
  readonly transparent: boolean;
  readonly sampler: GPUSampler;
  readonly frameBuffer: GPUBuffer;
  bindGroup: GPUBindGroup | null;
  readonly color: GPURenderPassColorAttachment;
  readonly desc: GPURenderPassDescriptor;
}

/** The post resources the output pass reads (dummies when an effect has never run). */
export interface OutputInputs {
  readonly postBuffer: GPUBuffer;
  readonly bloomView: GPUTextureView;
  readonly lutView: GPUTextureView;
  readonly dofView: GPUTextureView;
  readonly exposureState: GPUBuffer;
}

export async function initOutputPass(
  cache: PipelineCache, canvasFormat: GPUTextureFormat, frameBuffer: GPUBuffer,
  timestampWrites: GPURenderPassTimestampWrites | undefined, transparent = false,
): Promise<OutputPass> {
  const device = cache.device;
  // A transparent canvas's variant writes premultiplied colour and the scene's coverage (OUTPUT_TRANSPARENT_WGSL).
  const module = transparent ? shaderModule(cache, 'output.transparent', OUTPUT_TRANSPARENT_WGSL) : shaderModule(cache, 'output', outputWgsl);
  const layout = bindGroupLayout(cache, 'output.group0', layoutEntries(OUTPUT_GROUP));
  const pipeline = await renderPipeline(cache, `output${transparent ? '.transparent' : ''}.${canvasFormat}`, {
    layout: pipelineLayout(cache, 'output', [layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_output', targets: [{ format: canvasFormat }] },
    primitive: { topology: 'triangle-list' },
  });
  const color: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 },
  };
  const desc: GPURenderPassDescriptor = { label: 'output', colorAttachments: [color] };
  if (timestampWrites) desc.timestampWrites = timestampWrites;
  return {
    pipeline, layout, canvasFormat, transparent, frameBuffer, bindGroup: null, color, desc,
    sampler: device.createSampler({ label: 'output', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' }),
  };
}

/** `scene` replaces the scene colour as what the pass reads (a test view of opaqueColor, forward-pass.ts). */
export function resizeOutputPass(device: GPUDevice, pass: OutputPass, t: RenderTargets, inputs: OutputInputs, scene: GPUTextureView | null = null): void {
  pass.bindGroup = device.createBindGroup({
    label: 'output', layout: pass.layout,
    entries: [
      { binding: 0, resource: { buffer: pass.frameBuffer } },
      { binding: 1, resource: scene ?? t.sceneView! },
      { binding: 2, resource: pass.sampler },
      { binding: 3, resource: inputs.bloomView },
      { binding: 4, resource: { buffer: inputs.postBuffer } },
      { binding: 5, resource: inputs.lutView },
      { binding: 6, resource: inputs.dofView },
      { binding: 7, resource: { buffer: inputs.exposureState } },
    ],
  });
}

/** A scene's screen hook in the output pass: its pipeline, and the bind group of its parameters (null without). */
export interface ScreenOutput {
  readonly pipeline: GPURenderPipeline;
  readonly params: GPUBindGroup | null;
}

/**
 * The output pipeline with screen hook `def` composed in (screen-hooks.ts), for the pass's canvas format and variant:
 * the engine's group 0 layout, and a group 1 of one uniform block when the hook has parameters. Made once per hook,
 * variant and format; the cache shares it among the scenes that enable the hook.
 */
export async function screenOutputPipeline(cache: PipelineCache, pass: OutputPass, def: ScreenHookDef): Promise<{ pipeline: GPURenderPipeline; paramsLayout: GPUBindGroupLayout | null }> {
  const variant = pass.transparent ? '.transparent' : '';
  const module = shaderModule(cache, `output.screen.${def.name}${variant}`, hookTools().screen.composeScreenHook(pass.transparent ? OUTPUT_TRANSPARENT_WGSL : outputWgsl, def));
  const paramsLayout = def.blocks === 0 ? null : bindGroupLayout(cache, 'output.screen.params', [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
  ]);
  const layouts = paramsLayout === null ? [pass.layout] : [pass.layout, paramsLayout];
  const pipeline = await renderPipeline(cache, `output.screen.${def.name}${variant}.${pass.canvasFormat}`, {
    layout: pipelineLayout(cache, paramsLayout === null ? 'output' : 'output.screen', layouts),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_output', targets: [{ format: pass.canvasFormat }] },
    primitive: { topology: 'triangle-list' },
  });
  return { pipeline, paramsLayout };
}

/** Where a camera view's output goes on the canvas (renderer.ts ViewDestination). */
export interface OutputRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Whether the pass clears the canvas (the frame's first canvas view) or loads it, keeping what lies outside. */
  readonly clear: boolean;
}

/**
 * `screen`: the scene's screen hook, which replaces the engine's pipeline for this frame (group 0 is the same).
 * `rect`: a camera view's rectangle, which the pass draws into alone (viewport and scissor); absent, the whole canvas.
 */
export function executeOutputPass(pass: OutputPass, encoder: GPUCommandEncoder, target: GPUTextureView, screen: ScreenOutput | null = null, rect?: OutputRect): void {
  pass.color.view = target;
  if (rect !== undefined) pass.color.loadOp = rect.clear ? 'clear' : 'load';
  const p = encoder.beginRenderPass(pass.desc);
  if (rect !== undefined) {
    p.setViewport(rect.x, rect.y, rect.width, rect.height, 0, 1);
    p.setScissorRect(rect.x, rect.y, rect.width, rect.height);
  }
  p.setPipeline(screen === null ? pass.pipeline : screen.pipeline);
  p.setBindGroup(0, pass.bindGroup!);
  if (screen !== null && screen.params !== null) p.setBindGroup(SCREEN_PARAMS_GROUP, screen.params);
  p.draw(3);
  p.end();
}
