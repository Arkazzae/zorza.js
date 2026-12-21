// The post chain between the main pass and the output pass: dynamic
// resolution, the shared scene depth resolve, depth of field, bloom and auto
// exposure, plus the post uniform and the colour LUT the output pass reads.
// renderer.ts calls three things: initBloomEffect and initDofEffect (their pipelines; the depth resolve is the renderer's),
// preparePost (per frame, before encoding: scale, lazy allocation, uniforms)
// and executePost (per frame, after the main pass). Per-frame work allocates
// nothing; textures are allocated the first frame an effect is on, and on
// resize.

import { issueNow, type Issue, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import type { GpuTimer } from '../gpu/timestamps.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { PASS_TIMERS } from './pass-timers.ts';
import type { QualityKnobs } from './quality.ts';
import { ensureSceneDepth, setRenderSize, type RenderTargets } from './targets.ts';
import {
  createPostFrame, createPostSettings, settingsFlags, writePostUniforms, FLAG_AUTO_EXPOSURE, FLAG_BLOOM, FLAG_DISPLAY_COLOR, FLAG_DOF, FLAG_LUT,
  PostStruct, POST_FLOATS, type PostFrame, type PostSettings,
} from './post-settings.ts';
import { checkColorLut, neutralLut, LUT_DEFAULT_SIZE, type ColorLut } from './post-lut.ts';
import {
  clampDynRes, createDynRes, dynResFrame, dynResSample, fixedRenderScale, MIN_FIXED_SCALE, renderedSize, type DynResConfig, type DynResState,
} from './post-dynres.ts';
import { executeBloomDown, executeBloomUp, initBloomPass, lastBloomDesc, resizeBloomPass, type BloomPass } from './bloom-pass.ts';
import { bindExposurePass, createExposureState, createExposureTarget, executeExposurePass, initExposurePass, type ExposurePass } from './post-exposure-pass.ts';
import { bindDepthResolve, executeDepthResolve, initDepthResolve, type DepthResolvePass } from './post-depth-pass.ts';
import { executeDofPass, initDofPass, resizeDofPass, type DofPass } from './post-dof-pass.ts';
// Temporal antialiasing loads with the first scene or frame that turns it on (renderer.ts loadTaa): types only here.
import type { TaaFrame } from './taa-frame.ts';

/** GPU timer slots of the post passes, by their place in PASS_TIMERS (renderer.ts sizes the timer with PASS_COUNT). */
export const PASS_BLOOM = PASS_TIMERS.indexOf('bloom');
export const PASS_DOF = PASS_TIMERS.indexOf('dof');
export const PASS_DEPTH = PASS_TIMERS.indexOf('depth');
/**
 * The gap of a split main pass (docs/design/20-custom-shaders.md#frame-slots-and-split-main-pass; forward-pass.ts): from the end of part A,
 * whose resolve into opaqueColor is part of it under MSAA, to the beginning of part B. It holds the copy
 * into opaqueColor without MSAA, part A's depth for a part-B reader and the rough glass's mip chain.
 * Its bit is set only on frames that split.
 */
export const PASS_GLASS = PASS_TIMERS.indexOf('glass');
/**
 * The ambient passes (ambient.ts, ARCHITECTURE §23): from the beginning of the first face to the end of the last, on
 * the frames that make the scene's ambient cube; its bit is set only then.
 */
export const PASS_AMBIENT = PASS_TIMERS.indexOf('ambient');
export const PASS_COUNT = PASS_TIMERS.length;

export { MIN_FIXED_SCALE };

interface PassTimestamps {
  begin: GPURenderPassTimestampWrites;
  end: GPURenderPassTimestampWrites;
  both: GPURenderPassTimestampWrites;
}

export interface PostChain {
  readonly settings: PostSettings;
  readonly knobs: QualityKnobs;
  readonly buffer: GPUBuffer;
  readonly f32: Float32Array;
  readonly u32: Uint32Array;
  readonly frame: PostFrame;
  readonly exposureState: GPUBuffer;
  /** The auto exposure meter's attachment (createExposureTarget); null without the bloom chain. */
  readonly exposureTarget: GPUTexture | null;
  readonly black: GPUTextureView;
  readonly dynres: DynResState;
  readonly dynresConfig: DynResConfig;
  bloom: BloomPass | null;
  exposure: ExposurePass | null;
  depth: DepthResolvePass | null;
  dof: DofPass | null;
  /** Temporal antialiasing, once loaded (renderer.ts loadTaa); null before. */
  taa: TaaFrame | null;
  /** The resolve runs this frame (PostSettings.taa, loaded, a frame with a post chain). */
  taaOn: boolean;
  /**
   * The scene's screen hook that reads depth, which runs this frame (screen-depth-pass.ts; the renderer sets it before
   * executePost): after the depth resolve, before the temporal resolve, depth of field and bloom. Null otherwise.
   */
  screenPass: { encode(encoder: GPUCommandEncoder, t: RenderTargets): void } | null;
  /** The view's screen pass chain this frame (screen-chain.ts; set as screenPass is): around the temporal resolve. */
  passes: { encode(encoder: GPUCommandEncoder, t: RenderTargets, after: boolean): void } | null;
  /** Camera cuts so far (Engine.cut), which a pass chain's histories start afresh on. */
  cuts: number;
  lut: GPUTexture;
  lutDesc: GPUTextureDescriptor;
  lutView: GPUTextureView;
  lutSize: number;
  lutNeutral: boolean;
  /** What the output pass binds now; outputDirty asks the renderer to rebuild its bind group. */
  readonly inputs: { postBuffer: GPUBuffer; bloomView: GPUTextureView; lutView: GPUTextureView; dofView: GPUTextureView; exposureState: GPUBuffer };
  outputDirty: boolean;
  /** Resolved for this frame by preparePost. */
  scale: number;
  flags: number;
  /** The main pass must store its depth this frame (a consumer reads the scene depth: depth of field, the temporal resolve). */
  needsDepth: boolean;
  dynresOn: boolean;
  exposureOn: boolean;
  timerSamples: number;
  /** Timer bits of the post passes that ran this frame (the renderer ORs in its own passes). */
  passMask: number;
  readonly ts: { bloom: PassTimestamps; dof: PassTimestamps; depth: PassTimestamps } | null;
}

/** Synchronous part: buffers, the neutral LUT, controller state. */
export function createPostChain(
  device: GPUDevice, mem: GpuMemory, knobs: QualityKnobs, black: GPUTextureView, timer: GpuTimer,
): PostChain {
  const buffer = createBuffer(device, mem, 'post', PostStruct.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const f32 = new Float32Array(POST_FLOATS);
  const exposureState = createExposureState(device, mem);
  const exposureTarget = knobs.bloomMips > 0 ? createExposureTarget(device, mem) : null;
  const lutDesc = lutDescriptor(LUT_DEFAULT_SIZE);
  const lut = createTexture(device, mem, lutDesc);
  const lutView = lut.createView({ dimension: '3d' });
  const neutral = neutralLut(LUT_DEFAULT_SIZE);
  device.queue.writeTexture({ texture: lut }, neutral.data, { bytesPerRow: LUT_DEFAULT_SIZE * 4, rowsPerImage: LUT_DEFAULT_SIZE }, [LUT_DEFAULT_SIZE, LUT_DEFAULT_SIZE, LUT_DEFAULT_SIZE]);
  const writes = (pass: number): PassTimestamps => ({
    begin: { querySet: timer.querySet!, beginningOfPassWriteIndex: pass * 2 },
    end: { querySet: timer.querySet!, endOfPassWriteIndex: pass * 2 + 1 },
    both: { querySet: timer.querySet!, beginningOfPassWriteIndex: pass * 2, endOfPassWriteIndex: pass * 2 + 1 },
  });
  const maxScale = Math.min(1, knobs.maxRenderScale);
  return {
    settings: createPostSettings(), knobs, buffer, f32, u32: new Uint32Array(f32.buffer), frame: createPostFrame(), exposureState, exposureTarget, black,
    dynres: createDynRes(maxScale),
    dynresConfig: { minScale: Math.min(knobs.minRenderScale, maxScale), maxScale, targetMs: 14 },
    bloom: null, exposure: null, depth: null, dof: null, taa: null, taaOn: false, screenPass: null, passes: null, cuts: 0,
    lut, lutDesc, lutView, lutSize: LUT_DEFAULT_SIZE, lutNeutral: true,
    inputs: { postBuffer: buffer, bloomView: black, lutView, dofView: black, exposureState },
    outputDirty: true, scale: maxScale, flags: 0, needsDepth: false, dynresOn: false, exposureOn: false, timerSamples: 0,
    passMask: 0,
    ts: timer.enabled ? { bloom: writes(PASS_BLOOM), dof: writes(PASS_DOF), depth: writes(PASS_DEPTH) } : null,
  };
}

function lutDescriptor(size: number): GPUTextureDescriptor {
  return {
    label: 'colour lut', size: [size, size, size], dimension: '3d', format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  };
}

/** Compiles every post pipeline the knobs allow. Load time. `transparent`: a transparent canvas's variants. */
export async function initPostPipelines(cache: PipelineCache, chain: PostChain, colorFormat: GPUTextureFormat, sampleCount: number, transparent = false): Promise<void> {
  const k = chain.knobs;
  const [, , depth] = await Promise.all([
    initBloomEffect(cache, chain, colorFormat, transparent), initDofEffect(cache, chain),
    k.depthOfField && sampleCount > 1 ? initDepthResolve(cache) : Promise.resolve(null),
  ]);
  chain.depth = depth;
}

/**
 * Bloom and the auto exposure that meters its smallest level, as the knobs allow: both members are set at once, when
 * both are compiled. Until then preparePost runs the frame without them, as with the setting off.
 */
export async function initBloomEffect(
  cache: PipelineCache, chain: PostChain, colorFormat: GPUTextureFormat, transparent = false, issue: Issue = issueNow,
): Promise<void> {
  const k = chain.knobs;
  const [bloom, exposure] = await Promise.all([
    initBloomPass(cache, colorFormat, k.bloomMips, k.bloomDivisor, chain.buffer, transparent, issue),
    // Auto exposure meters the smallest bloom level, so it exists only with the bloom chain.
    chain.exposureTarget !== null ? initExposurePass(cache, chain.exposureTarget, transparent, issue) : Promise.resolve(null),
  ]);
  chain.exposure = bloom ? exposure : null;
  chain.bloom = bloom;
}

/**
 * Depth of field, as the knobs allow. The scene depth resolve it reads (chain.depth) is not part of it: scenes read
 * that depth for other things too, so the renderer makes it with the pipelines every scene waits for.
 */
export async function initDofEffect(cache: PipelineCache, chain: PostChain, issue: Issue = issueNow): Promise<void> {
  chain.dof = chain.knobs.depthOfField ? await initDofPass(cache, chain.buffer, issue) : null;
}

/** Replaces the colour LUT (null = neutral). Not for the frame loop: it uploads, and may reallocate. */
export function setColorLut(device: GPUDevice, mem: GpuMemory, chain: PostChain, lut: ColorLut | null): void {
  const data = lut ?? neutralLut(chain.lutSize);
  checkColorLut(data);
  const n = data.size;
  if (n !== chain.lutSize) {
    releaseTexture(mem, chain.lut);
    chain.lutDesc = lutDescriptor(n);
    chain.lut = createTexture(device, mem, chain.lutDesc);
    chain.lutView = chain.lut.createView({ dimension: '3d' });
    chain.lutSize = n;
    chain.inputs.lutView = chain.lutView;
    chain.outputDirty = true;
  }
  device.queue.writeTexture({ texture: chain.lut }, data.data, { bytesPerRow: n * 4, rowsPerImage: n }, [n, n, n]);
  chain.lutNeutral = lut === null;
}

/**
 * Per frame, before encoding: chooses the render scale (dynamic resolution), sets the rendered
 * sub-rectangle, allocates what newly enabled effects need, and uploads the post uniform.
 * `frameMs` is the last wall-clock frame interval (fallback controller input). Depth of field models a lens
 * (its circle of confusion grows with 1 / distance): an `orthographic` camera has none, so it is skipped.
 */
export function preparePost(
  device: GPUDevice, mem: GpuMemory, chain: PostChain, t: RenderTargets, timer: GpuTimer,
  camera: Camera, time: { readonly dt: number; readonly frame: number }, stats: { readonly frameMs: number }, displayColor = false, screenDepth = false,
): void {
  // The camera, the frame's time and the stats go across the call, not their numbers: a double passed to a function
  // that is not inlined is boxed, every frame.
  const fovY = camera.fovY, near = camera.near, dt = time.dt, frameIndex = time.frame, frameMs = stats.frameMs;
  const orthographic = camera.proj[15] !== 0;
  const s = chain.settings, cfg = chain.dynresConfig, st = chain.dynres;
  const canvasW = t.canvasWidth, canvasH = t.canvasHeight;

  // Render scale.
  cfg.targetMs = s.targetGpuMs > 0 ? s.targetGpuMs : 14;
  if (s.dynamicResolution) {
    if (!chain.dynresOn) {
      chain.dynresOn = true;
      st.scale = chain.scale;
      clampDynRes(st, cfg);
      chain.timerSamples = timer.samples;
    }
    if (timer.enabled) {
      if (timer.samples !== chain.timerSamples) {
        chain.timerSamples = timer.samples;
        dynResSample(st, cfg, timer.spanMs, timer.sampleTag);
      }
    } else {
      dynResFrame(st, cfg, frameMs);
    }
    chain.scale = st.scale;
  } else {
    chain.dynresOn = false;
    // A temporal texture view already carries its validated scale. Reading the fractional override through the
    // inherited settings object here boxes one double per frame on V8. Canvas views still use live post settings.
    chain.scale = t.copySource && chain.taa ? chain.taa.viewScale : fixedRenderScale(s.renderScale, cfg.maxScale);
  }
  const scale = chain.scale;
  if (scale < st.minSeen) st.minSeen = scale;
  setRenderSize(t, renderedSize(canvasW, scale), renderedSize(canvasH, scale));
  timer.frameTag = scale;

  // Effects that can run: requested ∧ allowed by the knobs ∧ resources.
  let flags = settingsFlags(s, t.renderWidth < canvasW || t.renderHeight < canvasH);
  // Metering and bloom require scene-linear radiance. The display fog path writes sRGB ahead of compositing.
  if (displayColor) flags = (flags & ~(FLAG_BLOOM | FLAG_AUTO_EXPOSURE)) | FLAG_DISPLAY_COLOR;
  if (chain.lutNeutral) flags &= ~FLAG_LUT;
  if (!chain.bloom) flags &= ~(FLAG_BLOOM | FLAG_AUTO_EXPOSURE);
  if (!chain.dof || !t.depthReadable || orthographic) flags &= ~FLAG_DOF;

  if ((flags & (FLAG_BLOOM | FLAG_AUTO_EXPOSURE)) !== 0) {
    const bloom = chain.bloom!;
    if (resizeBloomPass(device, mem, bloom, canvasW, canvasH, t.sceneView!)) {
      chain.inputs.bloomView = bloom.views[0];
      chain.outputDirty = true;
    }
    bindExposurePass(device, chain.exposure!, bloom.views[bloom.mips - 1], chain.buffer, chain.exposureState);
  }
  // Temporal antialiasing (taa-frame.ts), once loaded (renderer.ts loadTaa).
  chain.taaOn = chain.taa?.prepare(device, mem, s, t) === true;
  chain.needsDepth = screenDepth || (flags & FLAG_DOF) !== 0 || chain.taaOn;
  t.sceneDepthValid = false;
  if (chain.needsDepth) {
    ensureSceneDepth(device, mem, t);
    if (chain.depth) bindDepthResolve(device, chain.depth, t);
  }
  if ((flags & FLAG_DOF) !== 0) {
    if (resizeDofPass(device, mem, chain.dof!, canvasW, canvasH, t.sceneView!, t.sceneDepthView!)) {
      chain.inputs.dofView = chain.dof!.resultView!;
      chain.outputDirty = true;
    }
  }
  const exposureOn = (flags & FLAG_AUTO_EXPOSURE) !== 0;
  chain.flags = flags;

  const p = chain.frame;
  p.canvasWidth = canvasW; p.canvasHeight = canvasH;
  p.allocWidth = t.width; p.allocHeight = t.height;
  p.renderWidth = t.renderWidth; p.renderHeight = t.renderHeight;
  p.flags = flags;
  p.bloomWidth = chain.bloom ? chain.bloom.width : 0;
  p.bloomHeight = chain.bloom ? chain.bloom.height : 0;
  p.lutSize = chain.lutSize;
  p.frame = frameIndex; p.dt = dt; p.fovY = fovY; p.near = near;
  p.dofSamples = chain.knobs.dofSamples;
  p.exposureReset = exposureOn && !chain.exposureOn;
  chain.exposureOn = exposureOn;
  writePostUniforms(chain.f32, chain.u32, s, p);
  device.queue.writeBuffer(chain.buffer, 0, chain.f32.buffer, 0, PostStruct.size);
}

/**
 * Per frame, after the main pass and before the output pass. With PostSettings.passRepeat > 1
 * (a benchmarking aid) every post pass is encoded that many times, with identical results; only
 * the last repetition writes timestamps.
 */
export function executePost(chain: PostChain, encoder: GPUCommandEncoder, t: RenderTargets): void {
  const flags = chain.flags, ts = chain.ts;
  const reps = Math.max(1, Math.min(64, chain.settings.passRepeat | 0));
  let mask = 0;
  // The scene depth, then a depth hook's pass and the temporal resolve (each writes the scene colour the later passes
  // read), then depth of field.
  if (chain.needsDepth) {
    const depth = chain.depth;
    if (depth) {
      for (let r = 0; r < reps; r++) {
        depth.desc.timestampWrites = ts !== null && r === reps - 1 ? ts.depth.both : undefined;
        executeDepthResolve(depth, encoder, t);
      }
      mask |= 1 << PASS_DEPTH;
    }
    t.sceneDepthValid = true;
  }
  if (chain.screenPass !== null) chain.screenPass.encode(encoder, t);
  if (chain.passes !== null) chain.passes.encode(encoder, t, false);
  if (chain.taaOn) chain.taa!.encode(encoder, t);
  if (chain.passes !== null) chain.passes.encode(encoder, t, true);
  if ((flags & FLAG_DOF) !== 0) {
    const dof = chain.dof!;
    for (let r = 0; r < reps; r++) {
      const timed = ts !== null && r === reps - 1;
      dof.passes[0].timestampWrites = timed ? ts.dof.begin : undefined;
      dof.passes[2].timestampWrites = timed ? ts.dof.end : undefined;
      executeDofPass(dof, encoder);
    }
    mask |= 1 << PASS_DOF;
  }
  const bloomOn = (flags & FLAG_BLOOM) !== 0, exposureOn = (flags & FLAG_AUTO_EXPOSURE) !== 0;
  if (bloomOn || exposureOn) {
    const bloom = chain.bloom!, exposure = chain.exposure!;
    const upsample = bloomOn && bloom.mips > 1;
    const first = bloom.downDescs[0];
    const last = exposureOn && !upsample ? exposure.desc : lastBloomDesc(bloom, upsample);
    for (let r = 0; r < reps; r++) {
      if (ts) {
        for (let i = 0; i < bloom.mips; i++) { bloom.downDescs[i].timestampWrites = undefined; bloom.upDescs[i].timestampWrites = undefined; }
        exposure.desc.timestampWrites = undefined;
        if (r === reps - 1) {
          if (last === first) first.timestampWrites = ts.bloom.both;
          else { first.timestampWrites = ts.bloom.begin; last.timestampWrites = ts.bloom.end; }
        }
      }
      executeBloomDown(bloom, encoder);
      if (exposureOn) executeExposurePass(exposure, encoder);
      if (bloomOn) executeBloomUp(bloom, encoder, Math.min(1, Math.max(0, chain.settings.bloomRadius)));
    }
    mask |= 1 << PASS_BLOOM;
  }
  chain.passMask = mask >>> 0;
}
