// Percentiles and budgets over trace rows. Missing values are left out, never counted as zero, and no two series
// are added together: CPU phases nest and GPU passes overlap.
import { CPU_PHASES, GPU_PASSES, type CpuPhase, type GpuPass, type TraceFrame } from './trace.ts';

/** One series. Every value but `count` is `null` when nothing was measured. */
export interface Summary {
  /** Measured samples. */
  count: number;
  /** Nearest-rank percentiles: the value at rank `ceil(p/100 × count)`. */
  p50: number | null;
  p95: number | null;
  p99: number | null;
  worst: number | null;
  /** Samples above the budget; `null` without a budget or samples. */
  missed: number | null;
}

/** Statistics of a trace's rows, warm-up left out. */
export interface TraceStatistics {
  /** Submitted frames; the views of one frame count once. */
  frames: number;
  interval: Summary;
  caller: Summary;
  cpu: Record<CpuPhase, Summary>;
  /** One sample per frame and view. */
  gpu: Summary;
  gpuPasses: Record<GpuPass, Summary>;
  spans: Record<string, Summary>;
}

/** Summarizes one series. `null`, `undefined` and non-finite values are missing. */
export function summarize(values: readonly (number | null | undefined)[], budgetMs?: number): Summary {
  const sorted = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  const n = sorted.length;
  const rank = (percent: number): number | null => (n ? sorted[Math.ceil(percent * n / 100) - 1] : null);
  return {
    count: n, p50: rank(50), p95: rank(95), p99: rank(99), worst: rank(100),
    missed: n && budgetMs !== undefined ? sorted.filter(v => v > budgetMs).length : null,
  };
}

/** Statistics over `rows`, without those of the warm-up. `budgetMs` counts the samples above it in every series. */
export function statistics(rows: readonly TraceFrame[], budgetMs?: number): TraceStatistics {
  const kept = rows.filter(f => !f.warmup);
  // The first row of each frame: CPU time belongs to the frame, not to each of its views.
  const seen = new Set<string>();
  const frames = kept.filter(f => {
    const key = `${f.run}/${f.frame}`;
    return !seen.has(key) && !!seen.add(key);
  });
  const series = (from: readonly TraceFrame[], read: (f: TraceFrame) => number | null | undefined): Summary => summarize(from.map(read), budgetMs);
  const names = new Set(frames.flatMap(f => Object.keys(f.spans)));
  return {
    frames: frames.length,
    interval: series(frames, f => f.intervalMs),
    caller: series(frames, f => f.callerMs),
    cpu: Object.fromEntries(CPU_PHASES.map(p => [p, series(frames, f => f.cpuMs[p])])) as Record<CpuPhase, Summary>,
    gpu: series(kept, f => f.gpuMs),
    gpuPasses: Object.fromEntries(GPU_PASSES.map(p => [p, series(kept, f => f.gpuPassMs[p])])) as Record<GpuPass, Summary>,
    spans: Object.fromEntries([...names].map(n => [n, series(frames, f => f.spans[n])])),
  };
}

/** The longest of a row's interval, caller time, CPU total and GPU span, among the measured ones. */
export function frameCost(frame: TraceFrame): number {
  return Math.max(frame.intervalMs ?? 0, frame.callerMs ?? 0, frame.cpuMs.total, frame.gpuMs ?? 0);
}

/** Index of the first row from `from` that costs more than `limitMs`, warm-up left out, or -1. */
export function findSpike(rows: readonly TraceFrame[], limitMs: number, from = 0): number {
  for (let i = from; i < rows.length; i++) if (!rows[i].warmup && frameCost(rows[i]) > limitMs) return i;
  return -1;
}

/**
 * Index of the row nearest to `index`, of the same run and view, that is within `budgetMs` and has no mark, to
 * compare with a spike; -1 when there is none.
 */
export function nearbyOrdinary(rows: readonly TraceFrame[], index: number, budgetMs: number): number {
  const spike = rows[index];
  if (!spike) return -1;
  for (let d = 1; d < rows.length; d++) {
    for (const i of [index - d, index + d]) {
      const f = rows[i];
      if (f && !f.warmup && f.run === spike.run && f.view === spike.view && f.marks.length === 0 && frameCost(f) <= budgetMs) return i;
    }
  }
  return -1;
}
