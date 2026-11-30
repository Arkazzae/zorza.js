// Device, canvas context and the single error channel of the engine.

import { capsFromDevice, requestableFeatures, type Caps } from './caps.ts';
import { EngineError } from '../core/assert.ts';

export interface GpuOptions {
  powerPreference?: GPUPowerPreference;
  /** Feature names to leave off even when offered (testing fallbacks). */
  disableFeatures?: readonly string[];
  /** Called for every uncaptured GPU error and for device loss. */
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
}

export async function createGpu(canvas: HTMLCanvasElement | OffscreenCanvas, options: GpuOptions = {}): Promise<Gpu> {
  if (typeof navigator === 'undefined' || !navigator.gpu) throw new EngineError('WebGPU is not available in this browser.');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: options.powerPreference ?? 'high-performance' });
  if (!adapter) throw new EngineError('No WebGPU adapter is available.');
  const features = requestableFeatures(adapter, options.disableFeatures);
  // Default device limits are far below the adapter's (ARCHITECTURE §14): ask for the
  // adapter's values on the limits large scenes hit. Bind group layouts stay within the
  // defaults (≤ 8 storage buffers per stage) so they never depend on this.
  const requiredLimits: Record<string, number> = {};
  for (const name of ['maxBufferSize', 'maxStorageBufferBindingSize', 'maxTextureDimension2D', 'maxTextureArrayLayers', 'maxUniformBufferBindingSize'] as const) {
    requiredLimits[name] = adapter.limits[name];
  }
  const device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits, label: 'zorza' });
  const context = canvas.getContext('webgpu') as GPUCanvasContext | null;
  if (!context) throw new EngineError('Could not create a WebGPU canvas context.');
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque' });

  const gpu: Gpu = {
    adapter, device, context, canvas, format,
    caps: capsFromDevice(device, adapter),
    errorCount: 0, lastError: '', lost: false,
  };
  const report = (message: string): void => {
    gpu.errorCount++;
    gpu.lastError = message;
    if (options.onError) options.onError(message);
    else console.error('[zorza gpu]', message);
  };
  device.addEventListener('uncapturederror', (e: Event) => {
    report((e as GPUUncapturedErrorEvent).error.message);
  });
  device.lost.then(info => {
    gpu.lost = true;
    if (info.reason !== 'destroyed') report(`GPU device lost (${info.reason}): ${info.message}`);
  });
  return gpu;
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
