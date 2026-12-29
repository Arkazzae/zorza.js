// Backend selection: a factory opens WebGPU or WebGL 2 on
// the caller's canvas once, at creation. 'auto' tries WebGPU first, its software adapter included, and falls
// through to WebGL 2 only while the canvas is still unbound; a forced backend starts or names why it did not.
// WebGPU's device draws a test pixel and reads it back before the caller's canvas is touched (gpu.ts probeDevice),
// so a device that cannot draw is passed over like one that could not be had.
// Nothing here runs at module load, and the renderers of each backend are loaded by their factories. The WebGPU
// device's start (gpu.ts) is loaded here, while the adapter is asked for and only in a browser that has WebGPU: a
// WebGL 2 start downloads none of it. WebGL 2's context record (gl.ts) comes with the caller's WebGL 2 renderer, whose
// module hands over createGl and destroyGl once the context was had: a WebGPU start downloads none of that.

import { EngineError, fail } from '../core/assert.ts';
import type { Gpu, GpuOptions, GpuStartFailure } from './gpu.ts';
import type { GlBase, GlOptions } from './gl.ts';
import {
  acquireGl, checkSupport, isSoftwareRenderer, NO_WEBGL2, requestAdapter, REQUIREMENTS_URL, supportError, supportReason, type WebGPUSupport,
} from './support.ts';

export type Backend = 'webgpu' | 'webgl2';
/** What a factory's `backend` option accepts. */
export type BackendPreference = 'auto' | Backend;

/** A backend that 'auto' passed over, and where its start-up stopped. */
export interface BackendFailure {
  readonly backend: Backend;
  /**
   * For WebGPU (gpu.ts GpuStartStage): 'adapter', 'device', the start-up probe's 'draw', 'readback' or 'pixel'
   * (gpu.ts probeDevice: a test draw on the new device, read back before the canvas is touched), or 'context'.
   */
  readonly stage: string;
  readonly message: string;
}

/**
 * What a WebGL 2 renderer's module hands openBackend (gl.ts): the context's record is made with it, and let go with it
 * when the renderer's start fails.
 */
export interface GlStart {
  createGl(canvas: HTMLCanvasElement | OffscreenCanvas, gl: WebGL2RenderingContext, options?: GlOptions, held?: Event | null): GlBase;
  destroyGl(record: GlBase): void;
}

/** The started backend; on WebGL 2 with the renderer's module that the caller's loader gave (`glModule`). */
export type OpenedBackend<M extends GlStart = GlStart> =
  | { readonly backend: 'webgpu'; readonly gpu: Gpu; readonly gl: null; readonly glModule: null; readonly skipped: readonly BackendFailure[] }
  | { readonly backend: 'webgl2'; readonly gpu: null; readonly gl: ReturnType<M['createGl']>; readonly glModule: M; readonly skipped: readonly BackendFailure[] };

export interface OpenBackendOptions {
  backend?: BackendPreference;
  powerPreference?: GPUPowerPreference;
  onError?: (message: string) => void;
  /** WebGPU: let the canvas texture be viewed as sRGB (gpu.ts createGpu). */
  srgbView?: boolean;
  /** WebGPU: how the page composites the canvas (default 'opaque'; gpu.ts startGpu). WebGL 2 takes glAttributes.alpha. */
  alphaMode?: GPUCanvasAlphaMode;
  /** WebGPU: feature names to leave off even when offered (gpu.ts GpuOptions.disableFeatures). */
  disableFeatures?: readonly string[];
  /** WebGL 2: the context attributes (powerPreference is taken from the option above). */
  glAttributes?: WebGLContextAttributes;
  /** WebGL 2: extension names to treat as absent. */
  disableExtensions?: readonly string[];
}

/** Shared by start-up and cleanup when a renderer fails after the device started. */
export function loadGpu() { return import('./gpu.ts'); }

