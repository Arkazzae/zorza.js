// Trace collection (docs/reference/api/devtools.md). No DOM, so a headless run collects the same rows as a browser.
// Everything a recorded frame writes is preallocated here; rows become objects only when they are read.
import { fail } from '../core/assert.ts';
import type { CpuSplit, Stats } from '../render/stats.ts';

/** The CPU phases of a frame, in the order of `CpuSplit`. They nest and overlap, so no tool adds them up. */
export const CPU_PHASES = [
  'update', 'frame', 'transforms', 'cull', 'sort', 'drawList', 'encode', 'render', 'total', 'shadow', 'cluster', 'lifecycle', 'particles',
] as const satisfies readonly (keyof CpuSplit)[];
/** The GPU passes of `Stats.gpuMs`. Passes overlap on tile GPUs, so the frame's GPU time is the span, never their sum. */
export const GPU_PASSES = ['main', 'output', 'shadow', 'bloom', 'dof', 'depth', 'glass', 'ambient'] as const;
/** Events marked on a frame. */
export const TRACE_MARKS = ['cut', 'resolution', 'queuePressure', 'compilation', 'upload', 'historyReset'] as const;

/** A CPU phase name. */
export type CpuPhase = typeof CPU_PHASES[number];
/** A GPU pass name. */
export type GpuPass = typeof GPU_PASSES[number];
/** A mark name. */
export type TraceMark = typeof TRACE_MARKS[number];

/** A GPU measurement of one frame and view, as it arrives some frames after the draw. */
export interface TraceSample {
  /** `trace.run` at the time the frame was submitted. */
  run: number;
  /** Engine clock frame of the draw. */
  frame: number;
  /** View index; a single camera is view 0. */
  view: number;
  /** Start and end of the span on the GPU's clock, in milliseconds, when the source has them. */
  beginMs?: number;
  endMs?: number;
  /** First pass begin to last pass end. */
  spanMs: number;
  /** Frame during which the result arrived. */
  arrivalFrame: number;
}

/** One submitted frame and view. Times are milliseconds; `null` means not measured, never zero cost. */
export interface TraceFrame {
  run: number;
  frame: number;
  /** View index; a single camera is view 0. */
  view: number;
  /** Time of the animation callback, on the clock of `performance.now()`. */
  now: number;
  /** Time since the previous submitted frame of the run. `null` on the further views of a frame. */
  intervalMs: number | null;
  /** Time the application's draw call took. `null` on the further views of a frame. */
  callerMs: number | null;
  /** CPU phases of the whole frame; the further views of a frame repeat them. */
  cpuMs: Record<CpuPhase, number>;
  /** GPU span of this frame and view, attached when its result arrives. */
  gpuMs: number | null;
  gpuBeginMs: number | null;
  gpuEndMs: number | null;
  gpuPassMs: Record<GpuPass, number | null>;
  /** Frame during which the GPU result arrived. */
  arrivedOn: number | null;
  marks: TraceMark[];
  /** Total time of each application span that ran in this frame. */
  spans: Record<string, number>;
  /** Callbacks skipped since the previous submitted frame. */
  skippedBefore: number;
  /** Part of the warm-up, so left out of statistics. */
  warmup: boolean;
  drawCalls: number;
  triangles: number;
}

/** A callback that submitted no frame. */
export interface SkippedCallback {
  run: number;
  now: number;
  reason: 'queue' | 'app';
}

/** Results that did not fill a row. */
export interface TraceCounters {
  /** GPU results whose row had already left the ring. */
  expired: number;
  /** Results for a row that already had one, and repeated (frame, view) rows. */
  duplicate: number;
  /** Results lost or not attributable: overwritten readbacks, an unrecorded view, run or frame, a bad span. */
  dropped: number;
}

/** Facts about the run, kept beside the frames and written into an export. No assets and no images. */
export interface TraceMeta {
  adapter?: { vendor: string; architecture: string; fallback: boolean } | null;
  browser?: string | null;
  backend?: string | null;
  /** The application's build or commit. */
  build?: string | null;
  sceneHash?: string | null;
  cameraTrack?: string | null;
  viewport?: { width: number; height: number } | null;
  scale?: number | null;
  quality?: string | null;
}

