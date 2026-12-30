// Temporal antialiasing in the WebGPU renderer (engine.post.taa), loaded by dynamic import the first time
// a scene or a frame turns it on, so a start without it fetches none of it: what the renderer and the post chain do
// for it on the start is a call into this module each. Per frame:
//   - the jitter (taa-math.ts taaJitter, indexed by frames since the last reset) goes into the frame uniform's
//     projection, view-projection and inverse only (taa-math.ts taaBeginFrame): the Camera stays unjittered, so culling,
//     cascade fits, clusters, particles, anchors and picking do not move;
//   - after the main pass and the depth resolve, the velocity target gets the camera's motion for every pixel from the
//     single-sample scene depth (shaders/taa-velocity.wgsl.ts);
//   - the resolve (taa.ts) reads the scene colour, depth, velocity and its history and writes the next history, which
//     a copy puts back into the scene colour in its format, where depth of field, bloom and the output pass read it.
// History starts afresh on the first frame after TAA turns on, a resize or a change of the render rectangle (render
// scale, dynamic resolution), another scene or camera, a switch between perspective and orthographic projection, and
// a cut (Engine.cut). Per frame nothing is allocated.

import velocityWgsl from '../../shaders/taa-velocity.wgsl.ts';
import velocityDrawWgsl from '../../shaders/taa-velocity-draw.wgsl.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { release, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import type { Camera } from '../scene-contract/camera.ts';
import {
  createViewRecord,
  type ViewRecordWriter,
  TAA_VELOCITY_PARAMS,
  TAA_VELOCITY_VIEW,
  taaBeginFrame,
  taaSource,
  trackPanels,
  TP_PREV,
  VEL_INV_VIEW_PROJ,
  VEL_PREV_VIEW_PROJ,
  VEL_RECT,
  VV_CURRENT,
  VV_HOOK,
  VV_JITTERED,
  VV_PREVIOUS,
  VV_RECT,
  VV_REGIONS,
  createTaaBornSlots,
  findBornSlots,
  type TaaBornSlots,
} from './taa-math.ts';
import { bindVertices } from './draw-list-webgpu.ts';
import { vertexWindow } from './instance-layout.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from './draw-list.ts';
import { DEPTH_FORMAT, ensureMorphLayouts, materialLayoutFor, type ForwardPipelines } from './forward-pipelines.ts';
import { CUSTOM_VARIANT_FIRST, variantHook, variantWord, variantWord2, hookTools } from './forward-variants.ts';
import { hookStreamLayout, isShaderDef } from './hook-core.ts';
import type { HookDef } from './hooks.ts';
import { FEATURE_STRETCH, hookGroupOf, optional } from './materials.ts';
import type { WebGpuMorphStore } from './morph.ts';
import { F_COUNTS, F_INV_VIEW_PROJ, F_JITTER, F_PROJ, F_SHADOW_ATLAS, F_TIME, F_VIEW_PROJ } from './material-layout.ts';
import { initDepthResolve } from './post-depth-pass.ts';
import type { PostSettings } from './post-settings.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import type { Stats } from './stats.ts';
import type { RenderTargets } from './targets.ts';
import { encodeTaaPass, initTaaPass, prepareTaaResolve, releaseTaaPass, resizeTaaPass, type TaaInputs, type TaaPass } from './taa.ts';
import { vertexBufferLayout } from './vertex-layout.ts';

const FRAGMENT = 2;
/** Velocity: pixels of the scene target, current minus previous, y down (taa-math.ts). */
export const TAA_VELOCITY_FORMAT: GPUTextureFormat = 'rg16float';

export interface TaaFrame {
  readonly device: GPUDevice;
  readonly mem: GpuMemory;
  /** The engine's post settings (engine.post), from its load: whether it is on. */
  settings: PostSettings | null;
  readonly pass: TaaPass;
  readonly velocityPipeline: GPURenderPipeline;
  readonly velocityLayout: GPUBindGroupLayout;
  readonly velocityParams: GPUBuffer;
  readonly velocityData: Float32Array;
  readonly copyLayout: GPUBindGroupLayout;
  readonly copyPipelines: Map<GPUTextureFormat, GPURenderPipeline>;
  /** Formats whose copy is being made (taaReady). */
  readonly copyLoading: Set<GPUTextureFormat>;
  readonly copyModule: GPUShaderModule;
  /** A native temporal target uses a separate copy before a downstream view samples its colour. */
  readonly viewCopy: boolean;
  readonly cache: PipelineCache;
  velocity: GPUTexture | null;
  velocityView: GPUTextureView | null;
  velocityDesc: GPURenderPassDescriptor | null;
  velocityGroup: GPUBindGroup | null;
  velocityDepth: GPUTextureView | null;
  readonly copyGroups: [GPUBindGroup | null, GPUBindGroup | null];
  readonly copyFrom: [GPUTextureView | null, GPUTextureView | null];
  copyDesc: GPURenderPassDescriptor | null;
  copyTarget: GPUTextureView | null;
  width: number;
  height: number;
  /** Frames since the history started afresh (0 on a reset frame); indexes the jitter. */
  frames: number;
  /** Start afresh at the next frame (Engine.cut, TAA turned back on). */
  reset: boolean;
  /** The scene of the last frame begun: the movers draw its instances. */
  scene: RenderScene | null;
  /** A single camera's view record (taa-math.ts); a camera view writes its slot's instead. */
  readonly record: ViewRecordWriter;
  /** Last frame's unjittered view-projection, and this frame's resolve uniform's reprojection. */
  readonly prevViewProj: Float32Array;
  readonly reproject: Float32Array;
  readonly jitter: Float32Array;
  /** This frame's jitter in pixels and in NDC. */
  jitterX: number;
  jitterY: number;
  readonly scratch: Float32Array;
  /** This frame's jittered projection, view-projection and inverse (beginTaaFrame). */
  readonly proj: Float32Array;
  readonly viewProj: Float32Array;
  readonly invViewProj: Float32Array;
  /** Moving instances' velocity (shaders/taa-velocity-draw.wgsl.ts), once made (createTaaMovers); null before. */
  movers: TaaMovers | null;
  /** The renderer a failure of what a frame asks for is told to (requested); set once by who made these passes. */
  host: Pick<Renderer, 'reportError' | 'mem' | 'gpu'> | null;
  /** The messages told to it. */
  readonly told: Set<string>;
  /** The frames a stand-in (the upscaler's front) draws with, for what copies their movers: it has none of its own. */
  readonly under?: readonly TaaFrame[];
  /**
   * What the start calls, on this frame: prepareTaaChain, encodeTaaFrame, beginTaaFrame and a cut (Engine.cut). The
   * renderer, the post chain and the backend reach them through the object they hold, so the start names none of
   * this module.
   */
  readonly prepare: (device: GPUDevice, mem: GpuMemory, s: PostSettings, t: RenderTargets) => boolean;
  readonly encode: (encoder: GPUCommandEncoder, t: RenderTargets) => void;
  readonly begin: (record: ViewRecordWriter, scene: RenderScene, camera: Camera, rw: number, rh: number, f: Float32Array, st: Stats['taa'], on: boolean) => void;
  /** 0 for a single camera, otherwise this view's fixed input scale. */
  viewScale: number;
  /** The resolve's output width when it upscales, else 0 (taa-math.ts TaaClock.outputWidth). */
  outputWidth: number;
  previousDepth: GPUTexture | null;
  /** The resolve's inputs and the previous depth's copy, filled in each frame (encodeTaaFrame). */
  readonly inputs: { -readonly [K in keyof TaaInputs]: TaaInputs[K] };
  readonly depthCopy: { readonly from: GPUTexelCopyTextureInfo; readonly to: GPUTexelCopyTextureInfo; readonly size: [number, number] };
  readonly snapshot: (scene: RenderScene, hold?: boolean) => void;
  /** Set on the canvas's by zorzajs/upscale: told a list of camera views before they draw (views-webgpu.ts). */
  readonly views?: (list: object) => void;
  readonly cut: () => void;
  /** Drop only this scene's references in the history and in the movers' previous pose. */
  readonly releaseScene: (scene: RenderScene) => void;
  /**
   * Makes the movers' pipelines of a new scene's kinds as load work (renderer.ts createRenderScene). An edit that adds a
   * reactive material says so in `marked`, for an upscaler's mark pass.
   */
  readonly forScene: (scene: RenderScene, marked?: boolean) => Promise<void>;
}

