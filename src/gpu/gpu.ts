/// <reference path="./webgpu-constants.d.ts" />
// Device, canvas context and the single error channel of the engine.

import { capsFromDevice, requestableFeatures, type Caps } from './caps.ts';
import { EngineError } from '../core/assert.ts';
import { createMemory, releaseScope } from './resources.ts';
import { createBuffer, createTexture } from './resources-webgpu.ts';
import { requestAdapter, REQUIREMENTS_URL, supportError, supportReason } from './support.ts';

export interface GpuOptions {
  powerPreference?: GPUPowerPreference;
  /** Feature names to leave off even when offered (testing fallbacks). */
  disableFeatures?: readonly string[];
  /**
   * Called for every uncaptured GPU error and for device loss; also the engine's channel for problems found
   * during a frame that must not throw there (Gpu.onError).
   */
  onError?: (message: string) => void;
}

export interface Gpu {
  readonly adapter: GPUAdapter;
  readonly device: GPUDevice;
  readonly context: GPUCanvasContext;
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  /** Presentation format of the canvas (non-sRGB; the output pass encodes sRGB itself). */
  readonly format: GPUTextureFormat;
  readonly caps: Caps;
  /** Uncaptured GPU errors so far. */
  errorCount: number;
  lastError: string;
  lost: boolean;
  /** The device's uncapturederror listener (removed by destroyGpu). */
  readonly onUncapturedError: (e: Event) => void;
  /**
   * The engine's error callback (GpuOptions.onError), or null. Code that finds a problem during a frame and must
   * not throw there (a bad value in a live record, ARCHITECTURE §1) reports it here, else on the console; such a
   * report does not count as a GPU error.
   */
  readonly onError: ((message: string) => void) | null;
}

/** The live configurations of each canvas context, the latest last: two engines may share a canvas for a while. */
const configured = new WeakMap<GPUCanvasContext, GPUCanvasConfiguration[]>();

/** Canvas configurations use the unorm format and can opt into this compatible view. */
export function srgbCanvasView(format: GPUTextureFormat): GPUTextureFormat {
  return format === 'bgra8unorm' ? 'bgra8unorm-srgb' : 'rgba8unorm-srgb';
}

/**
 * Where a WebGPU start-up stopped. 'adapter', 'device', the probe's stages ('draw', 'readback', 'pixel': probeDevice)
 * and 'context' leave the canvas without a context, so a caller can still give it to WebGL 2; 'configure' happens
 * after the canvas was bound to WebGPU.
 */
export type GpuStartStage = 'adapter' | 'device' | ProbeStage | 'context' | 'configure';

// ---- the start-up probe ----

/** Where the start-up probe failed: its draw (an exception or a GPU error), its readback, or the pixel it read. */
export type ProbeStage = 'draw' | 'readback' | 'pixel';

/**
 * The colour the probe draws, as rgba8unorm bytes: k/255 values, so every conforming conversion gives these bytes.
 * The target is cleared to PROBE_CLEAR_RGBA8 first, so a draw that did not happen reads back as the clear.
 */
export const PROBE_RGBA8: readonly number[] = [51, 102, 204, 255];
export const PROBE_CLEAR_RGBA8: readonly number[] = [255, 0, 0, 255];
/** How long the probe waits for its readback before giving up on the device, where WebGL 2 can start instead. */
export const PROBE_TIMEOUT_MS = 2000;
/** The same where WebGPU was asked for by name: nothing can start instead, and a busy machine's first draw takes seconds. */
export const PROBE_PATIENT_MS = 10_000;

