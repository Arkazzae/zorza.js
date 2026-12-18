// Temporal antialiasing pass (plan 0.6.0; the resolve: shaders/taa.wgsl.ts, its CPU twin src/render/taa-math.ts).
// A pure pass: the renderer jitters its projection with taaJitter, draws a velocity target, and hands this pass the
// scene colour, depth and velocity views each frame; the pass resolves them against its own history into one of two
// rgba16float textures at the scene target's allocated size and returns that view, the scene-linear colour tone
// mapping reads. The other texture is last frame's history; they swap every frame.
//
// Nothing exists until initTaaPass: a renderer with TAA off creates no pipeline and no texture. resizeTaaPass
// allocates the history at load or resize, and releaseTaaPass frees it (TAA switched off). The pass starts afresh
// (the output is the current colour) on its first frame, after a resize, when the render rectangle changes, and when
// the renderer asks (a camera cut, history reactivation). Only the render rectangle is drawn (a scissor), and history
// is read only inside last frame's.
//
// Per frame it allocates nothing: the uniform is a preallocated array, and bind groups are made again only when an
// input view changes.

import taaWgsl from '../../shaders/taa.wgsl.ts';
import { fail } from '../core/assert.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { checkOpen, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import { TAA_ALPHA, TAA_PARAMS, TAA_RG11B10_CHROMA, TP_PREV, TP_RECT, TP_REPROJECT } from './taa-math.ts';

export { taaJitter, TAA_INVALID_VELOCITY, TAA_JITTER_LENGTH } from './taa-math.ts';

const FRAGMENT = 2;
/** History and output: scene-linear colour with alpha (coverage for a transparent canvas). */
export const TAA_HISTORY_FORMAT: GPUTextureFormat = 'rgba16float';
/** Floats of the uniform: rect, prev, reproject, source. */
const PARAM_FLOATS = TAA_PARAMS.size >> 2;

export interface TaaPass {
  readonly device: GPUDevice;
  /** The resolve by scene colour format (prepareTaaResolve). */
  readonly pipelines: Map<GPUTextureFormat, GPURenderPipeline>;
  readonly layout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
  previousDepth: GPUTextureView | null;
  readonly params: GPUBuffer;
  readonly data: Float32Array;
  /** Allocated size of the history (the scene target's). */
  width: number;
  height: number;
  readonly textures: [GPUTexture | null, GPUTexture | null];
  readonly views: [GPUTextureView | null, GPUTextureView | null];
  readonly passes: [GPURenderPassDescriptor | null, GPURenderPassDescriptor | null];
  /** The texture this frame writes (the other holds history). */
  write: 0 | 1;
  /** Whether the history texture holds a resolved frame. */
  valid: boolean;
  prevWidth: number;
  prevHeight: number;
  /** Bind groups by the texture they write, and the input views they were made for. */
  readonly groups: [GPUBindGroup | null, GPUBindGroup | null];
  readonly bound: [TaaBinding | null, TaaBinding | null];
}

interface TaaBinding {
  color: GPUTextureView;
  depth: GPUTextureView;
  velocity: GPUTextureView;
}

/** What a frame's resolve reads. */
export interface TaaInputs {
  /** Scene colour, single-sample (an MSAA scene already resolved), rgba16float or rg11b10ufloat. */
  readonly color: GPUTextureView;
  /** Its format (default rgba16float), whose resolve prepareTaaResolve made. */
  readonly format?: GPUTextureFormat;
  /** Scene depth, reverse-Z, single-sample (texture_depth_2d). */
  readonly depth: GPUTextureView;
  /** rg16float, pixels of the scene target, current minus previous, y down, unjittered; x ≥ TAA_INVALID_VELOCITY: none. */
  readonly velocity: GPUTextureView;
  /** The render rectangle this frame, from the top left of the target. */
  readonly renderWidth: number;
  readonly renderHeight: number;
  /** Last frame's view-projection times this frame's inverse view-projection, both unjittered (16 floats, column-major). */
  readonly reproject: ArrayLike<number>;
  /** Start afresh: a camera cut, or TAA switched back on. */
  readonly reset: boolean;
}

/**
 * Creates the resolve for the scene colour `format` and the uniform (load time; TAA on). `alpha`: the current frame's
 * weight (default TAA_ALPHA).
 */
