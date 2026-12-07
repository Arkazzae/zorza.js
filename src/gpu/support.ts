// What createEngine needs from the browser, and why it is missing when it is (docs/start/requirements.md).
// checkSupport makes the adapter request createEngine makes and createGpu throws the same messages, so
// the check and the start-up cannot disagree. Nothing here runs at module load.

import { EngineError } from '../core/assert.ts';

/**
 * 'ok': a hardware adapter. 'fallback-adapter': only a software one; createEngine starts, slowly.
 * 'insecure-context': the page is not a secure context, so the browser hides WebGPU.
 * 'no-webgpu': navigator.gpu is missing. 'no-adapter': navigator.gpu offers no adapter.
 */
export type WebGPUStatus = 'ok' | 'fallback-adapter' | 'insecure-context' | 'no-webgpu' | 'no-adapter';

export interface WebGPUSupport {
  /** createEngine can get an adapter here: status 'ok' or 'fallback-adapter'. */
  readonly supported: boolean;
  readonly status: WebGPUStatus;
  /** What is missing and what to do about it, for a page to show; empty for 'ok'. */
  readonly message: string;
}

export const REQUIREMENTS_URL = 'https://github.com/Arkazzae/zorza.js/blob/main/docs/start/requirements.md#browser';

const MESSAGES: Readonly<Record<WebGPUStatus, string>> = {
  'ok': '',
  'fallback-adapter': 'The only WebGPU adapter is a software fallback: the game runs, but far slower than on a GPU. Hardware acceleration may be off in the browser settings, or the GPU or its driver blocklisted.',
  'insecure-context': 'This page is not a secure context, and browsers offer WebGPU only to secure ones. Serve it over https://, or from localhost while developing.',
  'no-webgpu': 'This browser does not offer WebGPU (navigator.gpu is missing): it may be too old, have WebGPU switched off, or not support WebGPU on this system yet. Use a current browser with WebGPU switched on.',
  'no-adapter': 'The browser offers WebGPU but no GPU adapter: hardware acceleration may be off, the GPU or its driver blocklisted, or the machine (a headless or virtual one) without a usable GPU. Turn hardware acceleration on in the browser settings and update the GPU driver.',
};

export interface AdapterResult {
  readonly status: WebGPUStatus;
  readonly adapter: GPUAdapter | null;
  /** The browser's own message when requestAdapter rejected. */
  readonly detail: string;
}

/** Classifies an adapter request on the given `navigator.gpu` and `isSecureContext` (the testable core). */
export async function requestAdapterFrom(gpu: GPU | undefined, secure: boolean | undefined, powerPreference: GPUPowerPreference): Promise<AdapterResult> {
  // In an insecure context navigator.gpu is absent; with it present WebGPU works whatever the context says.
  if (!gpu) return { status: secure === false ? 'insecure-context' : 'no-webgpu', adapter: null, detail: '' };
  let adapter: GPUAdapter | null;
  try {
    adapter = await gpu.requestAdapter({ powerPreference });
  } catch (e) {
    return { status: 'no-adapter', adapter: null, detail: e instanceof Error ? e.message : String(e) };
  }
  if (!adapter) return { status: 'no-adapter', adapter: null, detail: '' };
  // Read the way caps.ts reads it, so the status and engine.caps.isFallbackAdapter agree.
  const fallback = !!(adapter.info as { isFallbackAdapter?: boolean } | undefined)?.isFallbackAdapter;
  return { status: fallback ? 'fallback-adapter' : 'ok', adapter, detail: '' };
}

/** The adapter request createEngine makes, on this page's globals. */
export function requestAdapter(powerPreference: GPUPowerPreference): Promise<AdapterResult> {
  const gpu = typeof navigator === 'undefined' ? undefined : navigator.gpu;
  return requestAdapterFrom(gpu, (globalThis as { isSecureContext?: boolean }).isSecureContext, powerPreference);
}

/** The text of a support status: what is missing and what to do. */
export function supportMessage(status: WebGPUStatus): string {
  return MESSAGES[status];
}

/** Why an adapter request found no adapter, with the browser's own message: supportError without prefix or link. */
export function supportReason(result: AdapterResult): string {
  const detail = result.detail ? ` (${result.detail})` : '';
  return `${MESSAGES[result.status]}${detail}`;
}

/** The EngineError createEngine throws when it gets no adapter. */
export function supportError(result: AdapterResult): EngineError {
  return new EngineError(`createEngine: ${supportReason(result)} See ${REQUIREMENTS_URL}`);
}

/**
 * Whether this browser can run the engine, and if not why: no secure context, no navigator.gpu, no
 * adapter, or only a software fallback adapter (which runs). Makes the adapter request createEngine
 * makes (`powerPreference` default 'high-performance') and lets the adapter go. Never throws.
 */
export async function checkSupport(options: { powerPreference?: GPUPowerPreference } = {}): Promise<WebGPUSupport> {
  const { status } = await requestAdapter(options.powerPreference ?? 'high-performance');
  return { supported: status === 'ok' || status === 'fallback-adapter', status, message: MESSAGES[status] };
}

/** True when createEngine can get an adapter here, a software fallback included (checkSupport tells them apart). */
export async function isWebGPUAvailable(): Promise<boolean> {
  return (await checkSupport()).supported;
}
