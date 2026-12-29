// The runtime advisor of `zorzajs/devtools` (docs/reference/api/devtools.md#performance-advisor). It reads a trace
// that misses a budget, names what its counters point at, and tries the host's switches one at a time as alternating
// paired runs against the original, with the verdict rule of `zorzajs bench` (paired.ts). It applies nothing for the
// caller: every switch is restored before the next run of the original, also after an error or a cancellation.
import { fail } from '../core/assert.ts';
import { median, nearestRank, noiseOf, pairedDeltas } from './paired-stats.ts';
import { changeOf, MIN_FRAMES, MIN_PAIRS, pairOrder } from './paired.ts';
import { resolveMaterial } from '../render/content-defaults.ts';
import { alphaClass, FEATURE_COLORS, geometryFeatures, materialFeatures, materialFeatures2 } from '../render/materials.ts';
import type { SceneContent } from '../scene-contract/content-types.ts';
import type { MemorySnapshot } from '../gpu/memory-inspector.ts';
import type { ReplayImage } from './replay.ts';
import type { CpuPhase, GpuPass, TraceFrame, TraceMeta } from './trace.ts';

/** The `format` field of an advice report. */
export const ADVICE_FORMAT = 'zorzajs.advice';
/** The `version` field this build writes and reads. */
export const ADVICE_VERSION = 1;

/** What a switch changes. Trials run in this order: the plan's camera-turn probes first. */
export const SWITCH_KINDS = [
  'shadows', 'resolution', 'material', 'gi', 'post', 'batching', 'culling', 'animation', 'other',
] as const;
/** A kind of switch. */
export type SwitchKind = typeof SWITCH_KINDS[number];

/** Kinds whose saving is GPU time, which a CPU clock does not show. */
const GPU_KINDS: ReadonlySet<SwitchKind> = new Set(['resolution', 'material', 'post']);
/** The pass a kind acts on, when the switch names no target. */
const KIND_PASS: Partial<Record<SwitchKind, GpuPass>> = { shadows: 'shadow', resolution: 'main', material: 'main' };
/** CPU phases that are parts of a frame; `render` and `total` contain them. */
const LEAF_PHASES: readonly CpuPhase[] = ['update', 'frame', 'transforms', 'cull', 'sort', 'drawList', 'encode', 'shadow', 'cluster', 'lifecycle', 'particles'];

/** Counters of `engine.stats` that trace rows do not hold, for one frame. */
export interface AdvisorCounters {
  /** `TraceFrame.frame`. */
  readonly frame: number;
  readonly shadowViewsUpdated: number;
  readonly shadowStaticRenders: number;
  readonly uploadBytes: number;
}

/** One run of the track: its trace rows, warm-up marked. */
export interface AdvisorRun {
  readonly rows: readonly TraceFrame[];
  readonly counters?: readonly AdvisorCounters[];
  readonly meta?: TraceMeta;
  /** `trace.instrumentation`: a run with the overlay open is refused. */
  readonly instrumentation?: Iterable<string>;
  /** What the run changed in order to measure, for the report's notes. */
  readonly notes?: readonly string[];
}

/** Puts a switch back. */
export type Restore = () => void | Promise<void>;

/** One change the host can make to the running scene and take back. */
export interface AdvisorSwitch {
  /** Unique name, such as `shadows-off`. */
  readonly id: string;
  readonly kind: SwitchKind;
  /** What it changes, in words that repeat the experiment by hand. */
  readonly change: string;
  /** The pass, material or object it acts on. */
  readonly target?: string;
  /** View index, when it acts on one view of a list. */
  readonly view?: number;
  /** Whether the variant is a deliberate loss of quality. @default true */
  readonly lowersQuality?: boolean;
  /** Why it cannot be used now, or null. */
  unavailable?(): string | null;
  /** Makes the change and returns what takes it back. If it throws, it has changed nothing. */
  apply(): Restore | Promise<Restore>;
  /**
   * Puts the original into the condition the variant is compared under, and returns what takes it back. It is held
   * while the original's picture for this switch is drawn. Without it the original is drawn as it is.
   */
  baseline?(): Restore | Promise<Restore>;
}