/** The `backend` option, validated; undefined means 'auto'. */
export function checkBackendPreference(value: unknown, what: string): BackendPreference {
  if (value === undefined) return 'auto';
  if (value === 'auto' || value === 'webgpu' || value === 'webgl2') return value;
  fail(`${what}: backend must be 'auto', 'webgpu' or 'webgl2', not ${JSON.stringify(value)}`);
}

/**
 * Starts the preferred backend on `canvas`. Forced 'webgpu' throws what createGpu throws; forced 'webgl2' never
 * touches navigator.gpu. 'auto' records each backend it passed over in `skipped`; when neither starts the error
 * names both reasons. `what` prefixes the errors (the factory's name). `loadGl` loads the caller's WebGL 2 renderer
 * module, which hands over createGl and destroyGl: it is called only once a WebGL 2 context was had, so the request
 * that fetches the renderer also fetches gl.ts, and a browser without WebGL 2 gets its error without a download.
 */
export async function openBackend<M extends GlStart>(
  canvas: HTMLCanvasElement | OffscreenCanvas, what: string, loadGl: () => Promise<M>, options: OpenBackendOptions = {},
): Promise<OpenedBackend<M>> {
  if (!canvas?.getContext) fail(`${what}: expected a canvas`);
  const preference = checkBackendPreference(options.backend, what);
  const skipped: BackendFailure[] = [];
  if (preference !== 'webgl2') {
    const gpuOptions: GpuOptions = { powerPreference: options.powerPreference, disableFeatures: options.disableFeatures, onError: options.onError };
    // gpu.ts loads while the adapter is asked for (the request checkSupport makes), where the browser has a WebGPU to
    // ask; without one the request alone names the reason, as startGpu's would.
    const loading = typeof navigator !== 'undefined' && navigator.gpu !== undefined ? loadGpu() : null;
    loading?.catch(() => {}); // awaited only once an adapter answered
    const result = await requestAdapter(gpuOptions.powerPreference ?? 'high-performance');
    let failure: GpuStartFailure;
    if (!result.adapter) failure = { stage: 'adapter', error: supportError(result), message: supportReason(result), canvasBound: false };
    else {
      const gpu = await (loading ?? loadGpu());
      const start = await gpu.startGpuOn(result.adapter, canvas, gpuOptions, options.srgbView ?? false, options.alphaMode ?? 'opaque', preference === 'auto');
      if (start.gpu) return { backend: 'webgpu', gpu: start.gpu, gl: null, glModule: null, skipped };
      failure = start.failure;
    }
    // Bound to WebGPU, the canvas can give no other context: forced or not, the start ends with WebGPU's reason.
    if (failure.canvasBound) {
      throw new EngineError(`${what}: WebGPU failed after the canvas was bound to it (${failure.stage}): ${failure.message} ` +
        'Use a fresh canvas for WebGL 2.');
    }
    if (preference === 'webgpu') throw failure.error;
    skipped.push({ backend: 'webgpu', stage: failure.stage, message: failure.message });
  }
  const attributes: WebGLContextAttributes = { ...options.glAttributes };
  if (options.powerPreference !== undefined) attributes.powerPreference = options.powerPreference;
  const context = acquireGl(canvas, attributes);
  if (!context) {
    if (preference === 'webgl2') throw new EngineError(`${what}: ${NO_WEBGL2} See ${REQUIREMENTS_URL}`);
    const gpu = skipped[0];
    throw new EngineError(`${what}: neither backend could start. WebGPU (${gpu.stage}): ${gpu.message} WebGL 2: ${NO_WEBGL2} ` +
      `See ${REQUIREMENTS_URL}`);
  }
  // Until createGl attaches the record's listener, a loss is held here as that listener holds it: without preventDefault
  // the browser never gives the context back, and no new engine could start on this canvas. createGl then makes the
  // record lost. A module that fails to load leaves nothing attached and nothing bound, as destroyGl would.
  let held: Event | null = null;
  const hold = (e: Event): void => {
    e.preventDefault();
    held ??= e;
  };
  canvas.addEventListener('webglcontextlost', hold);
  let glModule: M;
  try {
    glModule = await loadGl();
  } finally {
    canvas.removeEventListener('webglcontextlost', hold);
  }
  const gl = glModule.createGl(canvas, context, { onError: options.onError, disableExtensions: options.disableExtensions }, held) as ReturnType<M['createGl']>;
  return { backend: 'webgl2', gpu: null, gl, glModule, skipped };
}

