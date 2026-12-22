// Statistics of paired A/B runs, shared by `zorzajs bench` and `perf` (tools/bench) and the runtime advisor:
// nearest-rank percentiles, paired deltas, their dispersion and the noise an identical (A/A) pair shows. Pure: no
// files, no browser, no clocks.

/** Nearest-rank percentile: the smallest sample with at least `p` percent of the samples at or below it. */
export function nearestRank(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  // p * n is formed before the division, so that 95 % of 20 samples is rank 19 and not 19.000000000000004.
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p * sorted.length) / 100))) - 1];
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Spread of a set of paired deltas. `stdev` is the sample standard deviation, `mad` the median absolute deviation. */
export interface Spread { median: number; mean: number; min: number; max: number; stdev: number; mad: number }

export function spread(values: readonly number[]): Spread {
  const n = values.length;
  const mean = values.reduce((sum, v) => sum + v, 0) / n;
  const middle = median(values);
  return {
    median: middle, mean, min: Math.min(...values), max: Math.max(...values),
    stdev: n > 1 ? Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1)) : 0,
    mad: median(values.map(v => Math.abs(v - middle))),
  };
}

/** One A run and the B run made beside it. `ratio` is (b − a) / a, so 0.03 is 3 % more. */
export interface PairedDelta { a: number; b: number; delta: number; ratio: number }

/**
 * The pairs where both runs gave a value. A pair with a zero A value has a ratio only when B is zero too; otherwise
 * no percentage exists and the pair is left out.
 */
export function pairedDeltas(a: readonly (number | null)[], b: readonly (number | null)[]): PairedDelta[] {
  const out: PairedDelta[] = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y !== 0)) continue;
    out.push({ a: x, b: y, delta: y - x, ratio: x === 0 ? 0 : (y - x) / x });
  }
  return out;
}

/** What identical builds differed by: the largest paired difference of the A/A runs, as a ratio and in the unit. */
export interface Noise { ratio: number; delta: number; pairs: number }

export function noiseOf(pairs: readonly PairedDelta[]): Noise | null {
  if (pairs.length === 0) return null;
  return {
    ratio: Math.max(...pairs.map(p => Math.abs(p.ratio))), delta: Math.max(...pairs.map(p => Math.abs(p.delta))),
    pairs: pairs.length,
  };
}