/** What the advisor works through. */
export interface AdvisorHost {
  /**
   * Draws the reproducible track from a known reset, warm-up included, and returns its rows. Without it no trial runs
   * and the report holds the candidates of `trace`, to compare by hand.
   */
  run?(signal?: AbortSignal): Promise<AdvisorRun>;
  /** A recorded run to start from. @default the first run of `run` */
  readonly trace?: AdvisorRun;
  readonly switches?: readonly AdvisorSwitch[];
  /** Draws one fixed pose and reads it, for the quality difference. Called in untimed replays only. */
  image?(signal?: AbortSignal): Promise<ReplayImage>;
  /** A load and release of what may be retained, and the memory inspector's snapshot (`inspectMemory`). */
  readonly memory?: { snapshot(): MemorySnapshot; cycle(): Promise<void> };
  /**
   * What `createScene` was given. With it the report's notes say how many programs exist only because a few meshes
   * differ from the others in having vertex colours.
   */
  readonly content?: SceneContent;
}

/** Options of `analyzeScene`. */
export interface AdvisorOptions {
  /** Frame budget in milliseconds, of the `metric`. */
  budgetMs: number;
  /**
   * The cost of a frame: `'work'` is the longer of its CPU time and, where measured, its GPU span; `'interval'` is the
   * time between callbacks, which says something only when frames are not paced by the display.
   * @default 'work'
   */
  metric?: 'work' | 'interval';
  /** The percentile of a run's frames that is compared. @default 95 */
  percentile?: 50 | 95 | 99;
  /** Alternating pairs of the A/A estimate and of each round of a trial, from 5. @default 5 */
  pairs?: number;
  /** A saving below this is never confirmed, whatever the noise. @default 0.1 */
  minSavingMs?: number;
  /** A saving below this share of the original is never confirmed. @default 0.02 */
  minSavingRatio?: number;
  /** Load and release cycles of `host.memory` compared after a first one that is not. @default 2 */
  memoryCycles?: number;
  signal?: AbortSignal;
  /** Progress, one line per step. */
  log?(message: string): void;
}

/** A frame over budget. */
export interface AdviceFrame {
  readonly run: number;
  readonly frame: number;
  readonly view: number;
  readonly costMs: number;
}

/** Something the trace's counters point at. It is an observation: only a trial confirms a saving. */
export interface Candidate {
  readonly source: 'cpu' | 'gpu' | 'span' | 'shadow-refresh' | 'upload' | 'batches' | 'mark';
  readonly name: string;
  /** Median over the frames over budget, in ms for time sources, else a count or bytes. */
  readonly over: number;
  /** Median over the frames within budget; null when every frame is over. */
  readonly ordinary: number | null;
  /** The frames over budget that show it, up to 20. */
  readonly frames: readonly number[];
}

/** `confirmed` is the only status that recommends anything. */
export type FindingStatus = 'confirmed' | 'unchanged' | 'inconclusive' | 'slower' | 'incomplete' | 'failed';

/** The whole-frame time a trial saved: paired original minus variant. */
export interface Saving {
  readonly medianMs: number;
  /** Median of the paired savings as a share of the original, 0 to 1. */
  readonly ratio: number;
  /** An order-statistic interval of the median, which holds it with probability `coverage`. */
  readonly lowMs: number;
  readonly highMs: number;
  readonly coverage: number;
  readonly pairs: number;
}

/** How a variant's picture differs from the original's, 8-bit channel values. */
export interface QualityDifference {
  readonly meanAbs: number;
  readonly maxAbs: number;
  /** Share of pixels with a channel more than 2 apart. */
  readonly changed: number;
}

/** The result of one trial. */
export interface Finding {
  readonly id: string;
  readonly kind: SwitchKind;
  readonly status: FindingStatus;
  readonly change: string;
  readonly detail: string;
  readonly target: string | null;
  readonly view: number | null;
  /**
   * Frames over budget that the trial is about, costliest first, up to 20: all of them, or for a shadow switch those
   * that refreshed a shadow view. `affected` holds their views and costs.
   */
  readonly frames: readonly number[];
  /** The GPU pass the trial acts on and its median in the original; null where not measured. */
  readonly pass: { name: GpuPass; originalMs: number } | null;
  readonly lowersQuality: boolean;
  readonly saving: Saving | null;
  /** The percentile of each run in ms: a second round is made only to confirm a saving. */
  readonly rounds: readonly { original: readonly number[]; variant: readonly number[] }[];
  readonly quality: QualityDifference | null;
  readonly reproduce: string;
}

/** A tracked GPU resource that stayed after a load and release. */
export interface Retained {
  readonly label: string;
  readonly kind: string;
  readonly format: string | null;
  readonly bytes: number;
  /** The owners that hold the new copies. */
  readonly owners: readonly string[];
  /** Copies added per cycle. */
  readonly added: readonly number[];
  /** `confirmed`: one more in every cycle. `once`: added in some cycles only, so possibly a cache filling. */
  readonly status: 'confirmed' | 'once';
}