// ---- support query ----

/**
 * 'ok': a hardware WebGL 2 context. 'software-renderer': only a software one (the game runs, slowly).
 * 'no-webgl2': the browser gives no WebGL 2 context. 'no-canvas': there is no canvas to ask (no document and no
 * OffscreenCanvas, as in Node).
 */
export type WebGL2Status = 'ok' | 'software-renderer' | 'no-webgl2' | 'no-canvas';

export interface WebGL2Support {
  /** A factory can start WebGL 2 here: status 'ok' or 'software-renderer'. */
  readonly supported: boolean;
  readonly status: WebGL2Status;
  /** What is missing and what to do about it, for a page to show; empty for 'ok'. */
  readonly message: string;
  /** The renderer the context named (unmasked when the browser tells), or ''. */
  readonly renderer: string;
}

export interface BackendSupport {
  /** The backend 'auto' would pick here, or null when neither is supported. */
  readonly auto: Backend | null;
  readonly webgpu: WebGPUSupport;
  readonly webgl2: WebGL2Support;
}

const GL_MESSAGES: Readonly<Record<WebGL2Status, string>> = {
  'ok': '',
  'software-renderer': 'The only WebGL 2 renderer is a software one: the game runs, but far slower than on a GPU. Hardware acceleration may be off in the browser settings, or the GPU or its driver blocklisted.',
  'no-webgl2': 'This browser gives no WebGL 2 context: it may not support WebGL 2, have it switched off, or have the GPU or its driver blocklisted. Turn hardware acceleration on and update the browser.',
  'no-canvas': 'There is no canvas here to ask for a WebGL 2 context (no document and no OffscreenCanvas).',
};

/** Classifies WebGL 2 on a canvas that a caller made and will throw away (the testable core). */
export function checkWebGL2On(canvas: HTMLCanvasElement | OffscreenCanvas | null): WebGL2Support {
  const result = (status: WebGL2Status, renderer = ''): WebGL2Support =>
    ({ supported: status === 'ok' || status === 'software-renderer', status, message: GL_MESSAGES[status], renderer });
  if (canvas === null) return result('no-canvas');
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = acquireGl(canvas, {});
  } catch {
    gl = null;
  }
  if (gl === null || gl.isContextLost()) return result('no-webgl2');
  let renderer = String(gl.getParameter(gl.RENDERER) ?? '');
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  if (debug) renderer = String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? renderer);
  // Give the context back now rather than at collection: browsers cap the number of live contexts.
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return result(isSoftwareRenderer(renderer) ? 'software-renderer' : 'ok', renderer);
}

function disposableCanvas(): HTMLCanvasElement | OffscreenCanvas | null {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(1, 1);
  if (typeof document !== 'undefined') return document.createElement('canvas');
  return null;
}

/**
 * Which backend `backend: 'auto'` would start here, and the support of each: the WebGPU adapter request the
 * factories make (checkSupport) and a WebGL 2 context on a disposable canvas, released before returning.
 * Never throws. A device that fails after its adapter was found still makes 'auto' fall through at start-up.
 */
export async function checkBackendSupport(options: { powerPreference?: GPUPowerPreference } = {}): Promise<BackendSupport> {
  const webgpu = await checkSupport(options);
  const webgl2 = checkWebGL2On(disposableCanvas());
  return { auto: webgpu.supported ? 'webgpu' : webgl2.supported ? 'webgl2' : null, webgpu, webgl2 };
}