const PROBE_WGSL = /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
  let p=vec2f(f32((i<<1u)&2u),f32(i&2u));
  return vec4f(p*2.-1.,0,1);
}
@fragment fn fs()->@location(0) vec4f {
  return vec4f(${PROBE_RGBA8.map((v) => (v / 255).toFixed(1)).join(', ')});
}
`;

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const drawFailure = (error: unknown) => ({ stage: 'draw' as const, message: `The device failed a test draw: ${errorMessage(error)}` });
const rgba = (p: ArrayLike<number>): string => `rgba(${Array.from(p).join(', ')})`;

/**
 * The start-up probe: on a new device, before the caller's
 * canvas is touched, draws PROBE_RGBA8 over a clear of PROBE_CLEAR_RGBA8 into a 1×1 target of its own and reads the
 * pixel back. Returns null when the pixel is right (±1 per channel), else the stage that failed and why: 'draw' for
 * an exception or an error the device reported meanwhile, 'readback' for a map that failed or took longer than
 * `timeoutMs`, 'pixel' for a wrong colour. Releases its texture and buffer either way (a scope of its own); its
 * module and pipeline go with the device's garbage.
 */
export async function probeDevice(device: GPUDevice, timeoutMs = PROBE_TIMEOUT_MS): Promise<{ stage: ProbeStage; message: string } | null> {
  // Its own scope of the ledger (resources.ts), released before this returns.
  const mem = createMemory();
  // What the device reports while the probe runs (a refused draw cannot leave the right pixel, but this says why).
  let reported: string | null = null;
  const listen = (e: Event): void => {
    reported ??= (e as GPUUncapturedErrorEvent).error.message;
    e.preventDefault();
  };
  device.addEventListener('uncapturederror', listen);
  try {
    let buffer: GPUBuffer;
    try {
      const label = 'zorza.probe', format = 'rgba8unorm';
      const texture = createTexture(device, mem, { label, size: [1, 1], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
      buffer = createBuffer(device, mem, label, 4, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
      const module = device.createShaderModule({ label, code: PROBE_WGSL });
      const pipeline = await device.createRenderPipelineAsync({
        label, layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      });
      const encoder = device.createCommandEncoder({ label });
      const c = PROBE_CLEAR_RGBA8;
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: c[0] / 255, g: c[1] / 255, b: c[2] / 255, a: c[3] / 255 } }],
      });
      pass.setPipeline(pipeline);
      pass.draw(3);
      pass.end();
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: 256 }, [1, 1]);
      device.queue.submit([encoder.finish()]);
    } catch (error) {
      return drawFailure(error);
    }
    const mapped = buffer.mapAsync(GPUMapMode.READ);
    mapped.catch(() => {}); // a timed-out map rejects once the scope destroys the buffer
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([mapped, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new EngineError(`no result within ${timeoutMs} ms`)), timeoutMs); })]);
    } catch (error) {
      return { stage: 'readback', message: `The device did not return a test draw: ${errorMessage(error)}` };
    } finally {
      clearTimeout(timer);
    }
    const pixel = new Uint8Array(buffer.getMappedRange(0, 4)).slice();
    buffer.unmap();
    if (reported !== null) return drawFailure(reported);
    for (let k = 0; k < 4; k++) {
      if (Math.abs(pixel[k] - PROBE_RGBA8[k]) > 1) {
        return { stage: 'pixel', message: `The device drew ${rgba(pixel)} in a test draw of ${rgba(PROBE_RGBA8)} over ${rgba(PROBE_CLEAR_RGBA8)}.` };
      }
    }
    return null;
  } finally {
    device.removeEventListener('uncapturederror', listen);
    releaseScope(mem);
  }
}

export interface GpuStartFailure {
  readonly stage: GpuStartStage;
  /** The error createGpu throws for it. */
  readonly error: unknown;
  /** Why, without the factory prefix and link the error carries. */
  readonly message: string;
  /** The canvas now holds a WebGPU context: no other context type can be had from it. */
  readonly canvasBound: boolean;
}

export type GpuStart = { readonly gpu: Gpu; readonly failure: null } | { readonly gpu: null; readonly failure: GpuStartFailure };

/**
 * createGpu that reports a failure with its stage instead of throwing it. `alphaMode` 'premultiplied' lets the page
 * show through where the canvas's alpha is below 1 (a transparent engine, EngineOptions.transparent).
 */
export async function startGpu(
  canvas: HTMLCanvasElement | OffscreenCanvas, options: GpuOptions = {}, srgbView = false, alphaMode: GPUCanvasAlphaMode = 'opaque',
): Promise<GpuStart> {
  // The request checkSupport makes; no adapter fails with an EngineError naming the reason (a fallback adapter starts).
  const result = await requestAdapter(options.powerPreference ?? 'high-performance');
  if (!result.adapter) return { gpu: null, failure: { stage: 'adapter', error: supportError(result), message: supportReason(result), canvasBound: false } };
  return startGpuOn(result.adapter, canvas, options, srgbView, alphaMode);
}

/**
 * startGpu from an adapter the caller already has: backend.ts asks for it itself (support.ts), so that this module
 * loads only where there is a WebGPU to start. `fallback` says that WebGL 2 starts if this fails: the probe then
 * gives up on a slow device sooner.
 */
export async function startGpuOn(
  adapter: GPUAdapter, canvas: HTMLCanvasElement | OffscreenCanvas, options: GpuOptions = {}, srgbView = false, alphaMode: GPUCanvasAlphaMode = 'opaque',
  fallback = false,
): Promise<GpuStart> {
  const failed = (stage: GpuStartStage, error: unknown, message = errorMessage(error)): GpuStart =>
    ({ gpu: null, failure: { stage, error, message, canvasBound: stage === 'configure' } });
  const features = requestableFeatures(adapter, options.disableFeatures);
  // Default device limits are far below the adapter's (ARCHITECTURE §14): ask for the
  // adapter's values on the limits large scenes hit, and on the textures one stage samples (16 by
  // default, 48 on most devices). Bind group layouts stay within the default of 8 storage buffers per
  // stage; what a material samples is counted against the device's limit.
  const requiredLimits: Record<string, number> = {};
  for (const name of ['maxBufferSize', 'maxStorageBufferBindingSize', 'maxTextureDimension2D', 'maxTextureArrayLayers', 'maxUniformBufferBindingSize',
    'maxSampledTexturesPerShaderStage'] as const) {
    requiredLimits[name] = adapter.limits[name];
  }
  let device: GPUDevice;
  try {
    device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits, label: 'zorza' });
  } catch (error) {
    return failed('device', error);
  }
  // The device draws and reads back a known pixel before the caller's canvas is touched: a device that fails here
  // leaves the canvas free for WebGL 2.
  let probe: Awaited<ReturnType<typeof probeDevice>>;
  try {
    probe = await probeDevice(device, fallback ? PROBE_TIMEOUT_MS : PROBE_PATIENT_MS);
  } catch (error) {
    probe = drawFailure(error);
  }
  if (probe !== null) {
    device.destroy();
    return failed(probe.stage, new EngineError(`createEngine: WebGPU started, but ${probe.message.charAt(0).toLowerCase()}${probe.message.slice(1)} See ${REQUIREMENTS_URL}`), probe.message);
  }
  let target: GPUCanvasContext | null;
  try {
    target = canvas.getContext('webgpu') as GPUCanvasContext | null;
    if (!target) throw new EngineError('Could not create a WebGPU canvas context.');
  } catch (error) {
    device.destroy();
    return failed('context', error);
  }
  const context = target;
  let format: GPUTextureFormat;
  try {
    format = navigator.gpu.getPreferredCanvasFormat();
    const config: GPUCanvasConfiguration = { device, format, alphaMode };
    if (srgbView) config.viewFormats = [srgbCanvasView(format)];
    context.configure(config);
    configured.set(context, [...configured.get(context) ?? [], config]);
  } catch (error) {
    device.destroy();
    return failed('configure', error);
  }

  const report = (message: string): void => {
    gpu.errorCount++;
    gpu.lastError = message;
    if (options.onError) options.onError(message);
    else console.error('[zorza gpu]', message);
  };
  const gpu: Gpu = {
    adapter, device, context, canvas, format,
    caps: capsFromDevice(device, adapter),
    errorCount: 0, lastError: '', lost: false,
    onUncapturedError: (e: Event) => report((e as GPUUncapturedErrorEvent).error.message),
    onError: options.onError ?? null,
  };
  device.addEventListener('uncapturederror', gpu.onUncapturedError);
  device.lost.then(info => {
    gpu.lost = true;
    if (info.reason !== 'destroyed') report(`GPU device lost (${info.reason}): ${info.message}`);
  });
  return { gpu, failure: null };
}

export async function createGpu(canvas: HTMLCanvasElement | OffscreenCanvas, options: GpuOptions = {}, srgbView = false): Promise<Gpu> {
  const start = await startGpu(canvas, options, srgbView);
  if (start.failure) throw start.failure.error;
  return start.gpu;
}

/**
 * Lets go of the device the engine created: removes its listener, unconfigures the canvas (which
 * drops the context's reference to the device and its swap-chain textures) and destroys the device,
 * which frees whatever it still holds. Device loss through destroy() is not reported as an error.
 */
export function destroyGpu(gpu: Gpu): void {
  gpu.device.removeEventListener('uncapturederror', gpu.onUncapturedError);
  // Two engines may share a canvas for a while (React's strict mode starts a second one and destroys the first later):
  // the canvas stays with the latest of those that are left.
  const rest = (configured.get(gpu.context) ?? []).filter((config) => config.device !== gpu.device);
  configured.set(gpu.context, rest);
  const last = rest[rest.length - 1];
  if (last) gpu.context.configure(last);
  else gpu.context.unconfigure();
  gpu.device.destroy();
}
