// The trace file (docs/reference/api/devtools.md#trace-file): versioned JSON with no assets and no images.
import { fail } from '../core/assert.ts';
import {
  CPU_PHASES, GPU_PASSES, TRACE_MARKS, latest,
  type SkippedCallback, type Trace, type TraceCounters, type TraceFrame, type TraceMeta,
} from './trace.ts';

/** The `format` field of a trace file. */
export const TRACE_FORMAT = 'zorzajs.trace';
/** The `version` field this build writes and reads. */
export const TRACE_VERSION = 1;

/** A trace file. */
export interface TraceFile {
  format: typeof TRACE_FORMAT;
  version: typeof TRACE_VERSION;
  /** Every duration and `now` is in milliseconds; `now` is on the recording page's `performance.now()`. */
  units: { duration: 'ms'; timestamp: 'ms' };
  meta: Required<TraceMeta>;
  instrumentation: string[];
  warmupFrames: number;
  capacity: number;
  run: number;
  /** How many of `frames` have each measurement. */
  samples: { frames: number; interval: number; caller: number; cpu: number; gpu: number; skipped: number };
  counters: TraceCounters;
  frames: TraceFrame[];
  skipped: SkippedCallback[];
}

function samples(frames: readonly TraceFrame[], skipped: number): TraceFile['samples'] {
  const measured = (read: (f: TraceFrame) => number | null): number => frames.filter(f => read(f) !== null).length;
  return {
    frames: frames.length, interval: measured(f => f.intervalMs), caller: measured(f => f.callerMs), cpu: frames.length,
    gpu: measured(f => f.gpuMs), skipped,
  };
}

/** Writes `trace` as JSON. `meta` overrides what the trace collected. */
export function exportTrace(trace: Trace, meta: TraceMeta = {}): string {
  const frames = trace.frames(), skipped = trace.skipped();
  const all: TraceMeta = { ...latest.get(trace)?.(), ...trace.meta, ...meta };
  const instrumentation = [...trace.instrumentation];
  if (frames.some(f => f.gpuMs !== null)) instrumentation.push('gpu-timestamps');
  const file: TraceFile = {
    format: TRACE_FORMAT, version: TRACE_VERSION, units: { duration: 'ms', timestamp: 'ms' },
    meta: {
      adapter: all.adapter ?? null, browser: all.browser ?? null, backend: all.backend ?? null, build: all.build ?? null,
      sceneHash: all.sceneHash ?? null, cameraTrack: all.cameraTrack ?? null, viewport: all.viewport ?? null,
      scale: all.scale ?? null, quality: all.quality ?? null,
    },
    instrumentation, warmupFrames: trace.warmup, capacity: trace.capacity, run: trace.run,
    samples: samples(frames, skipped.length), counters: { ...trace.counters }, frames, skipped,
  };
  return JSON.stringify(file);
}

type Check = (value: unknown, path: string) => void;

function bad(path: string, expected: string): never {
  return fail(`readTrace: ${path} must be ${expected}`);
}

const whole: Check = (v, path) => { if (!Number.isSafeInteger(v) || (v as number) < 0) bad(path, 'a whole number from 0'); };
const finite: Check = (v, path) => { if (typeof v !== 'number' || !Number.isFinite(v)) bad(path, 'a finite number'); };
const time: Check = (v, path) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) bad(path, 'a finite number from 0'); };
const text: Check = (v, path) => { if (typeof v !== 'string') bad(path, 'a string'); };
const flag: Check = (v, path) => { if (typeof v !== 'boolean') bad(path, 'a boolean'); };
const orNull = (check: Check): Check => (v, path) => { if (v !== null) check(v, path); };
/** Only per-pass counters use 0 for missing data. A whole view's span can round to 0. */
const passTime: Check = (v, path) => { if (typeof v !== 'number' || !(v > 0 && v < Infinity)) bad(path, 'null or above 0'); };

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) bad(path, 'an object');
  return value as Record<string, unknown>;
}