/** The report of `analyzeScene`. */
export interface Advice {
  readonly format: typeof ADVICE_FORMAT;
  readonly version: typeof ADVICE_VERSION;
  /** `within-budget`: no frame cost more than the budget, so no trial ran. `candidates-only`: no `host.run`. */
  readonly status: 'within-budget' | 'analyzed' | 'candidates-only';
  readonly budgetMs: number;
  readonly metric: 'work' | 'interval';
  readonly percentile: number;
  readonly pairs: number;
  readonly meta: TraceMeta;
  /** `unavailable`: no GPU time was measured, so no cost is attributed to a GPU pass. */
  readonly gpu: 'measured' | 'unavailable';
  readonly original: { frames: number; p50Ms: number; p95Ms: number; missed: number };
  /** What the original differed from itself by; null when no trial ran. */
  readonly noise: { ms: number; ratio: number; pairs: number } | null;
  /** Frames over budget, costliest first, up to 20. */
  readonly affected: readonly AdviceFrame[];
  readonly candidates: readonly Candidate[];
  /** Confirmed savings first, the largest first; every trial is listed. */
  readonly findings: readonly Finding[];
  readonly skipped: readonly { id: string; kind: SwitchKind; reason: string }[];
  readonly retained: readonly Retained[] | null;
  readonly notes: readonly string[];
}

const TOP = 20;

interface Settings {
  budget: number;
  metric: 'work' | 'interval';
  percentile: number;
  pairs: number;
  minMs: number;
  minRatio: number;
  cycles: number;
}

function settingsOf(o: AdvisorOptions): Settings {
  if (!(o?.budgetMs > 0 && o.budgetMs < Infinity)) fail('analyzeScene: budgetMs must be a number of milliseconds above 0');
  const metric = o.metric ?? 'work';
  if (metric !== 'work' && metric !== 'interval') fail(`analyzeScene: metric must be 'work' or 'interval', not '${String(metric)}'`);
  const percentile = o.percentile ?? 95;
  if (percentile !== 50 && percentile !== 95 && percentile !== 99) fail('analyzeScene: percentile must be 50, 95 or 99');
  const pairs = o.pairs ?? MIN_PAIRS;
  if (!Number.isSafeInteger(pairs) || pairs < MIN_PAIRS) fail(`analyzeScene: pairs must be a whole number from ${MIN_PAIRS}`);
  const minMs = o.minSavingMs ?? 0.1, minRatio = o.minSavingRatio ?? 0.02;
  if (!(minMs >= 0) || !(minRatio >= 0)) fail('analyzeScene: minSavingMs and minSavingRatio must be 0 or more');
  const cycles = o.memoryCycles ?? 2;
  if (!Number.isSafeInteger(cycles) || cycles < 2) fail('analyzeScene: memoryCycles must be a whole number from 2');
  return { budget: o.budgetMs, metric, percentile, pairs, minMs, minRatio, cycles };
}

function checkSwitches(switches: readonly AdvisorSwitch[]): void {
  const ids = new Set<string>();
  for (const s of switches) {
    if (typeof s?.id !== 'string' || s.id === '' || ids.has(s.id)) fail(`analyzeScene: every switch needs its own id, not '${String(s?.id)}'`);
    ids.add(s.id);
    if (!SWITCH_KINDS.includes(s.kind)) fail(`analyzeScene: switch '${s.id}' has the unknown kind '${String(s.kind)}'`);
    if (typeof s.change !== 'string' || typeof s.apply !== 'function') fail(`analyzeScene: switch '${s.id}' needs change and apply()`);
  }
}

/** The frames of a run, warm-up left out, with their views together. */
interface Frame {
  readonly first: TraceFrame;
  /** The GPU time of the views that have one, in ms (`gpuOf`); null when none has. */
  readonly gpu: number | null;
  /** Some view has no GPU time, so `gpu` is only the least the frame took. */
  readonly partial: boolean;
  /** The view with the longest span. */
  readonly view: number;
}

/**
 * The GPU time of one frame's rows. Where every span has its begin and end, the views share a clock and may overlap:
 * from the first begin to the last end. Without them (WebGL 2's elapsed queries) spans follow one another, so they add.
 */
