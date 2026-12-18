// What createEngine needs from the browser, and why it is missing when it is (docs/start/requirements.md).
// checkSupport makes the adapter request createEngine makes and createGpu throws the same messages, so
// the check and the start-up cannot disagree. Nothing here runs at module load.

import { EngineError } from '../core/assert.ts';

// Both factories check the same two APIs before loading a renderer. Keep the probes in one startup module.
export { acquireGl, isSoftwareRenderer, NO_WEBGL2 } from './gl-context.ts';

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

type Unavailable = Exclude<WebGPUStatus, 'ok' | 'fallback-adapter'>;
const MESSAGES: Readonly<Record<Unavailable, string>> = {
  'insecure-context': 'WebGPU needs HTTPS. This is not a secure context. Use https:// or localhost for development.',
  'no-webgpu': 'This browser does not offer WebGPU (navigator.gpu is missing). Use a current browser with WebGPU enabled on a supported system.',
  'no-adapter': 'The browser offers WebGPU but no GPU adapter. Enable hardware acceleration, update the driver and check for a blocked or missing GPU, especially on virtual or headless systems.',
};

interface MissingAdapter {
  readonly status: Unavailable;
  readonly adapter: null;
  /** The browser's own message when requestAdapter rejected. */
  readonly detail: string;
}

export type AdapterResult = MissingAdapter | {
  readonly status: 'ok' | 'fallback-adapter';
  readonly adapter: GPUAdapter;
  readonly detail: string;
};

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
  // A factory starts even with a software adapter. Only support queries need the warning.
  if (status === 'ok') return '';
  if (status === 'fallback-adapter') return 'Only a slower software WebGPU adapter is available. Enable hardware acceleration and check for a blocked GPU or driver.';
  return MESSAGES[status];
}

/** Why an adapter request found no adapter, with the browser's own message: supportError without prefix or link. */
export function supportReason(result: MissingAdapter): string {
  const detail = result.detail ? ` (${result.detail})` : '';
  return `${MESSAGES[result.status]}${detail}`;
}

/** The EngineError createEngine throws when it gets no adapter. */
export function supportError(result: MissingAdapter): EngineError {
  return new EngineError(`createEngine: ${supportReason(result)} See ${REQUIREMENTS_URL}`);
}

/**
 * Whether this browser can run the engine, and if not why: no secure context, no navigator.gpu, no
 * adapter, or only a software fallback adapter (which runs). Makes the adapter request createEngine
 * makes (`powerPreference` default 'high-performance') and lets the adapter go. Never throws.
 */
export async function checkSupport(options: { powerPreference?: GPUPowerPreference } = {}): Promise<WebGPUSupport> {
  const { status } = await requestAdapter(options.powerPreference ?? 'high-performance');
  return { supported: status === 'ok' || status === 'fallback-adapter', status, message: supportMessage(status) };
}

/** True when createEngine can get an adapter here, a software fallback included (checkSupport tells them apart). */
export async function isWebGPUAvailable(): Promise<boolean> {
  return (await checkSupport()).supported;
}
