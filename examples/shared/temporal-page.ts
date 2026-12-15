// What the TAA and SSR check pages (examples/taa-check, examples/ssr-check) share: the backend the page asks for,
// fresh engines with the settings their images are compared at, and the TAA/SSR API of 55's contract v1 read through
// narrow accessors, so a case whose API is missing reports the missing names as its failure instead of throwing.

import { createEngine, type Engine } from '../../src/engine.ts';
import { check, checks, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

/** ?backend=webgl2 runs every case on WebGL 2; every engine is created with this backend named and checked (open). */
export const BACKEND: 'webgpu' | 'webgl2' = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

/** engine.post's TAA and SSR settings (contract v1). */
export interface TemporalPost {
  taa: boolean;
  taaBlend: number;
  ssr: boolean;
  ssrSteps: number;
  ssrMaxDistance: number;
  ssrThickness: number;
  ssrResolution: number;
}

/** stats.taa and stats.ssr (contract v1): zero while the effect is off. */
export interface TaaStats { historyFrames: number; jitterX: number; jitterY: number }
export interface SsrStats { traceWidth: number; traceHeight: number }

/** Contract v1's defaults. */
export const POST_DEFAULTS: TemporalPost = { taa: false, taaBlend: 0.1, ssr: false, ssrSteps: 32, ssrMaxDistance: 20, ssrThickness: 0.1, ssrResolution: 0.5 };

export const postOf = (engine: Engine): TemporalPost => engine.post as unknown as TemporalPost;
export const taaStats = (engine: Engine): TaaStats | undefined => (engine.stats as unknown as { taa?: TaaStats }).taa;
export const ssrStats = (engine: Engine): SsrStats | undefined => (engine.stats as unknown as { ssr?: SsrStats }).ssr;
export const capsOf = (engine: Engine): { taa?: unknown; ssr?: unknown } => engine.caps as unknown as { taa?: unknown; ssr?: unknown };
export const isDirect = (engine: Engine): boolean => (engine.stats as unknown as { direct?: boolean }).direct === true;

/** The names of contract v1 that `engine` lacks, for `effect`. Read before anything is assigned to engine.post. */
export function missingApi(engine: Engine, effect: 'taa' | 'ssr'): string[] {
  const missing: string[] = [];
  const post = engine.post as unknown as Record<string, unknown>;
  const keys = effect === 'taa' ? ['taa', 'taaBlend'] : ['ssr', 'ssrSteps', 'ssrMaxDistance', 'ssrThickness', 'ssrResolution'];
  for (const k of keys) if (!(k in post)) missing.push(`engine.post.${k}`);
  if (typeof capsOf(engine)[effect] !== 'boolean') missing.push(`engine.caps.${effect}`);
  const stats = (engine.stats as unknown as Record<string, unknown>)[effect];
  if (stats === undefined || stats === null || typeof stats !== 'object') missing.push(`engine.stats.${effect}`);
  if (effect === 'taa' && typeof (engine as unknown as { cut?: unknown }).cut !== 'function') missing.push('engine.cut()');
  return missing;
}

/** A case's failure for a missing API: thrown by need(), caught by runCase(). */
export class MissingApi extends Error {
  readonly names: readonly string[];
  constructor(names: readonly string[]) {
    super(`missing API: ${names.join(', ')}`);
    this.names = names;
  }
}

/** engine.cut() (contract v1): the next main-camera frame starts afresh. */
export const cutOf = (engine: Engine): void => (engine as unknown as { cut(): void }).cut();

/**
 * ?dry=1 runs every case's content and frames without the API check (need), so the scenes, hooks, morph targets and
 * views the cases build are exercised before the effects exist; their TAA/SSR assertions then fail as they must.
 */
export const DRY = new URLSearchParams(location.search).get('dry') === '1';

/** Throws MissingApi when `engine` lacks contract v1's names for `effect` (nothing with ?dry=1). */
export function need(engine: Engine, effect: 'taa' | 'ssr'): void {
  if (DRY) return;
  const missing = missingApi(engine, effect);
  if (missing.length > 0) throw new MissingApi(missing);
}

/** Cases skipped on this backend, with the reason (published as __zorza.stats.skipped). */
export const skipped: string[] = [];
harness.stats.skipped = skipped;

/** Runs one case; an exception (a missing API, an engine error) becomes the case's failed check, and the page goes on. */
export async function runCase(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    if (e instanceof MissingApi) check(name, false, { missing: e.names.join(', ') });
    else check(name, false, { error: e instanceof Error ? e.message.slice(0, 300) : String(e) });
  }
}

export interface Opened {
  readonly engine: Engine;
  readonly canvas: HTMLCanvasElement;
  readonly reports: string[];
  close(): void;
}

export interface OpenOptions {
  readonly tier?: 'low' | 'medium' | 'high';
  readonly transparent?: boolean;
  /** Optional GPU features turned off (e.g. EXT_color_buffer_float: WebGL 2's 8-bit SDR path). */
  readonly disable?: readonly string[];
  readonly fixedDt?: number;
  /**
   * Allow drawing straight into the canvas (PostSettings.directOutput, default false here). TAA and SSR always draw the
   * HDR way, which rounds radiance in the scene target (up to 3 steps with rg11b10ufloat) where the direct way does
   * not, so the engines these pages compare with them draw the HDR way too, and a difference is the effect's alone.
   */
  readonly direct?: boolean;
}

/**
 * A fresh engine on a `width` × `height` canvas of the page's backend, maxDpr 1, with the settings every image here is
 * compared at: dither 0 and grain 0 (contract v1's reference recipe), no bloom or vignette, render scale 1, no
 * dynamic resolution, and the HDR way (OpenOptions.direct). onError reports are collected in `reports`.
 */