function gpuOf(rows: readonly TraceFrame[]): number | null {
  let measured = rows.filter(r => r.gpuMs !== null);
  if (measured.length <= 1) return measured.length === 0 ? null : measured[0].gpuMs;
  // A span of 0 adds nothing, and arrives without its ends.
  if (measured.some(r => r.gpuMs! > 0)) measured = measured.filter(r => r.gpuMs! > 0);
  if (measured.every(r => r.gpuBeginMs !== null && r.gpuEndMs !== null)) {
    return Math.max(...measured.map(r => r.gpuEndMs!)) - Math.min(...measured.map(r => r.gpuBeginMs!));
  }
  return measured.reduce((sum, r) => sum + r.gpuMs!, 0);
}

function framesOf(rows: readonly TraceFrame[]): Frame[] {
  const grouped = new Map<string, TraceFrame[]>();
  for (const row of rows) {
    if (row.warmup) continue;
    const key = `${row.run}/${row.frame}`, group = grouped.get(key);
    if (group === undefined) grouped.set(key, [row]);
    else group.push(row);
  }
  return [...grouped.values()].map((group): Frame => ({
    first: group[0], gpu: gpuOf(group), partial: group.some(r => r.gpuMs === null),
    view: group.reduce((longest, r) => ((r.gpuMs ?? 0) > (longest.gpuMs ?? 0) ? r : longest)).view,
  }));
}

/** The cost of a frame, or null when it does not have what the metric needs. */
function costOf(frame: Frame, s: Settings, timed: boolean): number | null {
  if (s.metric === 'interval') return frame.first.intervalMs;
  const cpu = Math.max(frame.first.callerMs ?? 0, frame.first.cpuMs.total);
  if (!timed) return cpu;
  const cost = Math.max(cpu, frame.gpu ?? 0);
  // Where the original had GPU time, a frame without all of it would look cheaper than it was. A frame already over
  // budget by what was measured stays: a stall can cost the readback its sample.
  return (frame.gpu !== null && !frame.partial) || cost > s.budget ? cost : null;
}

/** A run's percentile, or null when fewer than MIN_FRAMES of its frames, or than half, have a cost. */
function runValue(run: AdvisorRun, s: Settings, timed: boolean): number | null {
  const frames = framesOf(run.rows);
  const costs = frames.map(f => costOf(f, s, timed)).filter((v): v is number => v !== null);
  return costs.length < Math.max(MIN_FRAMES, frames.length / 2) ? null : nearestRank(costs, s.percentile);
}

function checkInstrumentation(run: AdvisorRun): void {
  for (const name of run.instrumentation ?? []) {
    if (name === 'overlay') fail('analyzeScene: close the devtools overlay: it reads the trace while the frames are timed');
  }
}

const rounded = (v: number): number => Math.round(v * 1000) / 1000;
const medianOf = (values: readonly (number | null)[]): number | null => {
  const found = values.filter((v): v is number => v !== null);
  return found.length ? median(found) : null;
};

/** What the frames over budget have more of than the others. */
function candidatesOf(run: AdvisorRun, over: readonly Frame[], ordinary: readonly Frame[], s: Settings): Candidate[] {
  if (over.length === 0) return [];
  const counters = new Map((run.counters ?? []).map(c => [c.frame, c]));
  const out: Candidate[] = [];
  const add = (source: Candidate['source'], name: string, read: (f: Frame) => number | null, show: (o: number, n: number | null) => boolean): void => {
    const high = medianOf(over.map(read));
    if (high === null) return;
    const low = medianOf(ordinary.map(read));
    if (!show(high, low)) return;
    const mean = low ?? 0;
    const frames = over.filter(f => (read(f) ?? 0) > mean).slice(0, TOP).map(f => f.first.frame);
    out.push({ source, name, over: rounded(high), ordinary: low === null ? null : rounded(low), frames });
  };
  // A time series matters when it explains a share of what the slow frames cost more, or of the budget.
  const slow = medianOf(over.map(f => costOf(f, s, f.gpu !== null))) ?? 0;
  const usual = medianOf(ordinary.map(f => costOf(f, s, f.gpu !== null)));
  const least = Math.max(s.minMs, usual === null ? 0.2 * s.budget : 0.25 * Math.max(0, slow - usual));
  const time = (high: number, low: number | null): boolean => high - (low ?? 0) >= least;
  for (const phase of LEAF_PHASES) add('cpu', phase, f => f.first.cpuMs[phase], time);
  for (const pass of Object.keys(over[0].first.gpuPassMs) as GpuPass[]) add('gpu', pass, f => f.first.gpuPassMs[pass], time);
  for (const span of new Set(over.flatMap(f => Object.keys(f.first.spans)))) add('span', span, f => f.first.spans[span] ?? 0, time);
  const more = (high: number, low: number | null): boolean => high > 0 && (low === null || high > low * 1.25);
  const any = (high: number): boolean => high > 0;
  add('shadow-refresh', 'shadow views updated', f => counters.get(f.first.frame)?.shadowViewsUpdated ?? null, any);
  add('shadow-refresh', 'static shadow renders', f => counters.get(f.first.frame)?.shadowStaticRenders ?? null, any);
  add('upload', 'bytes written', f => counters.get(f.first.frame)?.uploadBytes ?? null, more);
  add('batches', 'draw calls', f => f.first.drawCalls, more);
  for (const mark of new Set(over.flatMap(f => f.first.marks))) add('mark', mark, f => (f.first.marks.includes(mark) ? 1 : 0), any);
  return out;
}

