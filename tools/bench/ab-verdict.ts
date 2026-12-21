// The verdict of a paired benchmark experiment (docs/reference/tools.md, "Verdicts"). Pure: it reads run samples and
// thresholds and returns, per metric and overall, pass, fail, inconclusive or incomplete. A missing measurement is
// never a zero: it makes the metric incomplete.
import { median, nearestRank, noiseOf, pairedDeltas, spread, type Noise, type PairedDelta, type Spread } from './ab-stats.ts';

export type Verdict = 'pass' | 'fail' | 'inconclusive' | 'incomplete';

/** Fewer valid runs of a side than this give no verdict. */
export const MIN_PAIRS = 5;
/** A run's percentile needs this many frames behind it. */
export const MIN_FRAMES = 30;

export interface RunInputs {
  browser: string;
  adapter: string;
  software: boolean;
  backend: string;
  width: number;
  height: number;
  quality: string;
  renderScale: number;
  dynamicResolution: boolean;
}

/** One browser launch: raw per-frame samples of its steady window, startup times and counters. */
export interface RunSample {
  side: 'base' | 'candidate';
  pair: number;
  phase: 'aa' | 'ab';
  ok: boolean;
  error?: string;
  /** One-minute load average of the machine after the run: a busy machine widens the noise. */
  load?: number;
  inputs?: RunInputs;
  startup?: { initMs: number; buildMs: number; firstFrameMs: number };
  /** Frames asked of each window. */
  requested?: { cpu: number; gpu: number };
  /** ms per frame; `gpu` is null where the backend or device has no timer. */
  frames?: { cpu: number[]; interval: number[]; gpu: number[] | null };
  counts?: { drawCalls: number; trackedGpuMiB: number; lateCompiles: number; gpuErrors: number };
}

export type LimitName = 'frameIntervalP95Ms' | 'cpuP95Ms' | 'gpuSpanP95Ms' | 'peakTrackedGpuMiB' | 'drawCallsMax' | 'lateCompiles' | 'gpuErrors';
export type MetricName = LimitName
  | 'frameIntervalP50Ms' | 'frameIntervalP99Ms' | 'cpuP50Ms' | 'cpuP99Ms' | 'gpuSpanP50Ms' | 'gpuSpanP99Ms'
  | 'startupInitMs' | 'startupBuildMs' | 'startupFirstFrameMs';

const PERCENTILE = /^(frameInterval|cpu|gpuSpan)P(50|95|99)Ms$/;
const WINDOW = { frameInterval: 'interval', cpu: 'cpu', gpuSpan: 'gpu' } as const;

/** The value one run has for a metric, or null when it did not measure it. */
export function runMetric(run: RunSample, metric: MetricName): number | null {
  if (!run.ok) return null;
  const timed = PERCENTILE.exec(metric);
  if (timed) {
    const window = WINDOW[timed[1] as keyof typeof WINDOW];
    const samples = run.frames?.[window];
    if (!samples) return null;
    const asked = window === 'gpu' ? run.requested?.gpu : run.requested?.cpu;
    // Half of the window lost means the rest is no picture of it.
    if (samples.length < Math.max(MIN_FRAMES, (asked ?? 0) / 2) || !samples.every(Number.isFinite)) return null;
    return nearestRank(samples, Number(timed[2]));
  }
  if (metric === 'startupInitMs') return run.startup?.initMs ?? null;
  if (metric === 'startupBuildMs') return run.startup?.buildMs ?? null;
  if (metric === 'startupFirstFrameMs') return run.startup?.firstFrameMs ?? null;
  const key = metric === 'peakTrackedGpuMiB' ? 'trackedGpuMiB' : metric === 'drawCallsMax' ? 'drawCalls' : metric as 'lateCompiles' | 'gpuErrors';
  return run.counts?.[key] ?? null;
}

/** Counters are exact: one run over a limit is a breach. Timings need the whole set. */
const EXACT: ReadonlySet<MetricName> = new Set(['peakTrackedGpuMiB', 'drawCallsMax', 'lateCompiles', 'gpuErrors']);

/** Runs allowed on the other side of a threshold before a verdict is withheld: 1 of 5 to 9 pairs, 2 of 10 to 14. */
const outliers = (n: number): number => Math.floor(n / 5);

export type Change = 'slower' | 'faster' | 'within-noise';

export interface MetricResult {
  metric: MetricName;
  /** `limit`: an absolute budget; `relative`: an allowed increase; `change`: did the experiment move it. */
  rule: 'limit' | 'relative' | 'change';
  required: boolean;
  verdict: Verdict;
  threshold: number | null;
  /** Median over the runs of each side. */
  baseline: number | null;
  candidate: number | null;
  change?: Change;
  deltas?: PairedDelta[];
  delta?: Spread;
  ratio?: Spread;
  noise?: Noise | null;
  detail: string;
}