/** Options of `createTrace`. */
export interface TraceOptions {
  /** Rows kept (one per submitted frame and view), and as many skipped callbacks. @default 240 */
  capacity?: number;
  /** Submitted frames at the start of each run left out of statistics. @default 0 */
  warmup?: number;
  /** Distinct application span names. @default 16 */
  maxSpans?: number;
  /** Clock of spans, in milliseconds. @default performance.now */
  clock?: () => number;
}

/** The stats fields a trace reads; `engine.stats` has them all. */
export type TraceStats = Pick<Stats, 'frame' | 'tier' | 'width' | 'height' | 'cpuMs' | 'gpuMs' | 'timestampQuery' | 'gpuSamples'
  | 'gpuSampleFrame' | 'gpuSampleView' | 'renderScale' | 'renderWidth' | 'renderHeight' | 'drawCalls' | 'triangles'
  | 'pipelines' | 'lateCompiles' | 'textureBytes' | 'bufferBytes' | 'sceneBuildMs' | 'taa'>;

/** A running application span. */
export interface TraceSpan {
  /** Stops the span. Does nothing when it is not running. */
  end(): void;
}

/** What became of a GPU result handed to `Trace.sample`. */
export type SampleResult = 'stored' | 'expired' | 'duplicate' | 'dropped';

/** A bounded ring of submitted frames, keyed by run, frame and view. */
export interface Trace {
  readonly capacity: number;
  readonly warmup: number;
  /** Current run, from 1. */
  readonly run: number;
  /** Rows held. */
  readonly length: number;
  readonly counters: TraceCounters;
  readonly meta: TraceMeta;
  /** Names of what has been collecting into this trace. */
  readonly instrumentation: Set<string>;
  /** While true no row is added, but late GPU results still reach their rows. */
  paused: boolean;
  /**
   * Adds the frame `stats` describes, and attaches any GPU result that arrived with it.
   * @param now Time of the animation callback in milliseconds.
   * @param view View index. Record each view of a view list; the first carries the interval and caller time.
   * @param callerMs Time the draw call took; leave out when it was not measured.
   * @param intervalMs Callback interval when `now` is not the callback's own time; a value of 0 or less means missing.
   */
  record(now: number, stats: TraceStats, view?: number, callerMs?: number, intervalMs?: number): void;
  /**
   * `record` without number arguments, which V8 can box: write `now`, `callerMs` (NaN: not measured) and `intervalMs`
   * (NaN: from `now`; 0 or less: missing) into `input`, then call `commit`.
   */
  readonly input: Float64Array;
  commit(stats: TraceStats, view: number): void;
  /** Attaches a GPU result to the row of its run, frame and view. Use it for results `record` cannot see. */
  sample(sample: TraceSample): SampleResult;
  /** Records a callback that submitted nothing. `'queue'` also marks the next frame with `queuePressure`. */
  skip(now: number, reason?: 'queue' | 'app'): void;
  /** Marks the next submitted frame. */
  mark(mark: TraceMark): void;
  /**
   * Starts an application span and returns it; `end()` stops it. Time of one name adds up within a frame, and a
   * nested start of the same name counts once. The same object comes back for the same name, so this allocates only
   * the first time.
   */
  span(name: string): TraceSpan;
  /** Starts a new run: the next frame has no interval. Rows of earlier runs stay. */
  restart(): void;
  /** Empties the ring and the counters and starts a new run. */
  clear(): void;
  /** Row `index`, 0 the oldest. Allocates. */
  at(index: number): TraceFrame;
  /** Every row, oldest first. Allocates. */
  frames(): TraceFrame[];
  /** The skipped callbacks held, oldest first. Allocates. */
  skipped(): SkippedCallback[];
}

