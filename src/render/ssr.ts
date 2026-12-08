// Screen-space reflections pass (plan 0.6.0; the shaders: shaders/ssr.wgsl.ts, their CPU twin src/render/ssr-math.ts).
// A pure pass: the renderer's SSR forward variant writes target A (octahedral view normal, roughness, specular weight)
// and target B (the environment's specular term) beside the scene colour, and hands this pass those, the depth and the
// opaque colour capture each frame. The trace runs at the trace resolution (a quality control, full or half), the
// composite at full resolution into a copy of the scene colour in the scene's format, which the pass returns: with
// TAA on, that copy is what the resolve reads (SSR before the temporal resolve and tone mapping).
//
// Nothing exists until initSsrPass: a renderer with SSR off creates no pipeline and no texture. resizeSsrPass
// allocates at load or resize (and when the trace resolution changes), releaseSsrPass frees. Only the render rectangle
// is drawn (a scissor). Per frame nothing is allocated: the uniform is a preallocated array, and bind groups are made
// again only when an input view changes.

import ssrWgsl from '../../shaders/ssr.wgsl.ts';
import { fail } from '../core/assert.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createBuffer, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { SSR_PARAMS } from './ssr-math.ts';

const FRAGMENT = 2;
/** The trace target: the hit's colour and the confidence. */
export const SSR_TRACE_FORMAT: GPUTextureFormat = 'rgba16float';
/** Floats of the uniform: proj, invProj, rect, trace, traceSize. */
const PARAM_FLOATS = SSR_PARAMS.size >> 2;

/** The quality controls. */
export interface SsrQuality {
  /** Steps a ray takes at most (default 32). */
  readonly steps?: number;
  /** View-space length of the longest ray (default 20). */
  readonly maxDistance?: number;
  /** How far behind a surface a point still hits it, as a share of its distance (default 0.1). */
  readonly thickness?: number;
  /** Trace resolution: 1 (full) or 0.5 (half, default). */
  readonly resolution?: 1 | 0.5;
}

export interface SsrPass {
  readonly device: GPUDevice;
  readonly trace: GPURenderPipeline;
  readonly composite: GPURenderPipeline;
  readonly traceLayout: GPUBindGroupLayout;
  readonly compositeLayout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
  readonly params: GPUBuffer;
  readonly data: Float32Array;
  readonly sceneFormat: GPUTextureFormat;
  steps: number;
  maxDistance: number;
  thickness: number;
  resolution: 1 | 0.5;
  width: number;
  height: number;
  /** The trace target's size. */
  traceWidth: number;
  traceHeight: number;
  traceTexture: GPUTexture | null;
  traceView: GPUTextureView | null;
  output: GPUTexture | null;
  outputView: GPUTextureView | null;
  tracePass: GPURenderPassDescriptor | null;
  compositePass: GPURenderPassDescriptor | null;
  traceGroup: GPUBindGroup | null;
  compositeGroup: GPUBindGroup | null;
  bound: SsrInputs | null;
}

/** What a frame's reflections read. */
export interface SsrInputs {
  /** The scene colour the reflections are composited into (single-sample, the scene's format). */
  readonly scene: GPUTextureView;
  /** Scene depth, reverse-Z, single-sample (texture_depth_2d). */
  readonly depth: GPUTextureView;
  /** Target A (rgba8unorm): octahedral view normal xy, roughness, specular weight. */
  readonly surface: GPUTextureView;
  /** Target B (rgba16float): the environment's specular term the forward pass added. */
  readonly envSpecular: GPUTextureView;
  /** The opaque colour capture: what a hit shows. */
  readonly opaque: GPUTextureView;
  readonly renderWidth: number;
  readonly renderHeight: number;
  /** The projection as drawn (jittered with TAA on) and its inverse (16 floats each, column-major). */
  readonly proj: ArrayLike<number>;
  readonly invProj: ArrayLike<number>;
}