export async function open(width: number, height: number, o: OpenOptions = {}): Promise<Opened> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  const reports: string[] = [];
  const engine = await createEngine(canvas, {
    backend: BACKEND, tier: o.tier ?? 'high', fixedDt: o.fixedDt ?? 1 / 60, maxDpr: 1, transparent: o.transparent === true,
    onError: (m: string) => reports.push(m), gpu: { disableFeatures: o.disable ?? [] },
  } as Parameters<typeof createEngine>[1]);
  // createEngine defaults to 'auto', which may start another backend: a case drawn on the wrong one fails here.
  if (engine.backend !== BACKEND) {
    engine.destroy();
    canvas.remove();
    throw new Error(`asked for backend ${BACKEND}, the engine started ${engine.backend}`);
  }
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, renderScale: 1, dynamicResolution: false, directOutput: o.direct === true });
  let closed = false;
  return {
    engine, canvas, reports,
    close() {
      if (closed) return;
      closed = true;
      engine.destroy();
      canvas.remove();
    },
  };
}

/** The canvas now, right after a frame. */
export const read = (o: Opened): Uint8ClampedArray => readCanvas(o.canvas);

/** The engine's late compiles and GPU errors so far. */
export const errorsOf = (engine: Engine): { late: number; gpu: number } => ({ late: engine.stats.lateCompiles, gpu: engine.stats.gpuErrors });

/** The page's end: checks reported, then frames ticking for the runner. */
export function tick(): void {
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const step = (): void => { h.frame++; requestAnimationFrame(step); };
  requestAnimationFrame(step);
}

export function reportError(e: unknown): void {
  const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza;
  h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
}

/**
 * ?report=1 publishes every check with its measured values in __zorza.stats.checks and leaves __zorza.error unset, so a
 * runner prints the numbers of the passing checks too (tools/shot.ts drops the stats of a page that failed). The
 * pass/fail counts are still in __zorza.stats.passed and .failed. Without it the page reports as every check page does.
 */
export const REPORT = new URLSearchParams(location.search).get('report') === '1';

/**
 * A check that waits for engine work not landed yet: matched by the start of its name (including a missing API on an
 * unsupported backend), on the listed backends (default both), except names starting with an entry of `except`. A
 * pending check does not count as passed or failed: finish() lists it in __zorza.stats.pending with its reason and
 * numbers, and one that passes all the same in __zorza.stats.pendingPassed, so the list can shrink as the work lands.
 */
export interface Pending {
  readonly match: string;
  readonly reason: string;
  readonly backends?: readonly ('webgpu' | 'webgl2')[];
  readonly except?: readonly string[];
}

const pendingList: Pending[] = [];

/**
 * A check that fails for a known engine finding not fixed yet: it still fails the page, and its reason is added to
 * what it measured (as `known`), so the report says why without anyone re-deriving it.
 */
const knownList: Pending[] = [];

export function known(...list: Pending[]): void {
  knownList.push(...list);
}

export function pending(...list: Pending[]): void {
  pendingList.push(...list);
}

function pendingFor(name: string): Pending | undefined {
  return pendingList.find((p) => name.startsWith(p.match) && (p.backends === undefined || p.backends.includes(BACKEND))
    && !(p.except ?? []).some((e) => name.startsWith(e)));
}

/**
 * Whether `effect` draws on this backend (engine.caps): read once from a throwaway engine. When it does not, every
 * check of the page waits for it, except `judged` (the ones meant for a backend without it).
 */
export async function pendUnlessSupported(effect: 'taa' | 'ssr', judged: readonly string[]): Promise<boolean> {
  const o = await open(16, 16);
  try {
    const value = capsOf(o.engine)[effect], supported = value === true;
    if (!supported) {
      const what = effect === 'taa' ? 'temporal antialiasing' : 'screen-space reflections';
      // Without engine.caps.<effect> at all the effect is not in this release's API (SSR left 0.6.0's: 427055b): then
      // nothing of it can be judged, not even its unsupported-backend report.
      if (typeof value === 'boolean') pending({ match: '', reason: `engine.caps.${effect} is false on ${BACKEND}: ${what} is not drawn here yet (55)`, except: judged });
      else pending({ match: '', reason: `engine.caps.${effect} is not in the API: ${what} left the 0.6.0 API (427055b) for 0.7.0`, except: judged.filter((j) => j !== 'SDR path') });
    }
    harness.stats.supported = supported;
    return supported;
  } finally { o.close(); }
}

export function finish(): void {
  for (const c of checks) {
    const k = knownList.find((p) => c.name.startsWith(p.match) && (p.backends === undefined || p.backends.includes(BACKEND)));
    if (k !== undefined && !c.pass) c.measured.known = k.reason;
  }
  harness.stats.checks = checks.map((c) => ({ name: c.name, pass: c.pass, ...c.measured }));
  const waiting: Record<string, unknown>[] = [], passedAnyway: string[] = [];
  for (let i = checks.length - 1; i >= 0; i--) {
    // A renderer or fixture exception is not evidence for a pending pixel check.
    if ('error' in checks[i].measured) continue;
    const p = pendingFor(checks[i].name);
    if (p === undefined) continue;
    const [c] = checks.splice(i, 1);
    waiting.unshift({ name: c.name, reason: p.reason, pass: c.pass, ...c.measured });
    if (c.pass) passedAnyway.unshift(c.name);
  }
  harness.stats.pending = waiting;
  harness.stats.pendingPassed = passedAnyway;
  if (!REPORT) { finishChecks(); return; }
  const failed = checks.filter((c) => !c.pass).length;
  harness.stats.checksDone = true;
  harness.stats.passed = checks.length - failed;
  harness.stats.failed = failed;
  harness.ready = true;
}
