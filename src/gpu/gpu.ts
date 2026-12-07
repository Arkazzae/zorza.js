/// <reference path="./webgpu-constants.d.ts" />
// Device, canvas context and the single error channel of the engine.

import { capsFromDevice, requestableFeatures, type Caps } from './caps.ts';
import { EngineError } from '../core/assert.ts';
import { requestAdapter, supportError, supportReason } from './support.ts';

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

/** Canvas configurations use the unorm format and can opt into this compatible view. */
export function srgbCanvasView(format: GPUTextureFormat): GPUTextureFormat {
  return format === 'bgra8unorm' ? 'bgra8unorm-srgb' : 'rgba8unorm-srgb';
}

/**
 * Where a WebGPU start-up stopped. 'adapter', 'device' and 'context' leave the canvas without a context, so a
 * caller can still give it to WebGL 2; 'configure' happens after the canvas was bound to WebGPU.
 */
export type GpuStartStage = 'adapter' | 'device' | 'context' | 'configure';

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
  const failed = (stage: GpuStartStage, error: unknown, message = error instanceof Error ? error.message : String(error)): GpuStart =>
    ({ gpu: null, failure: { stage, error, message, canvasBound: stage === 'configure' } });
  // The request checkSupport makes; no adapter fails with an EngineError naming the reason (a fallback adapter starts).
  const result = await requestAdapter(options.powerPreference ?? 'high-performance');
  const adapter = result.adapter;
  if (!adapter) return failed('adapter', supportError(result), supportReason(result));
  const features = requestableFeatures(adapter, options.disableFeatures);
  // Default device limits are far below the adapter's (ARCHITECTURE §14): ask for the
  // adapter's values on the limits large scenes hit. Bind group layouts stay within the
  // defaults (≤ 8 storage buffers per stage) so they never depend on this.
  const requiredLimits: Record<string, number> = {};
  for (const name of ['maxBufferSize', 'maxStorageBufferBindingSize', 'maxTextureDimension2D', 'maxTextureArrayLayers', 'maxUniformBufferBindingSize'] as const) {
    requiredLimits[name] = adapter.limits[name];
  }
  let device: GPUDevice;
  try {
    device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits, label: 'zorza' });
  } catch (error) {
    return failed('device', error);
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
  gpu.context.unconfigure();
  gpu.device.destroy();
}

/**
 * Runs `fn` inside validation + out-of-memory error scopes and throws the
 * first error. Load-time only: it allocates promises.
 */
export async function withErrorScope<T>(device: GPUDevice, what: string, fn: () => T | Promise<T>): Promise<T> {
  device.pushErrorScope('out-of-memory');
  device.pushErrorScope('validation');
  let value: T;
  try {
    value = await fn();
  } finally {
    const validation = await device.popErrorScope();
    const oom = await device.popErrorScope();
    const err = validation ?? oom;
    if (err) throw new EngineError(`${what}: ${err.message}`);
  }
  return value;
}