/** The values of one metric, pair by pair. */
export function sideValues(runs: readonly RunSample[], side: RunSample['side'], metric: MetricName): (number | null)[] {
  const out: (number | null)[] = [];
  for (const run of runs) if (run.side === side) out[run.pair] = runMetric(run, metric);
  return Array.from(out, v => v ?? null);
}

const present = (values: readonly (number | null)[]): number[] => values.filter((v): v is number => v !== null);
const middle = (values: readonly (number | null)[]): number | null => (present(values).length ? median(present(values)) : null);
const percent = (ratio: number): string => `${ratio >= 0 ? '+' : ''}${(ratio * 100).toFixed(1)} %`;

function result(metric: MetricName, rule: MetricResult['rule'], required: boolean, threshold: number | null,
  base: readonly (number | null)[], candidate: readonly (number | null)[]): MetricResult {
  return { metric, rule, required, verdict: 'incomplete', threshold, baseline: middle(base), candidate: middle(candidate), detail: '' };
}

/** A timing with no value in any run has no timer; fewer than MIN_PAIRS values are too few samples. */
function missing(values: readonly number[], metric: MetricName, side: string): string | null {
  if (values.length >= MIN_PAIRS) return null;
  return values.length === 0 ? `missing ${metric} in every ${side} run (no timer or no valid run)`
    : `${values.length} valid ${side} runs of ${metric}, ${MIN_PAIRS} needed`;
}

/** An absolute budget, checked on the candidate alone. */
export function judgeLimit(metric: MetricName, limit: number, runs: readonly RunSample[], required = true): MetricResult {
  const values = present(sideValues(runs, 'candidate', metric));
  const out = result(metric, 'limit', required, limit, sideValues(runs, 'base', metric), sideValues(runs, 'candidate', metric));
  const over = values.filter(v => v > limit).length;
  // A counter over its limit is a breach however few runs were made.
  if (EXACT.has(metric) && over > 0) {
    out.verdict = 'fail';
    out.detail = `${over} of ${values.length} runs over ${limit} (highest ${Math.max(...values)})`;
    return out;
  }
  const problem = missing(values, metric, 'candidate');
  if (problem) { out.detail = problem; return out; }
  if (EXACT.has(metric)) {
    out.verdict = 'pass';
    out.detail = `highest ${Math.max(...values)} within ${limit}`;
    return out;
  }
  const typical = median(values), allowed = outliers(values.length);
  out.verdict = typical > limit && values.length - over <= allowed ? 'fail' : typical <= limit && over <= allowed ? 'pass' : 'inconclusive';
  out.detail = `median ${typical.toFixed(3)} against ${limit}, ${over} of ${values.length} runs over`
    + (out.verdict === 'inconclusive' ? ': run again' : '');
  return out;
}

/**
 * A change of the candidate against the baseline, pair by pair. With `maxIncrease` the question is whether the
 * increase stays within it; without, whether the metric moved by more than identical builds do.
 */
export function judgeChange(metric: MetricName, runs: readonly RunSample[], noise: Noise | null,
  maxIncrease: number | null, required = true): MetricResult {
  const base = sideValues(runs, 'base', metric), candidate = sideValues(runs, 'candidate', metric);
  const out = result(metric, maxIncrease === null ? 'change' : 'relative', required, maxIncrease, base, candidate);
  const pairs = pairedDeltas(base, candidate);
  out.noise = noise;
  if (pairs.length < MIN_PAIRS) {
    out.detail = missing(present(base), metric, 'baseline') ?? missing(present(candidate), metric, 'candidate')
      ?? `${pairs.length} valid pairs of ${metric}, ${MIN_PAIRS} needed`;
    return out;
  }
  out.deltas = pairs;
  out.delta = spread(pairs.map(p => p.delta));
  out.ratio = spread(pairs.map(p => p.ratio));
  if (!noise || noise.pairs < MIN_PAIRS) {
    out.detail = `no A/A noise estimate of ${MIN_PAIRS} pairs for ${metric}`;
    return out;
  }
  const typical = out.ratio.median, allowed = outliers(pairs.length);
  const rose = pairs.filter(p => p.ratio > 0).length, fell = pairs.filter(p => p.ratio < 0).length;
  out.change = typical > noise.ratio && pairs.length - rose <= allowed ? 'slower'
    : typical < -noise.ratio && pairs.length - fell <= allowed ? 'faster' : 'within-noise';
  const measured = `median paired change ${percent(typical)}, A/A noise ${(noise.ratio * 100).toFixed(1)} %`;
  if (maxIncrease === null) {
    out.verdict = out.change === 'slower' ? 'fail' : out.change === 'faster' ? 'pass' : 'inconclusive';
    out.detail = `${measured}: ${out.change === 'within-noise' ? 'change within noise' : out.change}`;
    return out;
  }
  const above = pairs.filter(p => p.ratio > maxIncrease).length;
  if (typical > maxIncrease && typical > noise.ratio && pairs.length - above <= allowed) out.verdict = 'fail';
  // A pass needs the noise to be able to show a breach, unless the candidate is better by more than the noise.
  else if (typical <= maxIncrease && above <= allowed && (noise.ratio <= maxIncrease || typical + noise.ratio <= maxIncrease)) out.verdict = 'pass';
  else out.verdict = 'inconclusive';
  out.detail = `${measured}, allowed ${percent(maxIncrease)}, ${above} of ${pairs.length} pairs above it`
    + (out.verdict === 'inconclusive' ? ': change within noise, run again' : '');
  return out;
}

