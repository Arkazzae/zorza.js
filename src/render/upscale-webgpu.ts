// Temporal upscaling of the single-sample main canvas camera on WebGPU: the half of `zorzajs/upscale` (upscale.ts)
// that createUpscaler loads. It stands in front of the temporal resolve: the renderer's `post.taa` is an object with
// the calls the frame makes on a TaaFrame, which sends them to the resolve it found there, or, while it upscales, to a
// TaaFrame of its own, of which it uses the jitter, the velocity pass and the movers:
//   velocity     rgba16float here: xy the motion (taa-math.ts), z the depth the same surface had in last frame's
//                camera, which the movers know from the instance's previous pose;
//   cs_prepare   dilated depth, motion and the disocclusion mask at raster resolution (shaders/upscale.wgsl.ts);
//   cs_accumulate one accumulation into an output-resolution history;
//   copy         the history goes back into the scene colour in its format (the resolve's copy), over the whole
//                output rectangle, where the later passes read it. Sharpening is the output pass's (post.sharpen),
//                after the history and outside it.
// The scene colour, its depth and the scene draws stay at raster size in the top left of targets allocated at output
// size. Passes before this one (depth hooks, the chain's before-temporal stage) work at raster size; from here on the
// post uniform and the targets' render rectangle describe the output: the uniform is replaced by a buffer copy
// between the passes, and depth of field gets a prefilter text that looks its depth up in the raster.
//
// Below native scale the scene's materials are sampled with a bias. Its pipelines are compiled a second time from the
// biased text, put in the place of the stock ones and the static bundles recorded again; the bias is a frame value,
// 0 except while the upscaled frame draws, so every other frame draws the same picture as before.
//
// Nothing here is in the graph of a game that does not import the entry. Per frame nothing is allocated.

import dofWgsl from '../../shaders/post-dof.wgsl.ts';
import forwardWgsl from '../../shaders/forward.wgsl.ts';
import { UPSCALE_ACCUMULATE_WGSL, UPSCALE_PREPARE_WGSL } from '../../shaders/upscale.wgsl.ts';
import { editText } from '../../shaders/edit-text.ts';
import { fail } from '../core/assert.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { COUNT_NONE, createMemory, record, release, releaseScope, releaseTexture, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { DrawList } from './draw-list.ts';
import { DEPTH_FORMAT, ensureForwardVariants, pipelinesFor, type ForwardPipelines } from './forward-pipelines.ts';
import { FRAME_TYPICAL, frameSetName, frameSpecializedWgsl } from './forward-frame.ts';
import { F_JITTER } from './material-layout.ts';
import { PipelineTable } from './pipeline-table.ts';
import { createReactive } from './upscale-reactive.ts';
import { CANVAS } from '../scene-contract/views.ts';
import type { PostChain } from './post-chain.ts';
import { PostStruct, POST_FLOATS, FLAG_DOF, type PostSettings } from './post-settings.ts';
import { joinSceneLine } from './scene-line.ts';
import { loadTaa, type Renderer, type RenderScene } from './renderer.ts';
import { f32Index } from './struct-layout.ts';
import type { RenderTargets } from './targets.ts';
import {
  createTaaFrame, createTaaMovers, encodeTaaMovers, prepareTaaCopy, releaseTaaFrame, type TaaFrame,
} from './taa-frame.ts';
import { encodeTaaPass, resizeTaaPass } from './taa.ts';
import { TAA_INVALID_VELOCITY, TAA_RG11B10_CHROMA, taaSource, TP_PREV } from './taa-math.ts';
import type { ViewRecordWriter } from './taa-math.ts';
import {
  historyLimit, UPSCALE_PARAMS, UP_BLEND, UP_JITTER, UP_PREV, UP_RECT, UP_REPROJECT,
} from './upscale-math.ts';
import type { Upscaler } from './upscale.ts';
import type { RenderViews } from './views-webgpu.ts';

/** What the upscaler does with one upscaled target (Upscaler and Upscaler.view). */
export interface UpscalerStatus {
  active: boolean;
  reason: Upscaler['reason'];
  mipBias: number;
}

/** The handle's fields as this half writes them (upscale.ts hands it out as an Upscaler). */
export interface UpscalerState extends UpscalerStatus {
  enabled: boolean;
  /** Upscaler.maxBytes. */
  maxBytes: number;
  /** The status of the camera view whose record this is (ViewList.record), made on first asking. */
  status(record: object): UpscalerStatus;
  /** For the engine's own comparison page: resolve with the old history instead. */
  control?: boolean;
  /** For the same page: reactive surfaces are left unmarked. */
  unmarked?: boolean;
  remove(): void;
}

const COMPUTE = 4, FRAGMENT = 2;
const float = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);
const P_SCENE_UV = f32Index(PostStruct, 'sceneUv');
const P_SCENE_SIZE = f32Index(PostStruct, 'sceneSize');
const P_MISC = f32Index(PostStruct, 'misc');
const P_BLOOM = f32Index(PostStruct, 'bloom');

const VELOCITY_FORMAT: GPUTextureFormat = 'rgba16float';
const MOTION_ALONE = `  return vec4f(min(motion.x, ${float(TAA_INVALID_VELOCITY)}), motion.y, 0.0, 0.0);`;
const withDepth = (z: string): string => `  return vec4f(min(motion.x, ${float(TAA_INVALID_VELOCITY)}), motion.y, ${z}, 0.0);`;

/** The velocity passes' texts, the camera's and the movers', made to keep the previous depth (z). */
export function velocityDepthWgsl(text: string): string {
  return editText(text, [[MOTION_ALONE, withDepth(text.includes('in.was') ? 'in.was.z / in.was.w' : 'prev.z / prev.w'), 1]], 'upscale: velocity');
}

/**
 * A forward text whose material textures are sampled with the bias in frame.jitter.z, log2(raster / output) - 1 below
 * native scale and 0 otherwise: those of the material's own sampler and of the maps that bring one (the occlusion and
 * height maps of material-states.wgsl.ts). A material shader's and a hook's own textures keep their own lookups. A
 * height map's slope is a difference of taps a raster pixel apart, which would filter it to the raster's detail whatever
 * the mip: the distance shrinks by the same bias, as the normal it stands for is resolved over the upscaler's frames.
 */