function object(shape: Record<string, Check>): Check {
  return (value, path) => {
    const o = record(value, path);
    for (const key in shape) shape[key](o[key], `${path}.${key}`);
  };
}

function list(check: Check): Check {
  return (value, path) => {
    if (!Array.isArray(value)) bad(path, 'an array');
    (value as unknown[]).forEach((item, i) => check(item, `${path}[${i}]`));
  };
}

const keyed = (names: readonly string[], check: Check): Check => object(Object.fromEntries(names.map(n => [n, check])));

const frameShape = object({
  run: whole, frame: whole, view: whole, now: time, intervalMs: orNull(time), callerMs: orNull(time),
  cpuMs: keyed(CPU_PHASES, time), gpuMs: orNull(time), gpuBeginMs: orNull(finite), gpuEndMs: orNull(finite),
  gpuPassMs: keyed(GPU_PASSES, orNull(passTime)), arrivedOn: orNull(whole),
  marks: list((v, path) => { if (!(TRACE_MARKS as readonly unknown[]).includes(v)) bad(path, 'a known mark'); }),
  spans: (v, path) => { for (const [name, t] of Object.entries(record(v, path))) time(t, `${path}.${name}`); },
  skippedBefore: whole, warmup: flag, drawCalls: whole, triangles: whole,
});

const fileShape = object({
  units: object({
    duration: (v, path) => { if (v !== 'ms') bad(path, "'ms'"); },
    timestamp: (v, path) => { if (v !== 'ms') bad(path, "'ms'"); },
  }),
  meta: object({
    adapter: orNull(object({ vendor: text, architecture: text, fallback: flag })), browser: orNull(text), backend: orNull(text),
    build: orNull(text), sceneHash: orNull(text), cameraTrack: orNull(text),
    viewport: orNull(object({ width: whole, height: whole })), scale: orNull(time), quality: orNull(text),
  }),
  instrumentation: list(text), warmupFrames: whole, capacity: whole, run: whole,
  samples: keyed(['frames', 'interval', 'caller', 'cpu', 'gpu', 'skipped'], whole),
  counters: keyed(['expired', 'duplicate', 'dropped'], whole),
  frames: list(frameShape),
  skipped: list(object({ run: whole, now: time, reason: (v, path) => { if (v !== 'queue' && v !== 'app') bad(path, "'queue' or 'app'"); } })),
});

/**
 * Reads and checks a trace file, from its text or from the parsed value.
 * @throws {EngineError} naming the field, for text that is not JSON, another format or version, a wrong type, a zero
 * GPU time, two rows with one (run, frame, view), or sample counts that disagree with the rows.
 */
export function readTrace(json: unknown): TraceFile {
  let value = json;
  if (typeof json === 'string') {
    try { value = JSON.parse(json); } catch { fail('readTrace: the trace is not JSON'); }
  }
  const head = record(value, 'trace');
  if (head.format !== TRACE_FORMAT) bad('trace.format', `'${TRACE_FORMAT}'`);
  if (head.version !== TRACE_VERSION) fail(`readTrace: trace.version ${String(head.version)} is not version ${TRACE_VERSION}`);
  fileShape(value, 'trace');
  const file = value as TraceFile;
  const keys = new Set<string>();
  file.frames.forEach((f, i) => {
    const key = `${f.run}/${f.frame}/${f.view}`;
    if (keys.has(key)) fail(`readTrace: trace.frames[${i}] repeats run, frame and view ${key}`);
    keys.add(key);
  });
  const counted = samples(file.frames, file.skipped.length);
  for (const key of Object.keys(counted) as (keyof typeof counted)[]) {
    if (counted[key] !== file.samples[key]) fail(`readTrace: trace.samples.${key} is ${file.samples[key]}, the rows have ${counted[key]}`);
  }
  return file;
}