/** The A/A estimate of each metric: its two sides are one build. */
export function noiseByMetric(runs: readonly RunSample[], metrics: readonly MetricName[]): Partial<Record<MetricName, Noise>> {
  const out: Partial<Record<MetricName, Noise>> = {};
  for (const metric of metrics) {
    const noise = noiseOf(pairedDeltas(sideValues(runs, 'base', metric), sideValues(runs, 'candidate', metric)));
    if (noise) out[metric] = noise;
  }
  return out;
}

/** What makes runs unfit to compare, whatever their numbers: each entry is one reason for an incomplete verdict. */
export function inputProblems(runs: readonly RunSample[], options: { hardware: boolean; variable?: 'quality' | 'backend' }): string[] {
  const problems = new Set<string>();
  for (const run of runs) if (!run.ok) problems.add(`a ${run.side} run failed: ${run.error ?? 'no reason'}`);
  const valid = runs.filter(run => run.ok && run.inputs);
  if (options.hardware && valid.some(run => run.inputs!.software)) problems.add('software adapter in a hardware run');
  if (valid.some(run => run.inputs!.dynamicResolution)) problems.add('dynamic resolution was on');
  const first = valid[0]?.inputs;
  if (!first) return [...problems, 'no valid run'];
  for (const run of valid) {
    for (const key of Object.keys(first) as (keyof RunInputs)[]) {
      if (run.inputs![key] === first[key]) continue;
      // The experiment's own variable may differ between the sides, never within one.
      if (key === options.variable) continue;
      problems.add(`unmatched input '${key}': ${first[key]} and ${run.inputs![key]}`);
    }
  }
  if (options.variable) {
    for (const side of ['base', 'candidate'] as const) {
      if (new Set(valid.filter(r => r.side === side).map(r => r.inputs![options.variable!])).size > 1) {
        problems.add(`unmatched input '${options.variable}' within the ${side} runs`);
      }
    }
  }
  return [...problems];
}

/**
 * The verdict of an experiment. Blocking problems make it incomplete whatever the metrics say. A confirmed breach
 * fails it. Without a budget (`change` rules only) one confirmed improvement passes it and anything else within
 * noise is inconclusive; with a budget every required check has to pass.
 */
export function overallVerdict(metrics: readonly MetricResult[], problems: readonly string[]): Verdict {
  if (problems.length > 0) return 'incomplete';
  const required = metrics.filter(m => m.required);
  if (required.some(m => m.verdict === 'fail')) return 'fail';
  if (required.length === 0 || required.some(m => m.verdict === 'incomplete')) return 'incomplete';
  const budget = required.some(m => m.rule === 'relative' || (m.rule === 'limit' && m.metric !== 'gpuErrors'));
  if (budget) return required.every(m => m.verdict === 'pass') ? 'pass' : 'inconclusive';
  return required.some(m => m.rule === 'change' && m.verdict === 'pass') ? 'pass' : 'inconclusive';
}

/** The verdict of several experiments of one budget file: the worst of them. */
export function worstVerdict(verdicts: readonly Verdict[]): Verdict {
  for (const verdict of ['fail', 'incomplete', 'inconclusive'] as const) if (verdicts.includes(verdict)) return verdict;
  return verdicts.length ? 'pass' : 'incomplete';
}

/** Process exit status: only a complete pass is 0. 2 is a usage error. */
export const EXIT_CODE: Record<Verdict, number> = { pass: 0, fail: 1, inconclusive: 3, incomplete: 4 };