export function materialBiasWgsl(text: string, what: string): string {
  const out = editText(text, [
    [/textureSample\((\w+), (materialSampler|aoSampler|bumpSampler), /g, 'materialSample($1, $2, ', [0, 64]],
    ['0.5 * (abs(atX) + abs(atY))', '0.5 * exp2(frame.jitter.z) * (abs(atX) + abs(atY))', [0, 1]],
  ], what);
  return out === text ? text : `${out}
fn materialSample(t: texture_2d<f32>, s: sampler, uv: vec2f) -> vec4f { return textureSampleBias(t, s, uv, frame.jitter.z); }
`;
}

/** The bias of a raster `scale` of the output per axis (the plan's log2(raster / output) - 1 below native). */
export function materialBias(scale: number): number {
  return scale < 1 ? Math.log2(scale) - 1 : 0;
}

/**
 * Depth of field's prefilter when the colour is at output size and the depth still at raster size: its depth texels
 * come from the raster position under the output uv.
 */
export function upscaleDofWgsl(): string {
  return editText(dofWgsl, [
    ['  let hi = vec2i(post.sceneSize.zw) - 1;\n  let p = vec2i(floor(suv * post.sceneSize.xy - 0.5));',
      '  let hi = vec2i(rect.xy) - 1;\n  let p = vec2i(floor(v.uv * rect.xy - 0.5));', 1],
  ], 'upscale: depth of field') + '\n// UPSCALE_PARAMS rect: the raster, the output.\n@group(0) @binding(6) var<uniform> rect: vec4f;\n';
}

/**
 * The engine's device with other shader texts or colour formats: what a pipeline cache of its own compiles through.
 * Layouts, buffers and textures are the engine's device's, so what it makes binds with the engine's.
 */
function editedDevice(
  real: GPUDevice, code: (text: string) => string, pipeline: (d: GPURenderPipelineDescriptor) => GPURenderPipelineDescriptor,
): GPUDevice {
  return {
    queue: real.queue, limits: real.limits, features: real.features,
    createShaderModule: (d: GPUShaderModuleDescriptor) => real.createShaderModule({ label: d.label, code: code(d.code) }),
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => real.createRenderPipelineAsync(pipeline(d)),
    createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => real.createBindGroupLayout(d),
    createPipelineLayout: (d: GPUPipelineLayoutDescriptor) => real.createPipelineLayout(d),
    createBindGroup: (d: GPUBindGroupDescriptor) => real.createBindGroup(d),
    // The engine's own methods, for the ledger (resources-webgpu.ts) alone: the temporal frame keeps this device and
    // makes its buffers and textures through it.
    createBuffer: real.createBuffer.bind(real),
    createTexture: real.createTexture.bind(real),
    createSampler: (d?: GPUSamplerDescriptor) => real.createSampler(d),
    createCommandEncoder: (d?: GPUCommandEncoderDescriptor) => real.createCommandEncoder(d),
  } as unknown as GPUDevice;
}

/** A cache of its own modules and pipelines whose layouts, load bracket and counts are the engine's cache's. */
function editedCache(base: PipelineCache, device: GPUDevice): PipelineCache {
  return {
    device, shaderModules: new Map(), renderPipelines: new Map(),
    bindGroupLayouts: base.bindGroupLayouts, pipelineLayouts: base.pipelineLayouts, checks: base.checks,
    get frozen() { return base.frozen; }, set frozen(v) { base.frozen = v; },
    get loading() { return base.loading; }, set loading(v) { base.loading = v; },
    get lateCreations() { return base.lateCreations; }, set lateCreations(v) { base.lateCreations = v; },
    get pipelineCount() { return base.pipelineCount; }, set pipelineCount(v) { base.pipelineCount = v; },
  };
}

interface Sizes { rw: number; rh: number; jx: number; jy: number }

/** What every upscaled target shares: the passes, their layouts and the pipeline cache of the velocity texts. */
interface Shared {
  readonly r: Renderer;
  readonly velocity: PipelineCache;
  readonly prepared: GPUComputePipeline;
  readonly accumulate: GPUComputePipeline;
  readonly prefilter: GPURenderPipeline | null;
  readonly prepareLayout: GPUBindGroupLayout;
  readonly accumulateLayout: GPUBindGroupLayout;
  readonly dofLayout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
  /** The engine's temporal resolve, whose copy back into a scene colour every target uses. */
  readonly copies: TaaFrame;
  /** Makes the material bias of a scene ready. The caller holds the scene's place in its line, or has not handed it out yet. */
  readonly bias: (scene: RenderScene) => Promise<void>;
  /** The same for a scene that is drawn already, in its place of the line. Reports what fails. */
  readonly biasDrawn: (scene: RenderScene) => Promise<void>;
  /** The scenes whose materials and statics have it, or are taking it. */
  readonly seen: WeakSet<RenderScene>;
  /** The bytes of textures each instance's scope holds or is about to, in the order they were admitted (maxBytes). */
  readonly held: Map<GpuMemory, number>;
}

/**
 * Bytes of an instance's textures: at raster size two r32float depths and two rgba16float motions, at output size two
 * rgba16float histories and two r32uint metas, so 24 a pixel of each.
 */
const textureBytes = (rw: number, rh: number, ow: number, oh: number): number => 24 * (rw * rh + ow * oh);
/** The same textures, for the probe at preparation. */
const PROBE_FORMATS: readonly GPUTextureFormat[] = ['r32float', 'r32float', 'rgba16float', 'rgba16float', 'rgba16float', 'rgba16float', 'r32uint', 'r32uint'];

/** What one upscaled target is made of. */
interface Target {
  readonly post: PostChain;
  readonly mem: GpuMemory;
  /** The resolve that draws while the upscaler does not: the engine's for Engine.frame, none for a camera view. */
  readonly stock: TaaFrame | null;
  readonly handle: UpscalerState;
  readonly status: UpscalerStatus;
  /** Told after `status` was written. */
  readonly report: () => void;
  /** The output size at preparation: the canvas's, or the view's rectangle. */
  readonly width: number;
  readonly height: number;
}

/**
 * A canvas view with a side below this is drawn without upscaling: the neighbourhoods the filter reads and the rows it
 * accumulates are then most of the picture. A judgement, not a measurement.
 */
const MIN_VIEW_SIDE = 64;

/**
 * The state of one upscaled target: its velocity pass and movers, depth and motion at raster size, histories at output
 * size, uniforms, jitter and history age. `front` stands in its post chain's `taa`. Load time.
 */
async function createInstance(shared: Shared, target: Target): Promise<{ front: TaaFrame; detach: () => void }> {
  const { r, prepared, accumulate, prefilter, prepareLayout, accumulateLayout, dofLayout, sampler } = shared;
  const { post, mem, stock, handle, status, report } = target;
  const { copies, bias, biasDrawn, seen, held } = shared;
  // A camera view's jitter and history age are not the engine's (stats.taa).
  const viewStats = stock === null ? { historyFrames: 0, jitterX: 0, jitterY: 0 } : null;
  const device = r.device;
  const up = await createTaaFrame(shared.velocity, mem, post.settings.taaBlend, r.colorFormat);
  up.settings = post.settings;
  up.host = r;
  await createTaaMovers(up, mem, r.forward);
  const reactive = createReactive(up, mem, shared.velocity, VELOCITY_FORMAT);
  const params = createBuffer(device, mem, 'upscale params', UPSCALE_PARAMS.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const outputPost = createBuffer(device, mem, 'upscale post', PostStruct.size, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const data = new Float32Array(UPSCALE_PARAMS.size >> 2), postData = new Float32Array(POST_FLOATS);

  // Raster size: dilated depth (two, so last frame's stays) and motion. Output size: two histories and two metas.
  const textures: GPUTexture[] = [];
  let dilated: GPUTextureView[] = [], history: GPUTextureView[] = [], meta: GPUTextureView[] = [], motion: GPUTextureView | null = null;
  let ow = 0, oh = 0, raw = 0, rah = 0, write = 0, valid = false;
  const last: Sizes = { rw: 0, rh: 0, jx: 0, jy: 0 };
  const prepareGroups: (GPUBindGroup | null)[] = [null, null], accumulateGroups: (GPUBindGroup | null)[] = [null, null];
  const copyGroups: (GPUBindGroup | null)[] = [null, null];
  let boundColor: GPUTextureView | null = null, boundDepth: GPUTextureView | null = null, boundVelocity: GPUTextureView | null = null;
  let copyDesc: GPURenderPassDescriptor | null = null, copyTarget: GPUTextureView | null = null;
  let dofGroup: GPUBindGroup | null = null, dofColor: GPUTextureView | null = null;
  const computeDesc: GPUComputePassDescriptor = { label: 'upscale prepare and accumulate' };
  /** The benchmark's control: the old resolve's history is allocated instead. */
  let control = false;
  /** The upscaler draws this frame; else the resolve it found does. */
  let upscaling = false;
  /** Frames drawn while upscaling, for the chain (ChainTemporal.viewScale). */
  let rasterWidth = 0;
  /** The targets grown to the output's size, with the largest render scale each had before. */
  const grown = new Map<RenderTargets, number>();
  const shrink = (): void => {
    for (const [t, maxScale] of grown) {
      (t as { maxScale: number }).maxScale = maxScale;
      t.remake = true;
    }
    grown.clear();
  };

  // What the other instances hold, against maxBytes. An instance that keeps its size counts only those admitted before
  // it, so a lower maxBytes takes the last ones first; one that asks for more counts them all.
  let used = 0, past = false, kept = false;
  const add = (bytes: number, owner: GpuMemory): void => {
    if (owner.released) held.delete(owner);
    else if (owner === mem) past = true;
    else if (!(past && kept)) used += bytes;
  };
  const fits = (bytes: number): boolean => {
    used = 0; past = false; kept = held.get(mem) === bytes;
    held.forEach(add);
    return used + bytes <= handle.maxBytes;
  };
  /** The device's last refusal: the size refused (0 for none), what the others held and maxBytes then. */
  let denied = 0, deniedUsed = 0, deniedMax = 0, probing = false, refused = false, generation = 0;
  const deny = (bytes: number): void => {
    denied = bytes; deniedUsed = used; deniedMax = handle.maxBytes;
  };
  /** Allocates an instance's textures aside and lets them go: whether the device has room, without risking a frame. */
  const probe = async (width: number, height: number, bytes: number): Promise<void> => {
    probing = true;
    device.pushErrorScope('out-of-memory');
    // Through the ledger, in a scope that goes at once: nothing is held while the device answers.
    const aside = createMemory();
    for (let i = 0; i < PROBE_FORMATS.length; i++) {
      createTexture(device, aside, {
        label: 'upscale probe', size: [width, height], format: PROBE_FORMATS[i], usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      }, true);
    }
    const answer = device.popErrorScope();
    releaseScope(aside);
    const error = await answer;
    probing = false;
    if (error === null) denied = 0;
    else deny(bytes);
  };
  /** Whether the textures for these targets may be made: within maxBytes, and not what the device refused last. */
  const admit = (t: RenderTargets): boolean => {
    const bytes = textureBytes(Math.max(t.width, t.canvasWidth), Math.max(t.height, t.canvasHeight), t.canvasWidth, t.canvasHeight);
    if (!fits(bytes)) return false;
    if (denied !== 0) {
      // Again only at another size, or when maxBytes or another instance's memory changed.
      if (!probing && (bytes !== denied || used !== deniedUsed || handle.maxBytes !== deniedMax)) {
        probe(t.canvasWidth, t.canvasHeight, bytes).catch(() => { probing = false; });
      }
      return false;
    }
    if (held.get(mem) !== bytes) held.set(mem, bytes);
    return true;
  };
  {
    const bytes = textureBytes(target.width, target.height, target.width, target.height);
    // Nothing is allocated for a size the budget or the filter would not take.
    if (fits(bytes) && (stock !== null || Math.min(target.width, target.height) >= MIN_VIEW_SIDE)) await probe(target.width, target.height, bytes);
  }

  const drop = (m: GpuMemory): void => {
    for (let i = 0; i < textures.length; i++) releaseTexture(m, textures[i]);
    textures.length = 0; dilated = []; history = []; meta = []; motion = null;
    prepareGroups[0] = prepareGroups[1] = accumulateGroups[0] = accumulateGroups[1] = copyGroups[0] = copyGroups[1] = null;
    boundColor = boundDepth = boundVelocity = null; copyDesc = null; copyTarget = null; dofGroup = null; dofColor = null;
    ow = oh = raw = rah = 0; valid = false;
  };

  const allocate = (t: RenderTargets): void => {
    drop(mem);
    // A device out of memory answers only after the frame: that frame may be lost, and the next ones draw without.
    const mine = ++generation, bytes = held.get(mem)!;
    device.pushErrorScope('out-of-memory');
    const usage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
    const view = (label: string, format: GPUTextureFormat, width: number, height: number, extra = 0): GPUTextureView => {
      const texture = createTexture(device, mem, { label, size: [width, height], format, usage: usage | extra }, true);
      textures.push(texture);
      return texture.createView();
    };
    try {
      // The scene targets' size: the raster never exceeds it, so a change of render scale allocates nothing.
      if (!control) {
        dilated = [view('upscale depth 0', 'r32float', t.width, t.height), view('upscale depth 1', 'r32float', t.width, t.height)];
        motion = view('upscale motion', 'rgba16float', t.width, t.height);
        history = [view('upscale history 0', 'rgba16float', t.canvasWidth, t.canvasHeight), view('upscale history 1', 'rgba16float', t.canvasWidth, t.canvasHeight)];
        meta = [view('upscale meta 0', 'r32uint', t.canvasWidth, t.canvasHeight), view('upscale meta 1', 'r32uint', t.canvasWidth, t.canvasHeight)];
      } else {
        resizeTaaPass(device, mem, up.pass, t.width, t.height);
        const previous = createTexture(device, mem, {
          label: 'upscale control previous depth', size: [t.width, t.height], format: DEPTH_FORMAT, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
        }, true);
        textures.push(previous);
        up.previousDepth = previous;
        up.pass.previousDepth = previous.createView();
      }
      up.velocity = createTexture(device, mem, {
        label: 'upscale velocity', size: [t.width, t.height], format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      }, true);
      textures.push(up.velocity);
    } catch (error) {
      drop(mem);
      throw error;
    } finally {
      device.popErrorScope().then((error) => { if (error !== null && mine === generation) deny(bytes); }, () => {});
    }
    up.velocityView = up.velocity.createView();
    up.velocityDesc = { label: 'taa velocity', colorAttachments: [{ view: up.velocityView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] };
    up.width = t.width; up.height = t.height;
    ow = t.canvasWidth; oh = t.canvasHeight; raw = t.width; rah = t.height;
  };

  /** Stops upscaling: the textures go and depth of field reads its own prefilter again. */
  const stop = (): void => {
    if (!upscaling) return;
    upscaling = false;
    // The other resolve wrote its view record when it last drew: the passes with a history continue nothing from there.
    stock?.record.invalidate('resolve');
    up.outputWidth = 0;
    drop(mem);
    releaseTaaFrame(mem, up);
    const dof = post.dof;
    if (dof !== null && dof.pipelines[0] !== dof.prefilter) {
      (dof.pipelines as GPURenderPipeline[])[0] = dof.prefilter;
      dof.sceneView = null; // resizeDofPass makes its groups again.
    }
  };

  const group = (parity: number, t: RenderTargets): void => {
    const color = t.sceneView!, depth = t.sceneDepthView!, velocity = up.velocityView!;
    if (color !== boundColor || depth !== boundDepth || velocity !== boundVelocity) {
      prepareGroups[0] = prepareGroups[1] = accumulateGroups[0] = accumulateGroups[1] = null;
      boundColor = color; boundDepth = depth; boundVelocity = velocity;
    }
    if (prepareGroups[parity] !== null) return;
    const other = parity ^ 1, buffer = { buffer: params };
    prepareGroups[parity] = device.createBindGroup({ label: 'upscale prepare', layout: prepareLayout, entries: [
      { binding: 0, resource: buffer }, { binding: 1, resource: depth }, { binding: 2, resource: velocity },
      { binding: 3, resource: dilated[other] }, { binding: 4, resource: dilated[parity] }, { binding: 5, resource: motion! },
    ] });
    accumulateGroups[parity] = device.createBindGroup({ label: 'upscale accumulate', layout: accumulateLayout, entries: [
      { binding: 0, resource: buffer }, { binding: 1, resource: color }, { binding: 2, resource: motion! },
      { binding: 3, resource: history[other] }, { binding: 4, resource: meta[other] }, { binding: 5, resource: sampler },
      { binding: 6, resource: history[parity] }, { binding: 7, resource: meta[parity] },
    ] });
    copyGroups[parity] = device.createBindGroup({ label: 'upscale copy', layout: copies.copyLayout, entries: [{ binding: 2, resource: history[parity] }] });
  };

  const copyBack = (encoder: GPUCommandEncoder, t: RenderTargets, from: GPUBindGroup): void => {
    const scene = t.sceneView!;
    if (copyDesc === null || copyTarget !== scene) {
      copyDesc = { label: 'upscale copy', colorAttachments: [{ view: scene, loadOp: 'load', storeOp: 'store' }] };
      copyTarget = scene;
    }
    const pass = encoder.beginRenderPass(copyDesc);
    pass.setPipeline(copies.copyPipelines.get(t.colorFormat)!);
    pass.setBindGroup(0, from);
    pass.setScissorRect(0, 0, ow, oh);
    pass.draw(3);
    pass.end();
  };

  /** From here on the frame is at output size: the targets' rectangle, the post uniform, depth of field's depth. */
  const toOutput = (encoder: GPUCommandEncoder, t: RenderTargets): void => {
    postData.set(post.f32);
    postData[P_SCENE_UV] = ow / t.width; postData[P_SCENE_UV + 1] = oh / t.height;
    postData[P_SCENE_UV + 2] = ow >= t.width ? 1 : (ow - 0.5) / t.width;
    postData[P_SCENE_UV + 3] = oh >= t.height ? 1 : (oh - 0.5) / t.height;
    postData[P_SCENE_SIZE + 2] = ow; postData[P_SCENE_SIZE + 3] = oh;
    postData[P_MISC + 3] = 1;
    const bloom = post.bloom;
    postData[P_BLOOM + 2] = Math.min(1, (0.5 * ow) / Math.max(1, bloom?.width ?? 1)) / t.width;
    postData[P_BLOOM + 3] = Math.min(1, (0.5 * oh) / Math.max(1, bloom?.height ?? 1)) / t.height;
    device.queue.writeBuffer(outputPost, 0, postData.buffer, 0, PostStruct.size);
    // The passes before this one read the raster's values; the copy runs between them and the rest.
    encoder.copyBufferToBuffer(outputPost, 0, post.buffer, 0, PostStruct.size);
    t.renderWidth = ow; t.renderHeight = oh;
    const dof = post.dof;
    if ((post.flags & FLAG_DOF) !== 0 && dof !== null && prefilter !== null) {
      (dof.pipelines as GPURenderPipeline[])[0] = prefilter;
      if (dofGroup === null || dof.groups[0] !== dofGroup || dofColor !== dof.sceneView) {
        dofColor = dof.sceneView;
        dofGroup = device.createBindGroup({ label: 'upscale dof', layout: dofLayout, entries: [
          { binding: 0, resource: { buffer: post.buffer } }, { binding: 1, resource: dof.sceneView! },
          { binding: 2, resource: dof.depthView! }, { binding: 3, resource: dof.sampler }, { binding: 6, resource: { buffer: params } },
        ] });
        dof.groups[0] = dofGroup;
      }
    }
  };

  const say = (active: boolean, reason: UpscalerStatus['reason']): void => {
    status.active = active; status.reason = reason; status.mipBias = 0;
    report();
  };

  const prepare = (m: GpuMemory, s: PostSettings, t: RenderTargets): boolean => {
    const bench = handle.control;
    const small = stock === null && (t.canvasWidth < MIN_VIEW_SIDE || t.canvasHeight < MIN_VIEW_SIDE);
    let reason: UpscalerStatus['reason'] | null = !handle.enabled ? '' : small ? 'small' : null;
    refused = reason === null && bench !== true && !admit(t);
    if (refused) reason = 'memory';
    if (reason !== null) {
      // The control (bench) has textures of its own, which maxBytes does not count.
      held.delete(mem);
      stop();
      if (grown.size > 0) shrink();
      const on = stock?.prepare(device, m, s, t) ?? false;
      say(false, reason);
      return on;
    }
    // Targets to make again (the next frame): depth that can be read; colour of the output's size, which a tier that
    // allocates smaller ones does not give; and, for the benchmark's control, depth that can be copied.
    let stale = false;
    if (!t.depthReadable) t.depthReadable = t.remake = stale = true;
    if (t.maxScale < 1) {
      grown.set(t, t.maxScale);
      (t as { maxScale: number }).maxScale = 1;
      t.remake = true;
    }
    if (bench === true && !t.copyDepth) t.copyDepth = t.remake = stale = true;
    // A scene of another colour format (display-space fog) needs its copy made first.
    if (!copies.copyPipelines.has(t.colorFormat)) {
      beginLoad(r.cache);
      prepareTaaCopy(copies, t.colorFormat).catch((error: unknown) => r.reportError(`upscaler: ${String(error)}`)).finally(() => endLoad(r.cache));
    }
    if (stale || t.width < t.canvasWidth || !copies.copyPipelines.has(t.colorFormat)) {
      stop();
      say(false, 'loading');
      return false;
    }
    if (!upscaling) {
      if (stock !== null) releaseTaaFrame(m, stock);
      upscaling = true;
      up.reset = true;
      up.record.invalidate('resolve');
    }
    if (raw !== t.width || rah !== t.height || ow !== t.canvasWidth || oh !== t.canvasHeight || control !== (bench === true) || up.velocity === null) {
      control = bench === true;
      allocate(t);
      up.reset = true;
    }
    up.outputWidth = ow;
    rasterWidth = t.renderWidth;
    say(true, '');
    return true;
  };

  const encode = (encoder: GPUCommandEncoder, t: RenderTargets): void => {
    const rw = t.renderWidth, rh = t.renderHeight, depth = t.sceneDepthView!;
    // The velocity pass, as encodeTaaFrame (taa-frame.ts) records it, then the movers over it.
    device.queue.writeBuffer(up.velocityParams, 0, up.velocityData.buffer, up.velocityData.byteOffset, up.velocityData.byteLength);
    if (up.velocityGroup === null || up.velocityDepth !== depth) {
      up.velocityGroup = device.createBindGroup({
        label: 'taa velocity', layout: up.velocityLayout,
        entries: [{ binding: 0, resource: { buffer: up.velocityParams } }, { binding: 1, resource: depth }],
      });
      up.velocityDepth = depth;
    }
    const v = encoder.beginRenderPass(up.velocityDesc!);
    v.setPipeline(up.velocityPipeline);
    v.setBindGroup(0, up.velocityGroup);
    v.setScissorRect(0, 0, Math.min(rw, up.width), Math.min(rh, up.height));
    v.draw(3);
    v.end();
    encodeTaaMovers(up, encoder, depth, rw, rh);
    up.scene?.firstPerson?.velocity(up, encoder, rw, rh);
    // The control (bench) resolves with the old history, which reads no mark.
    if (!control && handle.unmarked !== true) reactive.encode(encoder, depth, rw, rh);
    // A background picture stays where it is on screen (background-common.ts lock).
    up.scene?.dynamic.sky?.lock(up.reproject);
    data[UP_RECT] = rw; data[UP_RECT + 1] = rh; data[UP_RECT + 2] = ow; data[UP_RECT + 3] = oh;
    if (control) {
      device.queue.writeBuffer(params, 0, data.buffer, 0, UPSCALE_PARAMS.size);
      // The prepared views' resolve, as a native temporal texture view runs it: Catmull-Rom below full scale, depth
      // history, the views' current weight (9w / (4 + 5w) of taaBlend).
      const scale = rw < ow;
      taaSource(up.pass.data, up, rw, rh, scale);
      const blend = post.settings.taaBlend, current = blend > 0 && blend <= 1 ? blend : 0.1;
      up.pass.data[TP_PREV + 2] = 9 * current / (4 + 5 * current);
      const inputs = up.inputs;
      inputs.color = t.sceneView!; inputs.format = t.colorFormat; inputs.depth = depth; inputs.velocity = up.velocityView!;
      inputs.renderWidth = ow; inputs.renderHeight = oh; inputs.reproject = up.reproject; inputs.reset = up.reset;
      const resolved = encodeTaaPass(up.pass, encoder, inputs);
      const c = up.depthCopy;
      c.from.texture = t.sceneDepth!; c.to.texture = up.previousDepth!; c.size[0] = up.width; c.size[1] = up.height;
      encoder.copyTextureToTexture(c.from, c.to, c.size);
      const w = up.pass.views[0] === resolved ? 0 : 1;
      copyGroups[w] ??= device.createBindGroup({ label: 'upscale control copy', layout: copies.copyLayout, entries: [{ binding: 2, resource: resolved }] });
      copyBack(encoder, t, copyGroups[w]!);
    } else {
      const fresh = up.reset || !valid;
      const d = data;
      d[UP_PREV] = fresh ? rw : last.rw; d[UP_PREV + 1] = fresh ? rh : last.rh; d[UP_PREV + 2] = ow; d[UP_PREV + 3] = oh;
      d[UP_JITTER] = up.jitterX; d[UP_JITTER + 1] = up.jitterY; d[UP_JITTER + 2] = last.jx; d[UP_JITTER + 3] = last.jy;
      d[UP_BLEND] = historyLimit(post.settings.taaBlend); d[UP_BLEND + 1] = fresh ? 1 : 0;
      d[UP_BLEND + 2] = Math.ceil(8 * (ow * ow) / (rw * rw)); d[UP_BLEND + 3] = t.colorFormat === 'rg11b10ufloat' ? TAA_RG11B10_CHROMA : 0;
      d.set(up.reproject, UP_REPROJECT);
      device.queue.writeBuffer(params, 0, d.buffer, 0, UPSCALE_PARAMS.size);
      group(write, t);
      const pass = encoder.beginComputePass(computeDesc);
      pass.setPipeline(prepared);
      pass.setBindGroup(0, prepareGroups[write]!);
      pass.dispatchWorkgroups(Math.ceil(rw / 8), Math.ceil(rh / 8));
      pass.setPipeline(accumulate);
      pass.setBindGroup(0, accumulateGroups[write]!);
      pass.dispatchWorkgroups(Math.ceil(ow / 8), Math.ceil(oh / 8));
      pass.end();
      copyBack(encoder, t, copyGroups[write]!);
      write ^= 1;
      valid = true;
    }
    last.rw = rw; last.rh = rh; last.jx = up.jitterX; last.jy = up.jitterY;
    up.reset = false;
    up.frames++;
    toOutput(encoder, t);
    // The bias is this frame's alone: the uniform was uploaded with it, and the views that share the array write no bias.
    r.frame.f32[F_JITTER + 2] = 0;
  };

  // The one-pass way straight into the canvas (direct-pass.ts) has no temporal step, and may be prepared at any frame
  // (PostSettings.directOutput): while the upscaler is to draw, each scene's is set aside here.
  const aside = new Map<RenderScene, NonNullable<RenderScene['direct']>>();
  const giveBack = (): void => {
    for (const [s, direct] of aside) if (!s.mem.released) s.direct = direct;
    aside.clear();
  };

  // The members the frame, the screen chain and the views call or read on post.taa. A camera view has no resolve of its
  // own to fall back to: nothing runs then, and `up` answers what is only read.
  const active = (): TaaFrame | null => (upscaling ? up : stock);
  const front = {
    under: stock === null ? [up] : [up, stock],
    get record() { return (active() ?? up).record; },
    get scene() { return (active() ?? up).scene; },
    releaseScene(scene: RenderScene) {
      aside.delete(scene);
      stock?.releaseScene(scene);
      up.releaseScene(scene);
    },
    get width() { return active()?.width ?? 0; },
    get frames() { return (active() ?? up).frames; },
    get reproject() { return (active() ?? up).reproject; },
    get velocityView() { return (active() ?? up).velocityView; },
    // Below 1 the after-temporal passes of the screen chain work at output size (screen-chain-shared.ts atOutputSize).
    get viewScale() { return upscaling ? rasterWidth / ow : 0; },
    prepare: (_device: GPUDevice, m: GpuMemory, s: PostSettings, t: RenderTargets) => prepare(m, s, t),
    encode: (encoder: GPUCommandEncoder, t: RenderTargets) => (upscaling ? encode(encoder, t) : stock?.encode(encoder, t)),
    // Every argument by name: a rest parameter would allocate an array each frame.
    begin: ((record, camScene, camera, rw, rh, f, st, on) => {
      active()?.begin(record, camScene, camera, rw, rh, f, viewStats ?? st, on);
      // For the next frame's record: the benchmark's control resolves with a history that a change of raster ends.
      (record as ViewRecordWriter).outputHistory = upscaling && handle.control !== true;
      // begin runs on direct frames too, so the next one goes the HDR way. A camera view never draws direct.
      if (stock !== null) {
        if (!handle.enabled || refused) {
          if (aside.size > 0) giveBack();
        } else if (camScene.direct !== null) {
          aside.set(camScene, camScene.direct);
          camScene.direct = null;
        }
      }
      // A scene that was there before the upscaler, other than the one it was made with.
      if (upscaling && on && !seen.has(camScene)) void biasDrawn(camScene);
      const offset = upscaling && on ? materialBias(rw / ow) : 0;
      f[F_JITTER + 2] = offset;
      status.mipBias = handle.mipBias = offset;
    }) satisfies TaaFrame['begin'],
    snapshot: (s: RenderScene, hold?: boolean) => {
      const tf = active();
      // A camera view's list copies here, ahead of the first view's upload, and its begin must not copy again: held.
      if (tf !== null && tf.width !== 0) tf.snapshot(s, hold === true || stock === null);
    },
    cut: () => { stock?.cut(); up.cut(); },
    forScene: async (s: RenderScene, marked?: boolean) => {
      await Promise.all([stock?.forScene(s), up.forScene(s), reactive.forScene(s, marked)]);
      await bias(s);
    },
  };

  const detach = (): void => {
    held.delete(mem);
    stop();
    giveBack();
    shrink();
    r.frame.f32[F_JITTER + 2] = 0;
    if (post.taa === (front as unknown as TaaFrame)) post.taa = stock;
  };
  return { front: front as unknown as TaaFrame, detach };
}

/**
 * Compiles the passes and stands in front of the temporal resolve (load time). `mem` is the upscaler's own scope,
 * `handle` what the game holds. Returns what puts the renderer back.
 */
export async function attachUpscaler(r: Renderer, scene: RenderScene, mem: GpuMemory, handle: UpscalerState): Promise<() => void> {
  await loadTaa(r, scene.colorFormat);
  const loaded = r.post.taa;
  if (loaded === null) fail('createUpscaler: the temporal resolve did not load');
  const stock: TaaFrame = loaded;
  const cache = r.cache, device = r.device, post = r.post;
  beginLoad(cache);
  try {
    const velocity = editedCache(cache, editedDevice(device, (text) => (text.includes(MOTION_ALONE) ? velocityDepthWgsl(text) : text), (d) => ({
      ...d,
      fragment: d.fragment && {
        ...d.fragment,
        targets: [...d.fragment.targets].map((t) => (t?.format === 'rg16float' ? { ...t, format: VELOCITY_FORMAT } : t)),
      },
    })));
    const uniform: GPUBindGroupLayoutEntry = { binding: 0, visibility: COMPUTE, buffer: { type: 'uniform' } };
    const texture = (binding: number, sampleType: GPUTextureSampleType = 'unfilterable-float'): GPUBindGroupLayoutEntry =>
      ({ binding, visibility: COMPUTE, texture: { sampleType } });
    const storage = (binding: number, format: GPUTextureFormat): GPUBindGroupLayoutEntry =>
      ({ binding, visibility: COMPUTE, storageTexture: { access: 'write-only', format } });
    const prepareLayout = bindGroupLayout(cache, 'post.upscale.prepare', [
      uniform, texture(1, 'depth'), texture(2), texture(3), storage(4, 'r32float'), storage(5, 'rgba16float'),
    ]);
    const accumulateLayout = bindGroupLayout(cache, 'post.upscale.accumulate', [
      uniform, texture(1, 'float'), texture(2), texture(3, 'float'), texture(4, 'uint'),
      { binding: 5, visibility: COMPUTE, sampler: { type: 'filtering' } }, storage(6, 'rgba16float'), storage(7, 'r32uint'),
    ]);
    // The pipeline cache holds render pipelines; these two count as it counts them.
    const make = (name: string, code: string, layout: GPUBindGroupLayout, entryPoint: string): Promise<GPUComputePipeline> => {
      if (cache.frozen && cache.loading === 0) cache.lateCreations++;
      cache.pipelineCount++;
      return device.createComputePipelineAsync({
        label: name, layout: pipelineLayout(cache, name, [layout]), compute: { module: shaderModule(cache, name, code), entryPoint },
      });
    };
    const dofLayout = bindGroupLayout(cache, 'post.upscale.dof', [
      { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 3, visibility: FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 6, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    ]);
    const dofPrefilter = (): Promise<GPURenderPipeline> => {
      const module = shaderModule(cache, 'post.upscale.dof', upscaleDofWgsl());
      return renderPipeline(cache, 'post.upscale.dof', {
        layout: pipelineLayout(cache, 'post.upscale.dof', [dofLayout]),
        vertex: { module, entryPoint: 'vs_fullscreen' },
        fragment: { module, entryPoint: 'fs_dof_prefilter', targets: [{ format: 'rgba16float' }] },
        primitive: { topology: 'triangle-list' },
      });
    };
    const [prepared, accumulate, prefilter] = await Promise.all([
      make('post.upscale.prepare', UPSCALE_PREPARE_WGSL, prepareLayout, 'cs_prepare'),
      make('post.upscale.accumulate', UPSCALE_ACCUMULATE_WGSL, accumulateLayout, 'cs_accumulate'),
      post.knobs.depthOfField ? dofPrefilter() : null,
    ]);
    const sampler = device.createSampler({ label: 'upscale history', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    /**
     * Compiles the pipelines of the scene's materials from the biased text, puts them where the stock ones are and records
     * its static bundles again. Load time; a variant an edit adds later keeps the stock text, so has no bias.
     */
    const biased = new Set<string>(), seen = new WeakSet<RenderScene>();
    let biasCache: PipelineCache | null = null, biasModule: GPUShaderModule | null = null;
    const biasScene = async (s: RenderScene): Promise<void> => {
      seen.add(s);
      const frameSet = s.frameSet, table = pipelinesFor(r.forward, frameSet), todo: number[] = [];
      table.pages.forEach((page, p) => page.forEach((_, i) => {
        const variant = p * 256 + i;
        if (!biased.has(`${frameSet}:${variant}`)) todo.push(variant);
      }));
      if (todo.length > 0) {
        biasCache ??= editedCache(cache, editedDevice(device, (text) => materialBiasWgsl(text, 'upscale: material bias'), (d) => d));
        biasModule ??= shaderModule(biasCache, `forward${frameSetName(FRAME_TYPICAL)}`, frameSpecializedWgsl(forwardWgsl, FRAME_TYPICAL, 'forward'));
        const shadow: ForwardPipelines = { ...r.forward, cache: biasCache, module: biasModule, pipelines: new PipelineTable(), byFrame: new Map() };
        // The biased pipelines write what the scene's own do.
        pipelinesFor(shadow, frameSet).inputs = table.inputs;
        await ensureForwardVariants(shadow, todo, frameSet);
        const made = pipelinesFor(shadow, frameSet);
        for (const variant of todo) {
          table.set(variant, made.get(variant)!);
          biased.add(`${frameSet}:${variant}`);
        }
      }
      if (!s.mem.released) recordStatics(device, s);
    };
    // An edit on its way recorded its statics with the pipelines it found, so the bias waits for it to be published.
    const biasDrawn = async (s: RenderScene): Promise<void> => {
      seen.add(s);
      const place = joinSceneLine(s);
      beginLoad(cache);
      try {
        if (place.ahead !== null) await place.ahead;
        await biasScene(s);
      } catch (error) {
        r.reportError(`upscaler: ${String(error)}`);
      } finally {
        endLoad(cache);
        place.leave();
      }
    };

    const shared: Shared = {
      r, velocity, prepared, accumulate, prefilter, prepareLayout, accumulateLayout, dofLayout, sampler, copies: stock, bias: biasScene, biasDrawn, seen, held: new Map(),
    };
    const { width, height } = r.gpu.canvas;
    const main = await createInstance(shared, { post, mem, stock, handle, status: handle, report: () => {}, width, height });
    // In the scene's line (scene-line.ts) until post.taa is set: what moves the scene's frame set waits, and then finds the
    // upscaler attached (frame-extension.ts refuses it), or goes first, and the bias is made for the set it left.
    const place = joinSceneLine(scene);
    let views: ReturnType<typeof upscaleViews>;
    try {
      if (place.ahead !== null) await place.ahead;
      await main.front.forScene(scene);
      // First-person layers made before, on any scene of the engine, draw their motion with the upscaler's movers too.
      for (const layer of r.firstPersonLayers ?? []) for (const tf of main.front.under!) await layer.prepareMovers(tf);
      await shaderChecks(cache);
      if (mem.released || r.mem.released) fail('createUpscaler: the scene was destroyed while the upscaler loaded');

      views = upscaleViews(shared, mem, handle);
      (main.front as { views?: TaaFrame['views'] }).views = views.frame;
      post.taa = main.front;
    } finally {
      place.leave();
    }
    return () => {
      views.detach();
      main.detach();
    };
  } finally {
    endLoad(cache);
  }
}

/** One upscaled camera view: its scope, released with its list, and its instance once made. */
interface ViewEntry {
  instance: { front: TaaFrame; detach: () => void } | null;
  /** Its making failed: it stays as without the upscaler. */
  failed: boolean;
  readonly list: GpuMemory;
  readonly own: GpuMemory;
  readonly marker: OwnedGpuObject;
}

/**
 * The camera views of Engine.frameViews: each canvas view without a resolve of its own (temporalScale) and without
 * `upscale: false` gets an instance, made at its first frame, in list order. `frame` runs before a list's views draw.
 */
function upscaleViews(shared: Shared, mem: GpuMemory, handle: UpscalerState): { frame: (list: object) => void; detach: () => void } {
  const { r } = shared, cache = r.cache;
  const entries = new Map<PostChain, ViewEntry>();
  let queue = Promise.resolve();
  /** The handle says what the last canvas views of a list did: drawn by the upscaler if any was, else why not. */
  const report = (status: UpscalerStatus): void => {
    if (status.active) handle.active = true;
    handle.reason = handle.active || !handle.enabled ? '' : status.reason;
  };

  const make = (list: RenderViews, post: PostChain, status: UpscalerStatus, size: { width: number; height: number }): ViewEntry => {
    const own = createMemory(mem);
    const marker = {
      label: 'upscaler view',
      destroy: () => {
        releaseScope(own);
        entries.delete(post);
      },
    } as unknown as OwnedGpuObject;
    record(list.mem, marker, COUNT_NONE, 0);
    const entry: ViewEntry = { instance: null, failed: false, list: list.mem, own, marker };
    entries.set(post, entry);
    const scene = list.scene!, { width, height } = size;
    queue = queue.then(async () => {
      if (own.released || r.mem.released) return;
      beginLoad(cache);
      try {
        const made = await createInstance(shared, { post, mem: own, stock: null, handle, status, report: () => report(status), width, height });
        await made.front.forScene(scene);
        if (!own.released) entry.instance = made;
      } catch (error) {
        // A list released meanwhile takes what was being made with it.
        if (own.released || r.mem.released) return;
        entry.failed = true;
        r.reportError(`upscaler: ${String(error)}`);
      } finally {
        endLoad(cache);
      }
    });
    return entry;
  };

  return {
    frame(object) {
      const list = object as RenderViews;
      let first = true;
      for (let i = 0; i < list.slots.length; i++) {
        const spec = list.specs[i];
        if (spec.destination !== CANVAS) continue;
        if (first) {
          first = false;
          handle.active = false; handle.reason = ''; handle.mipBias = 0;
        }
        const view = list.slots[i].r, status = handle.status(view.record!);
        if (spec.temporalScale !== undefined || spec.upscale === false) {
          status.reason = spec.temporalScale !== undefined ? 'temporal-view' : 'off';
          report(status);
          continue;
        }
        const entry = entries.get(view.post) ?? make(list, view.post, status, list.plan.rects[i]);
        if (entry.instance !== null) view.post.taa = entry.instance.front;
        else {
          status.reason = !handle.enabled ? '' : entry.failed ? 'failed' : 'loading';
          report(status);
        }
      }
    },
    detach() {
      for (const entry of entries.values()) {
        entry.instance?.detach();
        // Its destroy drops the entry.
        release(entry.list, entry.marker);
      }
    },
  };
}

/** Records the scene's static chunk bundles again, in place, from the pipelines its table holds now. */
function recordStatics(device: GPUDevice, scene: RenderScene): void {
  const world = scene.world;
  const record = (list: DrawList, chunk: number, bundles: GPURenderBundle[] | null, opaque: boolean): void => {
    if (bundles === null) return;
    const resources = scene.edits?.statics.chunkResources[chunk] ?? world.resources;
    const colorFormats = (opaque ? resources.pipelines.inputs?.formats(scene.colorFormat) : undefined) ?? [scene.colorFormat];
    const encoder = device.createRenderBundleEncoder({ label: `static.chunk${chunk}.biased`, colorFormats, depthStencilFormat: DEPTH_FORMAT });
    encodeDraws(encoder, list, 0, list.count, resources);
    bundles[0] = encoder.finish();
  };
  for (let c = 0; c < world.chunkCount; c++) {
    record(world.casterLists[c], c, world.opaqueBundles[c], true);
    record(world.blendLists[c], c, world.blendBundles[c], false);
  }
}