const PHASES = CPU_PHASES.length, PASSES = GPU_PASSES.length;
// Why a GPU result filled no row.
const EXPIRED = -1, DUPLICATE = -2, DROPPED = -3;

function count(value: number, least: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < least) fail(`createTrace: ${what} must be a whole number from ${least}`);
  return value;
}

/** Creates an empty trace. */
export function createTrace(options: TraceOptions = {}): Trace {
  const capacity = count(options.capacity ?? 240, 1, 'capacity');
  const warmup = count(options.warmup ?? 0, 0, 'warmup');
  const maxSpans = count(options.maxSpans ?? 16, 0, 'maxSpans');
  const clock = options.clock ?? (() => performance.now());

  const floats = (n: number) => new Float64Array(n);
  const rRun = floats(capacity), rFrame = floats(capacity), rView = floats(capacity), rNow = floats(capacity);
  const rInterval = floats(capacity), rCaller = floats(capacity), rArrived = floats(capacity);
  const rGpu = floats(capacity), rBegin = floats(capacity), rEnd = floats(capacity);
  const rCpu = floats(capacity * PHASES), rPass = floats(capacity * PASSES), rSpan = floats(capacity * maxSpans);
  const rDraws = floats(capacity), rTriangles = floats(capacity), rSkipped = floats(capacity);
  const rMarks = new Uint8Array(capacity), rWarm = new Uint8Array(capacity);
  const skipNow = floats(capacity), skipRun = floats(capacity);
  const skipQueue = new Uint8Array(capacity);
  const input = floats(3);

  const names: string[] = [];
  const spans = new Map<string, TraceSpan>(), spanIndex = new Map<string, number>();
  const depth = new Int32Array(maxSpans), ran = new Uint8Array(maxSpans);
  const started = floats(maxSpans), spent = floats(maxSpans);
  const counters: TraceCounters = { expired: 0, duplicate: 0, dropped: 0 };
  // A result on its way into a row: span, begin, end, arrival frame. A typed array, so that no number is boxed.
  const result = floats(4);
  const SPAN = 0, BEGIN = 1, END = 2, ARRIVAL = 3;
  let next = 0, length = 0, skipNext = 0, skipLength = 0;
  let run = 1, submitted = 0, evicted = false, paused = false, seen = false;
  let pendingMarks = 0, pendingSkips = 0, tier = '';
  // Numbers that change every frame live in typed arrays: a closure variable holding a double boxes each new value.
  const state = floats(16);
  const LAST_NOW = 0, FIRST_FRAME = 1, SAMPLES = 2, SAMPLE_FRAME = 3, SAMPLE_VIEW = 4, SCALE = 5, WIDTH = 6, HEIGHT = 7,
    RENDER_WIDTH = 8, RENDER_HEIGHT = 9, PIPELINES = 10, LATE = 11, TEXTURES = 12, BUFFERS = 13, BUILD = 14, HISTORY = 15;

  const forget = (): void => {
    state[LAST_NOW] = NaN;
    state[FIRST_FRAME] = NaN;
    submitted = 0;
    pendingMarks = 0;
    pendingSkips = 0;
    seen = false;
    spent.fill(0);
    depth.fill(0);
    ran.fill(0);
  };
  forget();

  const slot = (index: number): number => (next - length + index + capacity) % capacity;

  /** The row of (run, frame, view), newest first, or -1. */
  const find = (wantRun: number, frame: number, view: number): number => {
    for (let i = length - 1; i >= 0; i--) {
      const s = slot(i);
      if (rRun[s] === wantRun && rFrame[s] === frame && rView[s] === view) return s;
    }
    return -1;
  };

  /** Moves `result` into the row of (run, frame, view), or counts why it cannot; the row, or EXPIRED, DUPLICATE, DROPPED. */
  const place = (wantRun: number, frame: number, view: number): number => {
    const s = find(wantRun, frame, view);
    if (s < 0) {
      if (evicted && length > 0 && wantRun === run && frame >= state[FIRST_FRAME] && frame < rFrame[slot(0)]) {
        counters.expired++;
        return EXPIRED;
      }
      counters.dropped++;
      return DROPPED;
    }
    if (!Number.isNaN(rArrived[s])) { counters.duplicate++; return DUPLICATE; }
    // A span of 0 is a measurement: a browser rounds timestamps (Chrome to 0.1 ms), and a cheap view ends where it began.
    if (!(result[SPAN] >= 0 && result[SPAN] < Infinity)) { counters.dropped++; return DROPPED; }
    rGpu[s] = result[SPAN];
    rBegin[s] = result[BEGIN];
    rEnd[s] = result[END];
    rArrived[s] = result[ARRIVAL];
    return s;
  };

  /** What today's stats know about the GPU: one result at a time, of the single camera. */
  const attachResult = (stats: TraceStats): void => {
    if (!stats.timestampQuery) return;
    const samples = stats.gpuSamples, frame = stats.gpuSampleFrame ?? 0, view = stats.gpuSampleView ?? -1;
    const before = state[SAMPLES];
    const fresh = samples !== before || frame !== state[SAMPLE_FRAME] || view !== state[SAMPLE_VIEW];
    // Readbacks that completed between two records leave only the last one in stats.
    if (seen && samples > before + 1) counters.dropped += samples - before - 1;
    state[SAMPLES] = samples;
    state[SAMPLE_FRAME] = frame;
    state[SAMPLE_VIEW] = view;
    if (!fresh || !(frame > 0) || view < 0) return;
    const gpu = stats.gpuMs;
    result[SPAN] = gpu.total;
    result[BEGIN] = NaN;
    result[END] = NaN;
    result[ARRIVAL] = stats.frame;
    const s = place(run, frame, view);
    if (s < 0) return;
    // A pass that did not run reads 0: missing, not free. Field by field, as a keyed load of a double boxes it.
    const at = s * PASSES;
    rPass[at + 0] = gpu.main > 0 ? gpu.main : NaN;
    rPass[at + 1] = gpu.output > 0 ? gpu.output : NaN;
    rPass[at + 2] = gpu.shadow > 0 ? gpu.shadow : NaN;
    rPass[at + 3] = gpu.bloom > 0 ? gpu.bloom : NaN;
    rPass[at + 4] = gpu.dof > 0 ? gpu.dof : NaN;
    rPass[at + 5] = gpu.depth > 0 ? gpu.depth : NaN;
    rPass[at + 6] = gpu.glass > 0 ? gpu.glass : NaN;
    rPass[at + 7] = gpu.ambient > 0 ? gpu.ambient : NaN;
  };

  const changes = (stats: TraceStats): number => {
    let marks = 0;
    const history = stats.taa.historyFrames;
    if (seen) {
      if (stats.renderScale !== state[SCALE] || stats.width !== state[WIDTH] || stats.height !== state[HEIGHT]
        || stats.renderWidth !== state[RENDER_WIDTH] || stats.renderHeight !== state[RENDER_HEIGHT]) marks |= 1 << 1;
      if (stats.pipelines > state[PIPELINES] || stats.lateCompiles > state[LATE]) marks |= 1 << 3;
      if (stats.textureBytes > state[TEXTURES] || stats.bufferBytes > state[BUFFERS] || stats.sceneBuildMs !== state[BUILD]) marks |= 1 << 4;
      if (history === 0 && (state[HISTORY] > 0 || stats.taa.jitterX !== 0 || stats.taa.jitterY !== 0)) marks |= 1 << 5;
    }
    state[SCALE] = stats.renderScale;
    state[WIDTH] = stats.width;
    state[HEIGHT] = stats.height;
    state[RENDER_WIDTH] = stats.renderWidth;
    state[RENDER_HEIGHT] = stats.renderHeight;
    state[PIPELINES] = stats.pipelines;
    state[LATE] = stats.lateCompiles;
    state[TEXTURES] = stats.textureBytes;
    state[BUFFERS] = stats.bufferBytes;
    state[BUILD] = stats.sceneBuildMs;
    state[HISTORY] = history;
    return marks;
  };

  const commit = (stats: TraceStats, view: number): void => {
    const frame = stats.frame;
    if (paused) {
      attachResult(stats);
      pendingMarks = 0;
      pendingSkips = 0;
      spent.fill(0);
      ran.fill(0);
      state[LAST_NOW] = NaN;
      return;
    }
    if (find(run, frame, view) >= 0) { counters.duplicate++; return; }
    const last = length > 0 ? slot(length - 1) : -1;
    // A further view of the frame just recorded: its callback, caller time and spans count once.
    const sameFrame = last >= 0 && rRun[last] === run && rFrame[last] === frame;
    const warm = sameFrame ? rWarm[last] : submitted < warmup ? 1 : 0;
    const s = next, now = input[0];
    next = (next + 1) % capacity;
    if (length < capacity) length++;
    else evicted = true;
    if (Number.isNaN(state[FIRST_FRAME])) state[FIRST_FRAME] = frame;
    rRun[s] = run;
    rFrame[s] = frame;
    rView[s] = view;
    rNow[s] = now;
    let interval = input[2];
    if (sameFrame) interval = NaN;
    else if (Number.isNaN(interval)) interval = now - state[LAST_NOW];
    else if (interval <= 0) interval = NaN;
    rInterval[s] = interval >= 0 ? interval : NaN;
    state[LAST_NOW] = now;
    rCaller[s] = sameFrame ? NaN : input[1];
    rGpu[s] = NaN;
    rBegin[s] = NaN;
    rEnd[s] = NaN;
    rArrived[s] = NaN;
    const cpu = stats.cpuMs, c = s * PHASES;
    rCpu[c + 0] = cpu.update;
    rCpu[c + 1] = cpu.frame;
    rCpu[c + 2] = cpu.transforms;
    rCpu[c + 3] = cpu.cull;
    rCpu[c + 4] = cpu.sort;
    rCpu[c + 5] = cpu.drawList;
    rCpu[c + 6] = cpu.encode;
    rCpu[c + 7] = cpu.render;
    rCpu[c + 8] = cpu.total;
    rCpu[c + 9] = cpu.shadow;
    rCpu[c + 10] = cpu.cluster;
    rCpu[c + 11] = cpu.lifecycle;
    rCpu[c + 12] = cpu.particles;
    for (let p = 0; p < PASSES; p++) rPass[s * PASSES + p] = NaN;
    for (let i = 0; i < maxSpans; i++) rSpan[s * maxSpans + i] = ran[i] ? spent[i] : NaN;
    spent.fill(0);
    ran.fill(0);
    rDraws[s] = stats.drawCalls;
    rTriangles[s] = stats.triangles;
    rMarks[s] = changes(stats) | pendingMarks;
    rSkipped[s] = pendingSkips;
    rWarm[s] = warm;
    if (!sameFrame) submitted++;
    pendingMarks = 0;
    pendingSkips = 0;
    tier = stats.tier;
    attachResult(stats);
    seen = true;
  };

  const number = (v: number): number | null => (Number.isNaN(v) ? null : v);

  const at = (index: number): TraceFrame => {
    if (!Number.isInteger(index) || index < 0 || index >= length) fail(`trace.at: row ${index} out of range (the trace has ${length})`);
    const s = slot(index);
    const cpuMs = {} as Record<CpuPhase, number>, gpuPassMs = {} as Record<GpuPass, number | null>;
    CPU_PHASES.forEach((name, p) => { cpuMs[name] = rCpu[s * PHASES + p]; });
    GPU_PASSES.forEach((name, p) => { gpuPassMs[name] = number(rPass[s * PASSES + p]); });
    const spanTimes: Record<string, number> = {};
    names.forEach((name, i) => {
      const t = rSpan[s * maxSpans + i];
      if (!Number.isNaN(t)) spanTimes[name] = t;
    });
    return {
      run: rRun[s], frame: rFrame[s], view: rView[s], now: rNow[s], intervalMs: number(rInterval[s]), callerMs: number(rCaller[s]),
      cpuMs, gpuMs: number(rGpu[s]), gpuBeginMs: number(rBegin[s]), gpuEndMs: number(rEnd[s]), gpuPassMs, arrivedOn: number(rArrived[s]),
      marks: TRACE_MARKS.filter((_, i) => rMarks[s] & (1 << i)), spans: spanTimes,
      skippedBefore: rSkipped[s], warmup: rWarm[s] === 1, drawCalls: rDraws[s], triangles: rTriangles[s],
    };
  };

  const trace: Trace = {
    capacity, warmup, counters, input, commit,
    meta: {},
    instrumentation: new Set<string>(),
    get run() { return run; },
    get length() { return length; },
    get paused() { return paused; },
    set paused(value) { paused = value; },
    record(now, stats, view = 0, callerMs = NaN, intervalMs = NaN) {
      input[0] = now;
      input[1] = callerMs;
      input[2] = intervalMs;
      commit(stats, view);
    },
    sample(sample) {
      result[SPAN] = sample.spanMs;
      result[BEGIN] = sample.beginMs ?? NaN;
      result[END] = sample.endMs ?? NaN;
      result[ARRIVAL] = sample.arrivalFrame;
      const s = place(sample.run, sample.frame, sample.view);
      return s >= 0 ? 'stored' : s === EXPIRED ? 'expired' : s === DUPLICATE ? 'duplicate' : 'dropped';
    },
    skip(now, reason = 'queue') {
      if (paused) return;
      skipNow[skipNext] = now;
      skipRun[skipNext] = run;
      skipQueue[skipNext] = reason === 'queue' ? 1 : 0;
      skipNext = (skipNext + 1) % capacity;
      if (skipLength < capacity) skipLength++;
      pendingSkips++;
      if (reason === 'queue') pendingMarks |= 1 << 2;
    },
    mark(mark) {
      const i = TRACE_MARKS.indexOf(mark);
      if (i < 0) fail(`trace.mark: unknown mark '${mark}'`);
      pendingMarks |= 1 << i;
    },
    span(name) {
      let span = spans.get(name);
      if (span === undefined) {
        if (typeof name !== 'string' || name === '') fail('trace.span: a span needs a name');
        const i = names.length;
        if (i >= maxSpans) fail(`trace.span: '${name}' is one name more than maxSpans (${maxSpans})`);
        names.push(name);
        // Rows written before this name existed have no time for it.
        for (let row = 0; row < capacity; row++) rSpan[row * maxSpans + i] = NaN;
        span = {
          end() {
            if (depth[i] === 0 || --depth[i] > 0) return;
            spent[i] += clock() - started[i];
            ran[i] = 1;
          },
        };
        spans.set(name, span);
        spanIndex.set(name, i);
        trace.instrumentation.add('spans');
      }
      const i = spanIndex.get(name)!;
      if (depth[i]++ === 0) started[i] = clock();
      return span;
    },
    restart() {
      run++;
      forget();
    },
    clear() {
      next = length = skipNext = skipLength = 0;
      counters.expired = counters.duplicate = counters.dropped = 0;
      evicted = false;
      trace.restart();
    },
    at,
    frames() {
      return Array.from({ length }, (_, i) => at(i));
    },
    skipped() {
      return Array.from({ length: skipLength }, (_, i) => {
        const s = (skipNext - skipLength + i + capacity) % capacity;
        return { run: skipRun[s], now: skipNow[s], reason: skipQueue[s] ? 'queue' : 'app' };
      });
    },
  };
  latest.set(trace, () => ({
    viewport: length > 0 ? { width: state[WIDTH], height: state[HEIGHT] } : null,
    scale: length > 0 ? state[SCALE] : null,
    quality: tier || null,
  }));
  return trace;
}

/** The latest viewport, scale and quality tier each trace saw, for its export. */
export const latest = new WeakMap<Trace, () => Pick<TraceMeta, 'viewport' | 'scale' | 'quality'>>();