/** Creates the pipelines and the uniform (load time; SSR on). `sceneFormat`: the scene colour's (the output's). */
export async function initSsrPass(cache: PipelineCache, mem: GpuMemory, sceneFormat: GPUTextureFormat, quality: SsrQuality = {}): Promise<SsrPass> {
  const device = cache.device;
  const module = shaderModule(cache, 'post.ssr', ssrWgsl);
  const uniform: GPUBindGroupLayoutEntry = { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } };
  const sampler: GPUBindGroupLayoutEntry = { binding: 4, visibility: FRAGMENT, sampler: { type: 'filtering' } };
  const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: FRAGMENT, texture: { sampleType, viewDimension: '2d' } });
  const traceLayout = bindGroupLayout(cache, 'post.ssr.trace', [uniform, texture(1, 'depth'), texture(2, 'float'), texture(3, 'float'), sampler]);
  const compositeLayout = bindGroupLayout(cache, 'post.ssr.composite', [uniform, texture(1, 'depth'), texture(2, 'float'), sampler, texture(5, 'float'), texture(6, 'float'), texture(7, 'float')]);
  const make = (entry: string, layout: GPUBindGroupLayout, format: GPUTextureFormat): Promise<GPURenderPipeline> => renderPipeline(cache, `post.ssr.${entry}.${format}`, {
    layout: pipelineLayout(cache, `post.ssr.${entry}`, [layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: `fs_ssr_${entry}`, targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });
  const [trace, composite] = await Promise.all([make('trace', traceLayout, SSR_TRACE_FORMAT), make('composite', compositeLayout, sceneFormat)]);
  const pass: SsrPass = {
    device, trace, composite, traceLayout, compositeLayout, sceneFormat,
    sampler: device.createSampler({ label: 'ssr', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' }),
    params: createBuffer(device, mem, 'ssr params', PARAM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
    data: new Float32Array(PARAM_FLOATS),
    steps: 32, maxDistance: 20, thickness: 0.1, resolution: 0.5,
    width: 0, height: 0, traceWidth: 0, traceHeight: 0, traceTexture: null, traceView: null, output: null, outputView: null, tracePass: null, compositePass: null,
    traceGroup: null, compositeGroup: null, bound: null,
  };
  setSsrQuality(pass, quality);
  return pass;
}

/**
 * Sets the quality controls. Steps, ray length and thickness take effect next frame; a new trace resolution needs
 * resizeSsrPass, which this returns true for.
 */
export function setSsrQuality(pass: SsrPass, quality: SsrQuality): boolean {
  const steps = quality.steps ?? pass.steps, maxDistance = quality.maxDistance ?? pass.maxDistance, thickness = quality.thickness ?? pass.thickness;
  const resolution = quality.resolution ?? pass.resolution;
  if (!(Number.isInteger(steps) && steps >= 1 && steps <= 256)) fail(`ssr: steps ${steps} is not a whole number from 1 to 256`);
  if (!(maxDistance > 0 && maxDistance < Infinity)) fail(`ssr: maxDistance ${maxDistance} is not a positive length`);
  if (!(thickness > 0 && thickness < Infinity)) fail(`ssr: thickness ${thickness} is not a positive share`);
  if (resolution !== 1 && resolution !== 0.5) fail(`ssr: resolution ${String(resolution)} is not 1 or 0.5`);
  pass.steps = steps; pass.maxDistance = maxDistance; pass.thickness = thickness;
  const changed = resolution !== pass.resolution;
  pass.resolution = resolution;
  return changed && pass.traceTexture !== null;
}

/** (Re)allocates the trace and the output for the scene target's allocated size. Load, resize or resolution change. */
export function resizeSsrPass(device: GPUDevice, mem: GpuMemory, pass: SsrPass, width: number, height: number): boolean {
  const tw = Math.max(1, Math.ceil(width * pass.resolution)), th = Math.max(1, Math.ceil(height * pass.resolution));
  if (width === pass.width && height === pass.height && pass.traceTexture !== null && pass.traceWidth === tw && pass.traceHeight === th) return false;
  releaseSsrPass(mem, pass);
  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
  pass.traceTexture = createTexture(device, mem, { label: 'ssr trace', size: [tw, th], format: SSR_TRACE_FORMAT, usage }, true);
  pass.output = createTexture(device, mem, { label: 'ssr output', size: [width, height], format: pass.sceneFormat, usage }, true);
  pass.traceView = pass.traceTexture.createView();
  pass.outputView = pass.output.createView();
  const clear = { r: 0, g: 0, b: 0, a: 0 };
  pass.tracePass = { label: 'ssr trace', colorAttachments: [{ view: pass.traceView, loadOp: 'clear', storeOp: 'store', clearValue: clear }] };
  pass.compositePass = { label: 'ssr composite', colorAttachments: [{ view: pass.outputView, loadOp: 'clear', storeOp: 'store', clearValue: clear }] };
  pass.width = width; pass.height = height; pass.traceWidth = tw; pass.traceHeight = th;
  return true;
}

/** Frees the trace and the output (SSR switched off, or before a resize). */
export function releaseSsrPass(mem: GpuMemory, pass: SsrPass): void {
  releaseTexture(mem, pass.traceTexture);
  releaseTexture(mem, pass.output);
  pass.traceTexture = null; pass.traceView = null; pass.output = null; pass.outputView = null;
  pass.tracePass = null; pass.compositePass = null; pass.traceGroup = null; pass.compositeGroup = null; pass.bound = null;
  pass.width = 0; pass.height = 0; pass.traceWidth = 0; pass.traceHeight = 0;
}

/** Traces and composites this frame; returns the scene colour with its reflections. Throws before resizeSsrPass. */
export function encodeSsrPass(pass: SsrPass, encoder: GPUCommandEncoder, inputs: SsrInputs): GPUTextureView {
  const tracePass = pass.tracePass, compositePass = pass.compositePass;
  if (tracePass === null || compositePass === null || pass.traceTexture === null) fail('encodeSsrPass: nothing allocated; call resizeSsrPass first');
  const d = pass.data, rw = Math.min(inputs.renderWidth, pass.width), rh = Math.min(inputs.renderHeight, pass.height);
  for (let k = 0; k < 16; k++) { d[k] = inputs.proj[k]; d[16 + k] = inputs.invProj[k]; }
  d[32] = rw; d[33] = rh; d[34] = pass.width; d[35] = pass.height;
  d[36] = pass.steps; d[37] = pass.maxDistance; d[38] = pass.thickness; d[39] = pass.resolution;
  const tw = Math.min(Math.ceil(rw * pass.resolution), pass.traceWidth), th = Math.min(Math.ceil(rh * pass.resolution), pass.traceHeight);
  d[40] = pass.traceWidth; d[41] = pass.traceHeight; d[42] = tw; d[43] = th;
  pass.device.queue.writeBuffer(pass.params, 0, d.buffer, d.byteOffset, d.byteLength);
  bind(pass, inputs);
  const t = encoder.beginRenderPass(tracePass);
  t.setPipeline(pass.trace);
  t.setBindGroup(0, pass.traceGroup!);
  t.setScissorRect(0, 0, tw, th);
  t.draw(3);
  t.end();
  const c = encoder.beginRenderPass(compositePass);
  c.setPipeline(pass.composite);
  c.setBindGroup(0, pass.compositeGroup!);
  c.setScissorRect(0, 0, rw, rh);
  c.draw(3);
  c.end();
  return pass.outputView!;
}

function bind(pass: SsrPass, inputs: SsrInputs): void {
  const b = pass.bound;
  if (b !== null && pass.traceGroup !== null && b.scene === inputs.scene && b.depth === inputs.depth && b.surface === inputs.surface
    && b.envSpecular === inputs.envSpecular && b.opaque === inputs.opaque) return;
  const params = { buffer: pass.params };
  pass.traceGroup = pass.device.createBindGroup({
    label: 'ssr trace', layout: pass.traceLayout, entries: [
      { binding: 0, resource: params }, { binding: 1, resource: inputs.depth }, { binding: 2, resource: inputs.surface },
      { binding: 3, resource: inputs.opaque }, { binding: 4, resource: pass.sampler },
    ],
  });
  pass.compositeGroup = pass.device.createBindGroup({
    label: 'ssr composite', layout: pass.compositeLayout, entries: [
      { binding: 0, resource: params }, { binding: 1, resource: inputs.depth }, { binding: 2, resource: inputs.surface }, { binding: 4, resource: pass.sampler },
      { binding: 5, resource: inputs.scene }, { binding: 6, resource: inputs.envSpecular }, { binding: 7, resource: pass.traceView! },
    ],
  });
  pass.bound = { ...inputs };
}