/** The narrowest order-statistic interval of the median with at least 90 % coverage. */
function medianInterval(values: readonly number[]): { low: number; high: number; coverage: number } {
  const sorted = [...values].sort((a, b) => a - b), n = sorted.length;
  let k = 1, term = 0.5 ** n, below = term, coverage = 1 - 2 * term;
  // below is P(Bin(n, 1/2) < k); [x_k, x_(n+1-k)] holds the median with probability 1 - 2 × below.
  while (k < Math.floor((n + 1) / 2)) {
    term *= (n - k + 1) / k;
    if (1 - 2 * (below + term) < 0.9) break;
    below += term;
    coverage = 1 - 2 * below;
    k++;
  }
  return { low: sorted[k - 1], high: sorted[n - k], coverage: rounded(coverage) };
}

function difference(a: ReplayImage, b: ReplayImage): QualityDifference | null {
  if (a.width !== b.width || a.height !== b.height) return null;
  let sum = 0, max = 0, changed = 0;
  const pixels = a.width * a.height;
  for (let p = 0; p < pixels; p++) {
    let worst = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.data[p * 4 + c] - b.data[p * 4 + c]);
      sum += d;
      if (d > worst) worst = d;
    }
    if (worst > max) max = worst;
    if (worst > 2) changed++;
  }
  return { meanAbs: rounded(sum / (pixels * 3)), maxAbs: max, changed: rounded(changed / pixels) };
}

/** Applies a switch, or its `baseline`, around `work` and takes it back whatever happens. */
async function withSwitch<T>(sw: AdvisorSwitch, work: () => Promise<T>, side: 'apply' | 'baseline' = 'apply'): Promise<T> {
  const restore = await sw[side]!();
  let failed = false;
  try {
    return await work();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await restore();
    } catch (error) {
      // Every later measurement would be of an unknown setting, so this ends the analysis.
      throw new RestoreError(`analyzeScene: switch '${sw.id}' could not be restored: ${(error as Error).message}${failed ? ' (after a failed run)' : ''}`);
    }
  }
}

class RestoreError extends Error {}

interface Trial {
  original: number[];
  variant: number[];
}

/**
 * A scene makes a program for each material on each kind of mesh it has (SceneOptions.materialPairs 'all'). Where the
 * meshes of a kind differ only in having vertex colours, the few meshes cost the materials' programs a second time.
 */
function programNotes(content: SceneContent): string[] {
  // Materials that differ in nothing a program is made of share one.
  const programs = new Set((content.materials ?? [{}]).map((given, i) => {
    const m = resolveMaterial(given, i);
    return `${materialFeatures(m)}.${materialFeatures2(m)}.${alphaClass(m)}.${!!m.doubleSided}.${m.hook ?? ''}`;
  })).size;
  const kinds = new Map<string, [without: string[], having: string[]]>();
  content.meshes.forEach((mesh, i) => {
    const features = geometryFeatures(mesh), kind = `${mesh.layout}.${features & ~FEATURE_COLORS}`;
    let sides = kinds.get(kind);
    if (sides === undefined) kinds.set(kind, sides = [[], []]);
    sides[features & FEATURE_COLORS ? 1 : 0].push(mesh.name === undefined ? `${i}` : `'${mesh.name}'`);
  });
  return [...kinds.values()].flatMap(([without, having]) => {
    if (without.length === 0 || having.length === 0) return [];
    const [few, lacking] = without.length <= having.length ? [without, true] : [having, false];
    const who = few.length === 1 ? `mesh ${few[0]} has` : `${few.length} meshes (${few.slice(0, 3).join(', ')}${few.length > 3 ? ', …' : ''}) have`;
    return [`${programs} programs exist only because ${who} ${lacking ? 'no ' : ''}vertex colours: `
      + `${lacking ? 'give such a mesh colours' : 'drop the colours'}, or list the pairs in SceneOptions.materialPairs`];
  });
}