/** Creates the passes, the resolve for scene colour `format` (load time; the first scene or frame with TAA on). */
export async function createTaaFrame(
  cache: PipelineCache, mem: GpuMemory, alpha: number | undefined, format: GPUTextureFormat, viewCopy?: (base: string) => string,
): Promise<TaaFrame> {
  const device = cache.device;
  const module = shaderModule(cache, 'post.taa.velocity', velocityWgsl);
  const velocityLayout = bindGroupLayout(cache, 'post.taa.velocity', [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d' } },
  ]);
  const copyLayout = bindGroupLayout(cache, 'post.taa.copy', [
    { binding: 2, visibility: FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  ]);
  const [pass, velocityPipeline] = await Promise.all([
    initTaaPass(cache, mem, alpha === undefined ? { format } : { alpha, format }),
    renderPipeline(cache, 'post.taa.velocity', {
      layout: pipelineLayout(cache, 'post.taa.velocity', [velocityLayout]),
      vertex: { module, entryPoint: 'vs_fullscreen' },
      fragment: { module, entryPoint: 'fs_camera_velocity', targets: [{ format: TAA_VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    }),
  ]);
  const tf: TaaFrame = {
    device, mem, settings: null, pass, velocityPipeline, velocityLayout, copyLayout,
    copyModule: viewCopy ? shaderModule(cache, 'post.taa.copy.view', viewCopy(velocityWgsl)) : module,
    viewCopy: viewCopy !== undefined, cache, copyPipelines: new Map(), copyLoading: new Set(),
    velocityParams: createBuffer(device, mem, 'taa velocity params', TAA_VELOCITY_PARAMS.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
    velocityData: new Float32Array(TAA_VELOCITY_PARAMS.size >> 2),
    velocity: null, velocityView: null, velocityDesc: null, velocityGroup: null, velocityDepth: null,
    copyGroups: [null, null], copyFrom: [null, null], copyDesc: null, copyTarget: null,
    width: 0, height: 0, frames: 0, reset: true, scene: null, record: createViewRecord(),
    prevViewProj: new Float32Array(16), reproject: new Float32Array(16), jitter: new Float32Array(2), jitterX: 0, jitterY: 0,
    scratch: new Float32Array(16), proj: new Float32Array(16), viewProj: new Float32Array(16), invViewProj: new Float32Array(16), movers: null, host: null, told: new Set(),
    prepare: (d, m, s, t) => prepareTaaChain(tf, d, m, s, t),
    encode: (encoder, t) => encodeTaaFrame(tf, encoder, t),
    begin: (record, scene, camera, rw, rh, f, st, on) => beginTaaFrame(tf, record, scene, camera, rw, rh, f, st, on),
    viewScale: 0, outputWidth: 0, previousDepth: null,
    inputs: { color: null!, format: 'rgba16float', depth: null!, velocity: null!, renderWidth: 0, renderHeight: 0, reproject: null!, reset: false },
    depthCopy: { from: { texture: null! }, to: { texture: null! }, size: [0, 0] },
    snapshot: (scene, hold) => { if (tf.movers !== null) snapshotTaaPrevious(tf, tf.movers, scene, hold); },
    cut: () => { tf.reset = true; tf.record.invalidate('cut'); },
    releaseScene(scene) {
      tf.record.releaseScene(scene);
      if (tf.scene === scene) tf.scene = null;
      if (tf.movers?.born.set === scene.dynamic) {
        tf.movers.born.set = null;
        tf.movers.held = null;
      }
    },
    forScene: (scene) => moversForScene(tf, scene),
  };
  return tf;
}

/** Floats of the movers' uniform: jittered, current and previous view-projection, rect, the copies' regions (u32), hook. */

/**
 * The movers' pass: its pipelines by kind (MOVER_*), made on demand, and last frame's transform slots, joint rows and
 * morph blocks, in three regions of one buffer (copied before this frame's upload, snapshotTaaPrevious).
 */
export interface TaaMovers {
  /** A first-person layer's own movers (first-person.ts): a suffix of their pipelines, depth writes and their text. */
  readonly tag?: string;
  readonly write?: boolean;
  readonly text?: string;
  readonly module: GPUShaderModule;
  readonly forward: ForwardPipelines;
  readonly layout: GPUPipelineLayout;
  readonly pipelines: Map<number, GPURenderPipeline>;
  /** Kinds whose pipeline is being made. */
  readonly pending: Set<number>;
  /** A vertex hook's pipelines by hook id × 4 + layout and stretch bits (hooks.ts hookMoversWgsl), and those being made. */
  readonly hookPipelines: Map<number, GPURenderPipeline>;
  readonly hookPending: Set<number>;
  /** The frame uniform's data (beginTaaFrame): a vertex hook's time and strides, written by the time the movers draw. */
  frame: Float32Array | null;
  /** The same words as integers: the material count (counts.w) is a u32 the renderer writes through its u32 view. */
  frameU32: Uint32Array | null;
  readonly viewGroup: GPUBindGroup;
  readonly viewParams: GPUBuffer;
  readonly viewData: Float32Array;
  readonly viewU32: Uint32Array;
  readonly emptyGroup: GPUBindGroup;
  readonly viewLayout: GPUBindGroupLayout;
  readonly emptyLayout: GPUBindGroupLayout;
  readonly prevLayout: GPUBindGroupLayout;
  /** Last frame's copies, and the byte sizes of the transforms, joints and morph blocks they were made for. */
  prev: GPUBuffer | null;
  readonly prevSizes: [number, number, number];
  prevGroup: GPUBindGroup | null;
  /** Slots whose copy holds no previous transform of their instance, and the zeros written over them. */
  readonly born: TaaBornSlots;
  readonly zeros: Float32Array;
  /** The copy's command buffer, submitted on its own (snapshotTaaPrevious). */
  readonly submitList: GPUCommandBuffer[];
  /** The transform buffer a copy held for the camera's next frame was taken from, else null. */
  held: GPUBuffer | null;
  desc: GPURenderPassDescriptor | null;
  descDepth: GPUTextureView | null;
  descColor: GPUTextureView | null;
}

/** A draw's movers pipeline: bit 0 skinned, bit 1 stretched (per-axis scale), bit 2 morph targets. */
const MOVER_SKINNED = 1, MOVER_STRETCH = 2, MOVER_MORPH = 4;
/** Rigid unjittered panels use the static vertex layout and the same depth test as other movers. */
const PANEL = 8, FIXED_PANEL = 16;
/** The movers' depth state, before a material's own bias (render-states.ts mover). */
const moverDepth = (write: boolean): GPUDepthStencilState => ({ format: DEPTH_FORMAT, depthWriteEnabled: write, depthCompare: 'greater-equal', depthBias: 64, depthBiasSlopeScale: 1 });
/** The most transform slots one write of zeros covers (zeroBornSlots). */
const BORN_RUN = 64;

/**
 * Makes the passes and their copy into `format` (the scene colour's) into the post chain's `taa`, as load work:
 * renderer.ts loadTaa, once this module is in.
 */
export async function loadTaaFrame(r: Renderer, format: GPUTextureFormat, viewCopy?: (base: string) => string): Promise<void> {
  if (r.mem.released) return;
  const cache = r.cache;
  beginLoad(cache);
  try {
    // Startup publishes its own depth pass (or null). Wait for it before supplying the
    // missing MSAA resolve on tiers without depth of field.
    const [tf] = await Promise.all([createTaaFrame(cache, r.mem, r.post.settings.taaBlend, format, viewCopy), r.startup]);
    if (r.mem.released) return;
    const [, , depth] = await Promise.all([prepareTaaCopy(tf, format), createTaaMovers(tf, r.mem, r.forward),
      r.targets.sampleCount > 1 && !r.post.depth ? initDepthResolve(cache) : null]);
    r.post.depth ??= depth;
    tf.settings = r.post.settings;
    tf.host = r;
    if (!r.mem.released) r.post.taa = tf;
  } finally {
    endLoad(cache);
  }
}

/**
 * Makes the movers' module and the pipelines of plain static and skinned draws, with the scene draws' group 2 layout
 * (forward-pipelines.ts drawLayout): load work, once. The others are made by the first frame that draws their kind
 * (requestMover). Their pass tests the scene depth without writing it, a small bias towards the eye letting a mover
 * through over its own depth, which another program drew.
 */
export async function createTaaMovers(tf: TaaFrame, mem: GpuMemory, forward: ForwardPipelines): Promise<void> {
  if (tf.movers !== null) return;
  const cache = tf.cache, device = tf.device;
  const module = shaderModule(cache, 'post.taa.movers', velocityDrawWgsl);
  const viewLayout = bindGroupLayout(cache, 'post.taa.movers.view', [{ binding: 0, visibility: 1 | FRAGMENT, buffer: { type: 'uniform' } }]);
  const emptyLayout = bindGroupLayout(cache, 'post.taa.movers.empty', []);
  const prevLayout = bindGroupLayout(cache, 'post.taa.movers.previous', [{ binding: 0, visibility: 1, buffer: { type: 'read-only-storage' } }]);
  const layout = pipelineLayout(cache, 'post.taa.movers', [viewLayout, emptyLayout, forward.drawLayout, prevLayout]);
  const viewParams = createBuffer(device, mem, 'taa movers view', TAA_VELOCITY_VIEW.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const viewData = new Float32Array(TAA_VELOCITY_VIEW.size >> 2);
  const m: TaaMovers = {
    module, forward, layout, pipelines: new Map(), pending: new Set(), hookPipelines: new Map(), hookPending: new Set(), frame: null, frameU32: null,
    viewParams, viewData, viewU32: new Uint32Array(viewData.buffer),
    viewGroup: device.createBindGroup({ label: 'taa movers view', layout: viewLayout, entries: [{ binding: 0, resource: { buffer: viewParams } }] }),
    emptyGroup: device.createBindGroup({ label: 'taa movers empty', layout: emptyLayout, entries: [] }),
    viewLayout, emptyLayout, prevLayout, prev: null, prevSizes: [-1, -1, -1], prevGroup: null, born: createTaaBornSlots(), zeros: new Float32Array(BORN_RUN * 8), submitList: [null!], held: null, desc: null, descDepth: null, descColor: null,
  };
  await Promise.all([makeMover(tf, m, 0), makeMover(tf, m, MOVER_SKINNED)]);
  tf.movers = m;
}

/** The pipeline of one kind (MOVER_*): the morph ones under the morph draw layout (forward-pipelines.ts ensureMorphLayouts). */
/** Exported, like moversForScene, for a first-person layer's own movers. */
export async function makeMover(tf: TaaFrame, m: TaaMovers, kind: number): Promise<void> {
  const cache = tf.cache, skinned = (kind & MOVER_SKINNED) !== 0, stretch = (kind & MOVER_STRETCH) !== 0, morph = (kind & MOVER_MORPH) !== 0;
  const layout = morph
    ? pipelineLayout(cache, 'post.taa.movers.morph', [m.viewLayout, m.emptyLayout, ensureMorphLayouts(m.forward), m.prevLayout])
    : m.layout;
  const name = `${skinned ? 'skinned' : 'static'}${morph ? '.morph' : ''}${stretch ? '.stretch' : ''}`;
  const panel = kind & (PANEL | FIXED_PANEL);
  const suffix = panel === FIXED_PANEL ? '.fixed-panel' : panel === PANEL ? '.panel' : '';
  const depthStencil = moverDepth(m.write === true), state = optional.m?.render?.mover(depthStencil, kind) ?? '';
  m.pipelines.set(kind, await renderPipeline(cache, `post.taa.movers.${name}${suffix}${state}${m.tag ?? ''}`, {
    layout,
    vertex: {
      module: m.module, entryPoint: `vs_velocity_${name.split('.').join('_')}`,
      ...(suffix ? { constants: { PANEL: panel === FIXED_PANEL ? 2 : 1 } } : {}),
      buffers: [vertexBufferLayout(skinned ? 'skinned' : 'static')],
    },
    fragment: { module: m.module, entryPoint: 'fs_velocity', targets: [{ format: TAA_VELOCITY_FORMAT }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil,
  }));
  m.pending.delete(kind);
}

/**
 * The kinds a scene's dynamic set draws besides the plain ones: with morph targets and with stretched instances, and
 * both, static and skinned, and its vertex hooks' draws of each layout they draw. Load work, so that the scene's
 * first frame draws every mover.
 */
export async function moversForScene(tf: TaaFrame, scene: RenderScene): Promise<void> {
  const m = tf.movers;
  if (m === null) return;
  const dyn = scene.dynamic, kinds: number[] = [];
  if (tf.viewScale === 1 && scene.viewTargets.length) {
    for (const k of [PANEL, FIXED_PANEL]) if (!m.pipelines.has(k) && !m.pending.has(k)) { m.pending.add(k); kinds.push(k); }
  }
  // With the render states the page has met, whose draws take movers of their own: the plain ones too.
  const states = optional.m?.render?.kinds() ?? [0];
  for (const k of [0, MOVER_STRETCH, MOVER_MORPH, MOVER_MORPH | MOVER_STRETCH]) {
    if ((k & MOVER_STRETCH) !== 0 && dyn.st === null) continue;
    if ((k & MOVER_MORPH) !== 0 && dyn.morph === null) continue;
    for (const s of states) for (const kind of [s | k, s | k | MOVER_SKINNED]) if (!m.pipelines.has(kind) && !m.pending.has(kind)) { m.pending.add(kind); kinds.push(kind); }
  }
  // The engine's vertex hooks (the scene's are registered as it loads), static and skinned, as the depth pipelines of
  // a hook's casters are made for every base variant (shadow-pipelines.ts ensureShadowHook).
  const hooked: Promise<void>[] = [];
  const stretch = scene.arena.twinGeometry.some(first => first >= 0);
  for (const def of m.forward.hooks.list) {
    if (def === null || !def.vertex || isShaderDef(def)) continue;
    for (const s of states) for (let kind = 0; kind < (stretch ? 4 : 2); kind++) {
      const made = requestHookMover(tf, m, def, s | kind);
      if (made !== null) hooked.push(made);
    }
  }
  if (kinds.length === 0 && hooked.length === 0) return;
  beginLoad(tf.cache);
  try {
    await Promise.all([...kinds.map((kind) => makeMover(tf, m, kind)), ...hooked]);
  } finally {
    endLoad(tf.cache);
  }
}

/**
 * A pipeline a frame asked for and nothing awaits: a failure is told to the engine's error report once, and not after
 * the engine is destroyed or its device lost. What failed stays asked for, so it is not made again.
 */
function requested(tf: TaaFrame, made: Promise<void>, what: string): void {
  made.catch((error: unknown) => {
    const host = tf.host;
    if (host === null || host.mem.released || host.gpu.lost) return;
    const message = `engine.post.taa: could not make ${what} (${error instanceof Error ? error.message : String(error)})`;
    if (tf.told.has(message)) return;
    tf.told.add(message);
    host.reportError(message);
  });
}

/**
 * Starts making a kind's pipeline as load work, for a kind no scene asked for when it loaded (TAA turned on after):
 * its draws are skipped (they keep the camera's motion) until it is in.
 */
function requestMover(tf: TaaFrame, m: TaaMovers, kind: number): void {
  if (m.pending.has(kind)) return;
  m.pending.add(kind);
  beginLoad(tf.cache);
  requested(tf, makeMover(tf, m, kind).finally(() => endLoad(tf.cache)), 'the pipeline of moving instances');
}

/**
 * The pipeline of a vertex hook's draws of one layout (hooks.ts hookMoversWgsl): group 1 the material's group in the
 * layout its casters' depth pipelines use (shadow-pipelines.ts ensureShadowHook, MaterialSet.shadowBindGroups), its
 * attributes' stream at slot 1.
 */
async function makeHookMover(tf: TaaFrame, m: TaaMovers, def: HookDef, kind: number): Promise<void> {
  const cache = tf.cache, group = hookGroupOf(def), skinned = (kind & MOVER_SKINNED) !== 0;
  const stretch = (kind & MOVER_STRETCH) !== 0, name = `post.taa.movers.hook${def.id}${stretch ? '.stretch' : ''}${m.tag ?? ''}`;
  const module = shaderModule(cache, name, hookTools().hooks.hookMoversWgsl(m.text ?? velocityDrawWgsl, def, stretch));
  const pl = pipelineLayout(cache, `post.taa.movers.hook${group === 0 ? '' : `.g${group}`}`, [
    m.viewLayout, group === 0 ? m.forward.materialLayout : materialLayoutFor(m.forward, group), m.forward.drawLayout, m.prevLayout,
  ]);
  const vertices = vertexBufferLayout(skinned ? 'skinned' : 'static');
  const key = kind << 16 | def.id;
  const depthStencil = moverDepth(m.write === true), state = optional.m?.render?.mover(depthStencil, kind) ?? '';
  m.hookPipelines.set(key, await renderPipeline(cache, `${name}.${skinned ? 'skinned' : 'static'}${state}`, {
    layout: pl,
    vertex: { module, entryPoint: `vs_velocity_${skinned ? 'skinned' : 'static'}_hook`, buffers: def.attributes.length > 0 ? [vertices, hookStreamLayout(def)] : [vertices] },
    fragment: { module, entryPoint: 'fs_velocity', targets: [{ format: TAA_VELOCITY_FORMAT }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil,
  }));
  m.hookPending.delete(key);
}

/** Starts making a vertex hook's pipeline of a layout as load work (requestMover's way); returns the promise, or null. */
function requestHookMover(tf: TaaFrame, m: TaaMovers, def: HookDef, kind: number): Promise<void> | null {
  const key = kind << 16 | def.id;
  if (m.hookPipelines.has(key) || m.hookPending.has(key)) return null;
  m.hookPending.add(key);
  beginLoad(tf.cache);
  return makeHookMover(tf, m, def, kind).finally(() => endLoad(tf.cache));
}

/**
 * Copies the scene's transform slots, joint rows and dynamic morph blocks, as the GPU holds them before this frame's
 * upload, into the previous ones (three regions of one buffer, their bounds in the movers' uniform): a command buffer
 * of its own, submitted before the frame's writes, which the queue runs after it. With `hold` (a view list's frame,
 * before its upload) the copy is kept for the camera's next frame. The copy grows with the buffers; a
 * slot past it, like one that took a new instance (zeroed here), has no previous transform (the shader).
 */
function snapshotTaaPrevious(tf: TaaFrame, m: TaaMovers, scene: RenderScene, hold = false): void {
  const device = tf.device, transforms = scene.dynamic.stores.transformBuffer, joints = scene.jointBuffer;
  // WebGPU's morph store (morph.ts createWebGpuMorphStore).
  const morph = (scene.dynamic.morph?.store as WebGpuMorphStore | undefined)?.buffer ?? null;
  const t = transforms.size, j = joints.size, b = morph === null ? 0 : morph.size, sizes = m.prevSizes;
  let stale = m.held !== transforms;
  if (m.prev === null || sizes[0] !== t || sizes[1] !== j || sizes[2] !== b) {
    stale = true;
    release(tf.mem, m.prev);
    m.prev = createBuffer(device, tf.mem, 'taa previous', t + j + b, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    sizes[0] = t; sizes[1] = j; sizes[2] = b;
    m.prevGroup = device.createBindGroup({ label: 'taa previous', layout: m.prevLayout, entries: [{ binding: 0, resource: { buffer: m.prev } }] });
    const u = m.viewU32;
    u[VV_REGIONS] = t / 16; u[VV_REGIONS + 1] = (t + j) / 16; u[VV_REGIONS + 2] = (t + j + b) / 16;
  }
  if (stale) {
    const e = device.createCommandEncoder();
    e.copyBufferToBuffer(transforms, 0, m.prev, 0, t);
    e.copyBufferToBuffer(joints, 0, m.prev, t, j);
    if (morph !== null) e.copyBufferToBuffer(morph, 0, m.prev, t + j, b);
    m.submitList[0] = e.finish();
    device.queue.submit(m.submitList);
    m.submitList[0] = null!;
  }
  m.held = hold ? transforms : null;
  zeroBornSlots(tf, m, scene, t);
}

/** Zeros the new instances' slots in the copy of the transforms (`bytes` long), a write for each run of slots. */
function zeroBornSlots(tf: TaaFrame, m: TaaMovers, scene: RenderScene, bytes: number): void {
  const born = m.born;
  findBornSlots(born, scene.dynamic);
  for (let k = 0; k < born.count;) {
    const first = born.list[k];
    let n = 1;
    while (n < BORN_RUN && k + n < born.count && born.list[k + n] === first + n) n++;
    k += n;
    const slots = Math.min(n, Math.floor(bytes / 32) - first);
    // 8 floats a slot; the offsets of writeBuffer's data are in elements.
    if (slots > 0) tf.device.queue.writeBuffer(m.prev!, first * 32, m.zeros, 0, slots * 8);
  }
}

/**
 * Draws the moving instances' velocity over the camera's: the solids of the scene's dynamic list as this frame drew
 * them, each with the pipeline of its kind (MOVER_*), group 2 the morph draw group for meshes with targets, and a
 * vertex hook's draws with its pipeline (the invalid velocity over what they cover), group 1 their material's group, a
 * hook that only shades as a plain mover. Allocation-free once every kind drawn has its pipeline.
 */
export function encodeTaaMovers(tf: TaaFrame, encoder: GPUCommandEncoder, depth: GPUTextureView, rw: number, rh: number): void {
  const m = tf.movers, scene = tf.scene;
  if (m === null || scene === null || m.prevGroup === null) return;
  const dyn = scene.dynamic, end = dyn.glassStart;
  // A static placement can still animate its vertices. Its chunk's current transform table is the one to read.
  const panels = scene.viewTargets.length > 0 && trackPanels(tf);
  const chunks = scene.materials.hasVertexHooks || panels ? scene.vis.visibleCount : 0;
  if (end <= 0 && chunks === 0) return;
  // A vertex hook's time, material stride and instance fields' stride (the forward's frame.time.x, counts.w, shadowAtlas.z),
  // as floats: the shader reads u32(velView.hook.y). counts.w is a u32 word, so it is read as one and stored as its value.
  const v = m.viewData, fr = m.frame, fu = m.frameU32;
  if (fr !== null && fu !== null) { v[VV_HOOK] = fr[F_TIME]; v[VV_HOOK + 1] = fu[F_COUNTS + 3]; v[VV_HOOK + 2] = fr[F_SHADOW_ATLAS + 2]; }
  tf.device.queue.writeBuffer(m.viewParams, 0, v.buffer, v.byteOffset, v.byteLength);
  if (m.desc === null || m.descDepth !== depth || m.descColor !== tf.velocityView) {
    m.desc = {
      label: 'taa movers',
      colorAttachments: [{ view: tf.velocityView!, loadOp: 'load', storeOp: 'store' }],
      depthStencilAttachment: { view: depth, depthReadOnly: true },
    };
    m.descDepth = depth; m.descColor = tf.velocityView;
  }
  const p = encoder.beginRenderPass(m.desc);
  p.setViewport(0, 0, rw, rh, 0, 1);
  p.setScissorRect(0, 0, Math.min(rw, tf.width), Math.min(rh, tf.height));
  p.setBindGroup(0, m.viewGroup);
  p.setBindGroup(3, m.prevGroup);
  if (end > 0) drawMovers(tf, m, scene, p, scene.dynamicResources, dyn.list.data, end, false, panels);
  for (let i = 0; i < chunks; i++) {
    const c = scene.vis.visible[i], list = scene.world.casterLists[c];
    const resources = scene.edits?.statics.chunkResources[c] ?? scene.world.resources;
    drawMovers(tf, m, scene, p, resources, list.data, list.count, true, panels);
  }
  p.end();
}

/** Exported for the first-person layer's own movers (first-person.ts). */
export function drawMovers(
  tf: TaaFrame, m: TaaMovers, scene: RenderScene, p: GPURenderPassEncoder,
  r: RenderScene['dynamicResources'], d: Uint32Array, end: number, statics: boolean, panels: boolean,
): void {
  const g = r.geometry, features = m.forward.features;
  if (!statics) { p.setBindGroup(1, m.emptyGroup); p.setBindGroup(2, r.drawBindGroup); }
  // bound: the kind bound, or -1 − (hook id × 4 + layout and stretch bits) for a hook's pipeline; group1: the material group bound, -1 the empty one.
  let bound = -1 << 20, morphGroup = false, vertexSlot = -1, indexSlot = -1, group1 = -1;
  const groups = scene.materials.shadowBindGroups, hooks = m.forward.hooks.list, streams = r.hookStreams;
  for (let i = 0; i < end; i++) {
    const o = i * DRAW_FIELDS, geo = d[o + D_GEOMETRY], pipeline = d[o + D_PIPELINE];
    const morph = g.morph[geo] !== 0, layout = g.layout[geo];
    const def = pipeline >= CUSTOM_VARIANT_FIRST ? hooks[variantHook(features, pipeline)] : null;
    // A material shader (rung 2) has vertex programs of its own: its draws keep the camera's motion so far.
    if (def !== null && isShaderDef(def)) continue;
    if (statics && !def?.vertex && !def?.unjitter) continue;
    let kind = layout | ((variantWord(features, pipeline) & FEATURE_STRETCH) !== 0 ? MOVER_STRETCH : 0) | (morph ? MOVER_MORPH : 0);
    if (def?.unjitter && panels && kind === 0) kind = statics ? FIXED_PANEL : PANEL;
    else if (statics && !def?.vertex) continue;
    kind |= (variantWord2(features, pipeline) & 0xf80000) >>> 11;
    if (def !== null && def.vertex) {
      const key = kind << 16 | def.id;
      if (-1 - key !== bound) {
        const pl = m.hookPipelines.get(key);
        if (pl === undefined) {
          const made = requestHookMover(tf, m, def, kind);
          if (made !== null) requested(tf, made, `the pipeline of hook '${def.name}' for moving instances`);
          continue;
        }
        if (statics && group1 === -1) p.setBindGroup(2, r.drawBindGroup);
        p.setPipeline(pl);
        bound = -1 - key;
        if (def.attributes.length > 0) vertexSlot = -1;
        if (morphGroup) { p.setBindGroup(2, r.drawBindGroup); morphGroup = false; }
      }
      const b = d[o + D_BIND_GROUP];
      if (b !== group1) { p.setBindGroup(1, groups[b]); group1 = b; }
    } else {
      if (kind !== bound) {
        const pl = m.pipelines.get(kind);
        if (pl === undefined) { requestMover(tf, m, kind); continue; }
        if (statics && group1 === -1) { p.setBindGroup(2, r.drawBindGroup); p.setBindGroup(1, m.emptyGroup); }
        p.setPipeline(pl);
        bound = kind;
        if (morph !== morphGroup) { p.setBindGroup(2, morph ? r.morphDrawBindGroup! : r.drawBindGroup); morphGroup = morph; }
      }
      if (group1 !== -1) { p.setBindGroup(1, m.emptyGroup); group1 = -1; }
    }
    const vs = g.vertexSlot[geo], base = g.baseVertex[geo], window = vertexWindow(base);
    if (vs + window !== vertexSlot) {
      bindVertices(p, r, vs, window);
      // A hook's stream beside that buffer (draw-list-webgpu.ts encodeDraws).
      if (def !== null && def.vertex && def.attributes.length > 0) p.setVertexBuffer(1, streams!.byHook[def.id]![vs]!, window * def.attributeStride);
      vertexSlot = vs + window;
    }
    const is = g.indexSlot[geo];
    if (is !== indexSlot) { p.setIndexBuffer((is < 2 ? r.indexBuffers[is] : r.indexPages![is])!, (is & 1) === 0 ? 'uint16' : 'uint32'); indexSlot = is; }
    // The world's cluster cuts give its own list ranges. Another list (the first-person layer's) draws whole geometry.
    const ranges = d === scene.dynamic.list.data ? scene.dynamic.list.ranges : undefined;
    p.drawIndexed(ranges?.[i * 2 + 1] ?? g.indexCount[geo], d[o + D_INSTANCE_COUNT], ranges?.[i * 2] ?? g.firstIndex[geo], base - window, d[o + D_FIRST_INSTANCE]);
  }
}

/**
 * The resolve for a scene colour format and the copy into it: made once per format, rounding to nearest into
 * rg11b10ufloat (fs_copy_rg11b10).
 */
export async function prepareTaaCopy(tf: TaaFrame, format: GPUTextureFormat): Promise<void> {
  if (tf.copyPipelines.has(format)) return;
  const [copy] = await Promise.all([renderPipeline(tf.cache, `post.taa.copy.${format}${tf.viewCopy ? '.view' : ''}`, {
    layout: pipelineLayout(tf.cache, 'post.taa.copy', [tf.copyLayout]),
    vertex: { module: tf.copyModule, entryPoint: 'vs_fullscreen' },
    fragment: { module: tf.copyModule, entryPoint: format === 'rg11b10ufloat' ? 'fs_copy_rg11b10' : 'fs_copy', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  }), prepareTaaResolve(tf.cache, tf.pass.pipelines, format)]);
  tf.copyPipelines.set(format, copy);
}

/**
 * Whether the resolve can run on `t`: its format's copy is made (else it is made now, as load work, for a frame after:
 * a scene of another colour format) and its depth is readable (else the targets are made again with it at the next
 * frame).
 */
function taaReady(tf: TaaFrame, t: RenderTargets): boolean {
  const format = t.colorFormat;
  if (!tf.copyPipelines.has(format)) {
    if (!tf.copyLoading.has(format)) {
      tf.copyLoading.add(format);
      beginLoad(tf.cache);
      requested(tf, prepareTaaCopy(tf, format).finally(() => endLoad(tf.cache)), `the copy into ${format}`);
    }
    return false;
  }
  if ((t.depth!.usage & GPUTextureUsage.TEXTURE_BINDING) === 0) {
    t.depthReadable = t.remake = true;
    return false;
  }
  return true;
}

/**
 * The post chain's frame preparation (post-chain.ts preparePost): whether the resolve runs this frame (on and ready,
 * taaReady). Running, its targets follow the scene target's size; not, they are freed and the next frame it runs
 * starts afresh.
 */
export function prepareTaaChain(tf: TaaFrame, device: GPUDevice, mem: GpuMemory, s: PostSettings, t: RenderTargets): boolean {
  const on = s.taa && taaReady(tf, t);
  if (on) {
    resizeTaaFrame(device, mem, tf, t.width, t.height);
    const blend = s.taaBlend;
    const current = blend > 0 && blend <= 1 ? blend : 0.1;
    // The target copy already reduces spatial aliasing. Multiply the current-to-history ratio by 9/4 to trade
    // temporal smoothing for faster response when the result can pass through a receiving view's own resolve.
    tf.pass.data[TP_PREV + 2] = tf.viewCopy ? 9 * current / (4 + 5 * current) : current;
  } else if (tf.width !== 0) {
    releaseTaaFrame(mem, tf);
  }
  return on;
}

/** (Re)allocates the history and velocity for the scene target's allocated size; the history starts afresh. */
export function resizeTaaFrame(device: GPUDevice, mem: GpuMemory, tf: TaaFrame, width: number, height: number): void {
  if (width === tf.width && height === tf.height && tf.velocity !== null) return;
  releaseTaaFrame(mem, tf);
  try {
    resizeTaaPass(device, mem, tf.pass, width, height);
    if (tf.viewScale) {
      tf.previousDepth = createTexture(device, mem, {
        label: 'taa previous depth', size: [width, height], format: DEPTH_FORMAT,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }, true);
      tf.pass.previousDepth = tf.previousDepth.createView();
    }
    tf.velocity = createTexture(device, mem, {
      label: 'taa velocity', size: [width, height], format: TAA_VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    }, true);
    tf.velocityView = tf.velocity.createView();
    tf.velocityDesc = { label: 'taa velocity', colorAttachments: [{ view: tf.velocityView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] };
    tf.width = width; tf.height = height;
  } catch (error) {
    // A retry can return to the original size. No history at either size is valid.
    releaseTaaFrame(mem, tf);
    throw error;
  }
}

/** Frees the history and velocity (TAA turned off, the renderer released); the next use starts afresh. */
export function releaseTaaFrame(mem: GpuMemory, tf: TaaFrame): void {
  releaseTaaPass(mem, tf.pass);
  releaseTexture(mem, tf.previousDepth);
  tf.previousDepth = null; tf.pass.previousDepth = null;
  releaseTexture(mem, tf.velocity);
  tf.velocity = null; tf.velocityView = null; tf.velocityDesc = null; tf.velocityGroup = null; tf.velocityDepth = null;
  tf.copyGroups[0] = null; tf.copyGroups[1] = null; tf.copyFrom[0] = null; tf.copyFrom[1] = null; tf.copyDesc = null; tf.copyTarget = null;
  tf.width = 0; tf.height = 0; tf.reset = true;
}

/** Frees everything, the uniforms included (the renderer released). */
export function destroyTaaFrame(mem: GpuMemory, tf: TaaFrame): void {
  releaseTaaFrame(mem, tf);
  const m = tf.movers;
  if (m !== null) { release(mem, m.prev); release(mem, m.viewParams); }
  release(mem, tf.velocityParams);
  release(mem, tf.pass.params);
}

/**
 * The frame's start, after the renderer wrote the camera's fields of the frame uniform `f`. When the resolve runs
 * (`on`), its jittered projection, view-projection and inverse go into `f` over the camera's and the stats get the
 * jitter and the history's frames; when not, the stats are zero. The Camera stays unjittered. The view's `record`,
 * written for this frame, says whether the history may be used.
 */
export function beginTaaFrame(
  tf: TaaFrame, record: ViewRecordWriter, scene: RenderScene, camera: Camera, rw: number, rh: number, f: Float32Array,
  st: Stats['taa'], on: boolean,
): void {
  if (!on) {
    st.historyFrames = st.jitterX = st.jitterY = 0;
    // Turned off, its targets go also when the frame skips the post chain (the direct way), which frees them otherwise.
    if (!tf.settings!.taa && tf.width !== 0) releaseTaaFrame(tf.mem, tf);
    // Spawns go unwatched while off: the next look starts afresh, as that frame's history does.
    if (!tf.settings!.taa && tf.movers !== null) tf.movers.born.set = null;
    return;
  }
  const viewProj = camera.viewProj;
  tf.scene = scene;
  taaBeginFrame(tf, record, camera);
  const jx = 2 * tf.jitterX / rw, jy = -2 * tf.jitterY / rh;
  f.set(tf.viewProj, F_VIEW_PROJ);
  f.set(tf.proj, F_PROJ);
  f.set(tf.invViewProj, F_INV_VIEW_PROJ);
  // The jitter in raster pixels for a material that samples a view target (view-unjitter.ts).
  f[F_JITTER] = tf.jitterX; f[F_JITTER + 1] = tf.jitterY;
  st.historyFrames = tf.frames; st.jitterX = tf.jitterX; st.jitterY = tf.jitterY;
  // The velocity pass: the rectangle, the jitter in NDC, this frame's unjittered inverse and last frame's view-projection.
  const d = tf.velocityData;
  d[VEL_RECT] = rw; d[VEL_RECT + 1] = rh; d[VEL_RECT + 2] = jx; d[VEL_RECT + 3] = jy;
  d.set(tf.scratch, VEL_INV_VIEW_PROJ);
  d.set(tf.prevViewProj, VEL_PREV_VIEW_PROJ);
  // The movers' pass: where the frame drew (jittered), and where each instance is and was (unjittered); last frame's
  // transforms and joints copied before this frame's upload, which comes after this in the frame.
  const m = tf.movers;
  if (m !== null) {
    const v = m.viewData;
    // The renderer's frame uniform is one array for the renderer's life: its u32 view is made once.
    if (m.frame !== f) { m.frame = f; m.frameU32 = new Uint32Array(f.buffer, f.byteOffset, f.length); }
    v.set(tf.viewProj, VV_JITTERED); v.set(viewProj, VV_CURRENT); v.set(tf.prevViewProj, VV_PREVIOUS);
    v[VV_RECT] = rw; v[VV_RECT + 1] = rh;
    if (!tf.viewScale) tf.snapshot(scene);
  }
}

/**
 * Encodes the velocity pass, the resolve and the copy back into the scene colour, from the single-sample scene depth.
 * Allocation-free once the bind groups for these views are made.
 */
export function encodeTaaFrame(tf: TaaFrame, encoder: GPUCommandEncoder, t: RenderTargets): void {
  const device = tf.device, scene = t.sceneView!, format = t.colorFormat, depth = t.sceneDepthView!, rw = t.renderWidth, rh = t.renderHeight;
  device.queue.writeBuffer(tf.velocityParams, 0, tf.velocityData.buffer, tf.velocityData.byteOffset, tf.velocityData.byteLength);
  if (tf.velocityGroup === null || tf.velocityDepth !== depth) {
    tf.velocityGroup = device.createBindGroup({
      label: 'taa velocity', layout: tf.velocityLayout,
      entries: [{ binding: 0, resource: { buffer: tf.velocityParams } }, { binding: 1, resource: depth }],
    });
    tf.velocityDepth = depth;
  }
  const v = encoder.beginRenderPass(tf.velocityDesc!);
  v.setPipeline(tf.velocityPipeline);
  v.setBindGroup(0, tf.velocityGroup);
  v.setScissorRect(0, 0, Math.min(rw, tf.width), Math.min(rh, tf.height));
  v.draw(3);
  v.end();
  encodeTaaMovers(tf, encoder, depth, rw, rh);
  tf.scene?.firstPerson?.velocity(tf, encoder, rw, rh);
  const up = tf.viewScale > 0 && tf.viewScale < 1;
  const ow = up ? t.canvasWidth : rw, oh = up ? t.canvasHeight : rh;
  if (tf.viewScale) taaSource(tf.pass.data, tf, rw, rh, up);
  const inputs = tf.inputs;
  inputs.color = scene; inputs.format = format; inputs.depth = depth; inputs.velocity = tf.velocityView!; inputs.renderWidth = ow; inputs.renderHeight = oh;
  tf.scene?.dynamic.sky?.lock(tf.reproject, tf.viewScale);
  inputs.reproject = tf.reproject; inputs.reset = tf.reset;
  const resolved = encodeTaaPass(tf.pass, encoder, inputs);
  if (tf.previousDepth !== null) {
    // Depth texture copies cover the complete allocation, even for a fractional raster.
    const c = tf.depthCopy;
    c.from.texture = t.sceneDepth!; c.to.texture = tf.previousDepth; c.size[0] = tf.width; c.size[1] = tf.height;
    encoder.copyTextureToTexture(c.from, c.to, c.size);
  }
  tf.reset = false;
  tf.frames++;
  // Back into the scene colour: the bind group of whichever history texture was written.
  const w = tf.pass.views[0] === resolved ? 0 : 1;
  if (tf.copyGroups[w] === null || tf.copyFrom[w] !== resolved) {
    tf.copyGroups[w] = device.createBindGroup({ label: `taa copy ${w}`, layout: tf.copyLayout, entries: [{ binding: 2, resource: resolved }] });
    tf.copyFrom[w] = resolved;
  }
  if (tf.copyDesc === null || tf.copyTarget !== scene) {
    tf.copyDesc = { label: 'taa copy', colorAttachments: [{ view: scene, loadOp: 'load', storeOp: 'store' }] };
    tf.copyTarget = scene;
  }
  const c = encoder.beginRenderPass(tf.copyDesc);
  c.setPipeline(tf.copyPipelines.get(format)!);
  c.setBindGroup(0, tf.copyGroups[w]);
  c.setScissorRect(0, 0, Math.min(ow, tf.width), Math.min(oh, tf.height));
  c.draw(3);
  c.end();
}