export async function initTaaPass(
  cache: PipelineCache, mem: GpuMemory, options: { readonly alpha?: number; readonly format?: GPUTextureFormat } = {},
): Promise<TaaPass> {
  const device = cache.device;
  const layout = taaLayout(cache);
  const pipelines = new Map<GPUTextureFormat, GPURenderPipeline>();
  await prepareTaaResolve(cache, pipelines, options.format ?? 'rgba16float');
  const alpha = options.alpha ?? TAA_ALPHA;
  if (!(alpha > 0 && alpha <= 1)) fail(`initTaaPass: alpha ${alpha} is not in (0, 1]`);
  const data = new Float32Array(PARAM_FLOATS);
  data[TP_PREV + 2] = alpha;
  checkOpen(mem, 'taa params');
  return {
    device, pipelines, layout, data, previousDepth: null,
    sampler: device.createSampler({ label: 'taa history', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' }),
    params: createBuffer(device, mem, 'taa params', PARAM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
    width: 0, height: 0, textures: [null, null], views: [null, null], passes: [null, null], write: 0, valid: false, prevWidth: 0, prevHeight: 0,
    groups: [null, null], bound: [null, null],
  };
}

function taaLayout(cache: PipelineCache): GPUBindGroupLayout {
  const texture = (binding: number, sampleType: GPUTextureSampleType = 'float'): GPUBindGroupLayoutEntry =>
    ({ binding, visibility: FRAGMENT, texture: { sampleType, viewDimension: '2d' } });
  return bindGroupLayout(cache, 'post.taa', [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    // The current colour is filtered by the upscaling resolve of a view below full scale (taa.wgsl.ts): rgba16float or
    // rg11b10ufloat, both filterable.
    texture(1), texture(2, 'depth'), texture(3, 'unfilterable-float'), texture(4),
    { binding: 5, visibility: FRAGMENT, sampler: { type: 'filtering' } }, texture(6, 'depth'),
  ]);
}

/**
 * Makes the resolve for a scene colour format into `pipelines` (load time), once: rg11b10ufloat's allows its rounding
 * of a grey in chroma (TAA_RG11B10_CHROMA), the others share one without.
 */
export async function prepareTaaResolve(cache: PipelineCache, pipelines: Map<GPUTextureFormat, GPURenderPipeline>, format: GPUTextureFormat): Promise<void> {
  if (pipelines.has(format)) return;
  const module = shaderModule(cache, 'post.taa', taaWgsl), compact = format === 'rg11b10ufloat';
  pipelines.set(format, await renderPipeline(cache, compact ? 'post.taa.rg11b10ufloat' : 'post.taa', {
    layout: pipelineLayout(cache, 'post.taa', [taaLayout(cache)]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_taa', targets: [{ format: TAA_HISTORY_FORMAT }], ...(compact ? { constants: { CHROMA: TAA_RG11B10_CHROMA } } : {}) },
    primitive: { topology: 'triangle-list' },
  }));
}

/** (Re)allocates the history for the scene target's allocated size; the next frame starts afresh. Load or resize time. */
export function resizeTaaPass(device: GPUDevice, mem: GpuMemory, pass: TaaPass, width: number, height: number): boolean {
  if (width === pass.width && height === pass.height && pass.textures[0] !== null) return false;
  releaseTaaPass(mem, pass);
  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
  for (let i = 0; i < 2; i++) {
    const t = createTexture(device, mem, { label: `taa history ${i}`, size: [width, height], format: TAA_HISTORY_FORMAT, usage }, true);
    const view = t.createView();
    pass.textures[i] = t;
    pass.views[i] = view;
    pass.passes[i] = {
      label: 'taa resolve',
      colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    };
  }
  pass.width = width; pass.height = height;
  return true;
}

/** Frees the history (TAA switched off, or before a resize); the pass starts afresh when it is allocated again. */
export function releaseTaaPass(mem: GpuMemory, pass: TaaPass): void {
  for (let i = 0; i < 2; i++) {
    releaseTexture(mem, pass.textures[i]);
    pass.textures[i] = null; pass.views[i] = null; pass.passes[i] = null; pass.groups[i] = null; pass.bound[i] = null;
  }
  pass.width = 0; pass.height = 0; pass.valid = false;
}

/**
 * Resolves this frame into the history texture it writes and returns its view: the resolved scene-linear colour.
 * Throws when the history is not allocated (resizeTaaPass first).
 */
export function encodeTaaPass(pass: TaaPass, encoder: GPUCommandEncoder, inputs: TaaInputs): GPUTextureView {
  const w = pass.write, desc = pass.passes[w];
  if (desc === null) fail('encodeTaaPass: no history; call resizeTaaPass first');
  const rw = inputs.renderWidth, rh = inputs.renderHeight;
  const fresh = inputs.reset || !pass.valid || rw !== pass.prevWidth || rh !== pass.prevHeight;
  const d = pass.data;
  d[TP_RECT] = rw; d[TP_RECT + 1] = rh; d[TP_RECT + 2] = pass.width; d[TP_RECT + 3] = pass.height;
  d[TP_PREV] = pass.prevWidth; d[TP_PREV + 1] = pass.prevHeight; d[TP_PREV + 3] = fresh ? 1 : 0;
  const m = inputs.reproject;
  for (let k = 0; k < 16; k++) d[TP_REPROJECT + k] = m[k];
  pass.device.queue.writeBuffer(pass.params, 0, d.buffer, d.byteOffset, d.byteLength);
  const group = groupFor(pass, w, inputs);
  const p = encoder.beginRenderPass(desc);
  p.setPipeline(pass.pipelines.get(inputs.format ?? 'rgba16float')!);
  p.setBindGroup(0, group);
  p.setScissorRect(0, 0, Math.min(rw, pass.width), Math.min(rh, pass.height));
  p.draw(3);
  p.end();
  pass.valid = true;
  pass.prevWidth = rw; pass.prevHeight = rh;
  pass.write = w === 0 ? 1 : 0;
  return pass.views[w] as GPUTextureView;
}

/** The bind group that writes texture `w` (reading the other as history), made again only when an input view changed. */
function groupFor(pass: TaaPass, w: 0 | 1, inputs: TaaInputs): GPUBindGroup {
  const b = pass.bound[w], g = pass.groups[w];
  if (g !== null && b !== null && b.color === inputs.color && b.depth === inputs.depth && b.velocity === inputs.velocity) return g;
  const history = pass.views[w === 0 ? 1 : 0] as GPUTextureView;
  const group = pass.device.createBindGroup({
    label: `taa resolve ${w}`, layout: pass.layout, entries: [
      { binding: 0, resource: { buffer: pass.params } }, { binding: 1, resource: inputs.color }, { binding: 2, resource: inputs.depth },
      { binding: 3, resource: inputs.velocity }, { binding: 4, resource: history }, { binding: 5, resource: pass.sampler },
      { binding: 6, resource: pass.previousDepth ?? inputs.depth },
    ],
  });
  pass.groups[w] = group;
  pass.bound[w] = { color: inputs.color, depth: inputs.depth, velocity: inputs.velocity };
  return group;
}