async function retainedAfter(memory: NonNullable<AdvisorHost['memory']>, cycles: number, signal?: AbortSignal): Promise<Retained[]> {
  // The first cycle fills caches the engine keeps for itself.
  await memory.cycle();
  let before = memory.snapshot();
  const fresh: MemorySnapshot['resources'][number][][] = [];
  for (let cycle = 0; cycle < cycles; cycle++) {
    signal?.throwIfAborted();
    await memory.cycle();
    const after = memory.snapshot();
    const had = new Set(before.resources.map(r => r.id));
    fresh.push(after.resources.filter(r => !had.has(r.id)));
    before = after;
  }
  // What a later cycle released was replaced, not retained.
  const alive = new Set(before.resources.map(r => r.id));
  const found = new Map<string, { sample: MemorySnapshot['resources'][number]; owners: Set<string>; added: number[] }>();
  fresh.forEach((list, cycle) => {
    for (const r of list) {
      if (!alive.has(r.id)) continue;
      const key = `${r.kind}|${r.label}|${r.format}|${r.bytes}`;
      let entry = found.get(key);
      if (!entry) found.set(key, entry = { sample: r, owners: new Set(), added: Array.from({ length: cycles }, () => 0) });
      entry.owners.add(r.owner);
      entry.added[cycle]++;
    }
  });
  return [...found.values()].map((e): Retained => ({
    label: e.sample.label, kind: e.sample.kind, format: e.sample.format, bytes: e.sample.bytes, owners: [...e.owners],
    added: e.added, status: e.added.every(n => n > 0) ? 'confirmed' : 'once',
  })).sort((a, b) => Number(b.status === 'confirmed') - Number(a.status === 'confirmed') || b.bytes - a.bytes);
}

/**
 * Finds what makes a scene miss its frame budget: names candidates from a trace's counters, then tries the host's
 * switches as paired runs against the original. It changes nothing for good.
 * @throws {EngineError} For bad options or switches, or a run with the overlay open. It rejects with the signal's
 * reason on cancellation, and with an Error when a switch could not be restored.
 */
export async function analyzeScene(host: AdvisorHost, options: AdvisorOptions): Promise<Advice> {
  const s = settingsOf(options);
  const { signal, log = () => {} } = options;
  if (!host || (!host.run && !host.trace)) fail('analyzeScene: the host needs run() or a trace');
  const switches = host.switches ?? [];
  checkSwitches(switches);
  const run = async (): Promise<AdvisorRun> => {
    signal?.throwIfAborted();
    const result = await host.run!(signal);
    signal?.throwIfAborted();
    checkInstrumentation(result);
    return result;
  };

  const start = host.trace ?? await run();
  checkInstrumentation(start);
  const frames = framesOf(start.rows);
  if (frames.length === 0) fail('analyzeScene: the trace has no frame after its warm-up');
  const timed = s.metric === 'work' && frames.some(f => f.gpu !== null);
  const gpu = frames.some(f => f.gpu !== null) ? 'measured' as const : 'unavailable' as const;
  const costs = frames.map(f => ({ f, cost: costOf(f, s, timed) }));
  const measured = costs.map(c => c.cost).filter((v): v is number => v !== null);
  if (measured.length === 0) fail(`analyzeScene: the trace has no frame with a ${s.metric} cost`);
  const over = costs.filter(c => c.cost !== null && c.cost > s.budget).sort((a, b) => b.cost! - a.cost!);
  const ordinary = costs.filter(c => c.cost !== null && c.cost <= s.budget).map(c => c.f);
  const notes: string[] = [...start.notes ?? [], ...(host.content ? programNotes(host.content) : [])];
  if (gpu === 'unavailable') notes.push('GPU time was not measured, so GPU attribution is unavailable; CPU evidence stands');
  else if (frames.every(f => Object.values(f.first.gpuPassMs).every(v => v === null))) {
    notes.push('GPU time is of whole frames only (as on WebGL 2), so no cost is attributed to a GPU pass');
  }

  let retained: Retained[] | null = null;
  const skipped: { id: string; kind: SwitchKind; reason: string }[] = [];
  const findings: Finding[] = [];
  let noise: Advice['noise'] = null;
  let status: Advice['status'] = over.length === 0 ? 'within-budget' : host.run ? 'analyzed' : 'candidates-only';

  if (status === 'analyzed') {
    const ordered = SWITCH_KINDS.flatMap(kind => {
      const own = switches.filter(sw => sw.kind === kind);
      if (own.length === 0 && kind !== 'other') skipped.push({ id: kind, kind, reason: 'the host offers no switch of this kind' });
      return own;
    });
    const shadows = (start.counters ?? []).some(c => c.shadowViewsUpdated > 0 || c.shadowStaticRenders > 0)
      || frames.some(f => f.first.cpuMs.shadow > 0 || f.first.gpuPassMs.shadow !== null);
    const applicable = ordered.filter(sw => {
      const reason = sw.unavailable?.()
        ?? (sw.kind === 'shadows' && !shadows ? 'the trace shows no shadow work' : null)
        ?? (GPU_KINDS.has(sw.kind) && s.metric === 'work' && gpu === 'unavailable'
          ? 'its saving is GPU time, which is not measured here; use metric \'interval\' on frames the display does not pace' : null);
      if (reason !== null) skipped.push({ id: sw.id, kind: sw.kind, reason });
      return reason === null;
    });

    if (applicable.length > 0) {
      log(`A/A: ${s.pairs} pairs of the original`);
      const aa: Trial = { original: [], variant: [] };
      for (let pair = 0; pair < s.pairs; pair++) {
        const first = runValue(await run(), s, timed), second = runValue(await run(), s, timed);
        if (first !== null && second !== null) {
          aa.original.push(first);
          aa.variant.push(second);
        }
      }
      const found = noiseOf(pairedDeltas(aa.original, aa.variant));
      if (found && found.pairs >= MIN_PAIRS) noise = { ms: rounded(found.delta), ratio: found.ratio, pairs: found.pairs };
      else notes.push('no A/A noise estimate: the runs have too few measured frames, so no trial can confirm anything');

      for (const sw of applicable) {
        findings.push(await trial(sw));
        log(`${sw.id}: ${findings[findings.length - 1].status}`);
      }
      if (host.image) await pictures(applicable);
    }
    if (findings.some(f => f.status === 'confirmed')) {
      notes.push('each saving is of its own trial: they do not add up, and a combination is a new trial');
    }
    notes.push('nothing was applied: every setting is as it was');
  } else if (status === 'candidates-only' && over.length > 0) {
    notes.push('the host has no repeatable run, so no trial ran: compare the candidates by hand');
  }

  /** One round of alternating pairs; A runs are the original, restored before each. */
  async function round(sw: AdvisorSwitch): Promise<Trial> {
    const out: Trial = { original: [], variant: [] };
    for (let pair = 0; pair < s.pairs; pair++) {
      let a: number | null = null, b: number | null = null;
      for (const side of pairOrder(pair, 'original', 'variant')) {
        signal?.throwIfAborted();
        if (side === 'original') a = runValue(await run(), s, timed);
        else b = runValue(await withSwitch(sw, run), s, timed);
      }
      if (a !== null && b !== null) {
        out.original.push(a);
        out.variant.push(b);
      }
    }
    return out;
  }

  async function trial(sw: AdvisorSwitch): Promise<Finding> {
    const pass = sw.target === undefined ? KIND_PASS[sw.kind] : (sw.target as GpuPass);
    const passMs = pass === undefined ? null : medianOf(frames.map(f => f.first.gpuPassMs[pass] ?? null));
    const refreshed = new Set((start.counters ?? []).filter(c => c.shadowViewsUpdated > 0 || c.shadowStaticRenders > 0).map(c => c.frame));
    const about = over.map(c => c.f.first.frame).filter(f => sw.kind !== 'shadows' || refreshed.size === 0 || refreshed.has(f));
    const base = {
      id: sw.id, kind: sw.kind, change: sw.change, target: sw.target ?? null, view: sw.view ?? null, frames: about.slice(0, TOP),
      pass: passMs === null ? null : { name: pass!, originalMs: rounded(passMs) }, lowersQuality: sw.lowersQuality ?? true,
      quality: null,
      reproduce: `apply '${sw.id}' (${sw.change}); run the same track from its reset, alternating with the original for `
        + `${s.pairs} pairs; compare the p${s.percentile} of the ${s.metric} cost per frame`,
    };
    const rounds: Trial[] = [];
    const finish = (status: FindingStatus, detail: string, saving: Saving | null = null): Finding => ({ ...base, status, detail, saving, rounds });
    try {
      const judge = (t: Trial): 'slower' | 'faster' | 'within-noise' | 'incomplete' => {
        const pairs = pairedDeltas(t.original, t.variant);
        if (pairs.length < MIN_PAIRS || !noise) return 'incomplete';
        // The floor keeps a coarse clock, which can give a noise of 0, from confirming a rounding step.
        const typical = median(pairs.map(p => p.a));
        return changeOf(pairs, Math.max(noise.ratio, s.minRatio, typical > 0 ? s.minMs / typical : 0));
      };
      rounds.push(await round(sw));
      let change = judge(rounds[0]);
      // A saving is a recommendation, so it has to repeat on a second set of pairs.
      let repeated = true;
      if (change === 'faster') {
        rounds.push(await round(sw));
        repeated = judge(rounds[1]) === 'faster';
      }
      const pairs = rounds.flatMap(t => pairedDeltas(t.original, t.variant));
      if (change === 'incomplete' || pairs.length < MIN_PAIRS) {
        return finish('incomplete', noise ? `fewer than ${MIN_PAIRS} pairs have enough measured frames` : 'no A/A noise estimate');
      }
      const saved = pairs.map(p => -p.delta), interval = medianInterval(saved);
      const saving: Saving = {
        medianMs: rounded(median(saved)), ratio: rounded(median(pairs.map(p => -p.ratio))), lowMs: rounded(interval.low),
        highMs: rounded(interval.high), coverage: interval.coverage, pairs: pairs.length,
      };
      const floor = Math.max(noise!.ms, s.minMs);
      if (change === 'faster' && repeated) {
        return finish('confirmed', sw.kind === 'resolution'
          ? 'per-pixel GPU work limits these frames; this does not name a shader' : `saves ${saving.medianMs} ms in two rounds`, saving);
      }
      if (change === 'faster') return finish('inconclusive', 'the second round did not repeat the saving', saving);
      if (change === 'slower') return finish('slower', 'the change made frames slower', saving);
      // "Unchanged" says something only when the noise is small beside the frame.
      const quiet = noise!.ms <= Math.max(s.minMs, 0.25 * median(pairs.map(p => p.a)));
      return quiet && Math.abs(saving.medianMs) <= floor ? finish('unchanged', `no move beyond ${floor} ms`, saving)
        : finish('inconclusive', `the noise is ${noise!.ms} ms and the pairs give no clear answer: run again on a quieter machine`, saving);
    } catch (error) {
      if (error instanceof RestoreError) throw error;
      signal?.throwIfAborted();
      return finish('failed', (error as Error).message);
    }
  }

  /** Pictures come from replays of their own, never from a timed run. */
  async function pictures(tried: readonly AdvisorSwitch[]): Promise<void> {
    try {
      let asItIs: ReplayImage | null = null;
      for (const sw of tried) {
        signal?.throwIfAborted();
        const i = findings.findIndex(f => f.id === sw.id);
        if (findings[i].status === 'failed') continue;
        const original: ReplayImage = sw.baseline === undefined ? asItIs ??= await host.image!(signal)
          : await withSwitch(sw, () => host.image!(signal), 'baseline');
        const image = await withSwitch(sw, () => host.image!(signal));
        findings[i] = { ...findings[i], quality: difference(original, image) };
      }
    } catch (error) {
      if (error instanceof RestoreError) throw error;
      signal?.throwIfAborted();
      notes.push(`no quality difference: ${(error as Error).message}`);
    }
  }

  if (host.memory) retained = await retainedAfter(host.memory, s.cycles, signal);
  else notes.push('retained resources were not checked: the host gives no memory inspector');
  signal?.throwIfAborted();

  findings.sort((a, b) => Number(b.status === 'confirmed') - Number(a.status === 'confirmed')
    || (a.status === 'confirmed' ? b.saving!.medianMs - a.saving!.medianMs : 0));
  return {
    format: ADVICE_FORMAT, version: ADVICE_VERSION, status, budgetMs: s.budget, metric: s.metric, percentile: s.percentile,
    pairs: s.pairs, meta: start.meta ?? {}, gpu,
    original: {
      frames: frames.length, p50Ms: rounded(nearestRank(measured, 50)), p95Ms: rounded(nearestRank(measured, 95)),
      missed: over.length,
    },
    noise,
    affected: over.slice(0, TOP).map(c => ({ run: c.f.first.run, frame: c.f.first.frame, view: c.f.view, costMs: rounded(c.cost!) })),
    candidates: candidatesOf(start, over.map(c => c.f), ordinary, s), findings, skipped, retained, notes,
  };
}
