// The rule that decides whether a paired experiment moved a timing, shared by `zorzajs bench` and `perf`
// (tools/bench/ab-verdict.ts) and the runtime advisor. Pure.
import { median, type PairedDelta } from './paired-stats.ts';

/** Fewer valid runs of a side than this give no verdict. */
export const MIN_PAIRS = 5;
/** A run's percentile needs this many frames behind it. */
export const MIN_FRAMES = 30;

/** Runs allowed on the other side of a threshold before a verdict is withheld: 1 of 5 to 9 pairs, 2 of 10 to 14. */
export const outliers = (n: number): number => Math.floor(n / 5);

/** What the second side of a pair did against the first. */
export type Change = 'slower' | 'faster' | 'within-noise';

/**
 * A move counts when the median paired ratio is beyond what identical runs differed by and all but `outliers` pairs
 * agree on its direction.
 */
export function changeOf(pairs: readonly PairedDelta[], noiseRatio: number): Change {
  const typical = median(pairs.map(p => p.ratio)), allowed = outliers(pairs.length);
  const rose = pairs.filter(p => p.ratio > 0).length, fell = pairs.filter(p => p.ratio < 0).length;
  return typical > noiseRatio && pairs.length - rose <= allowed ? 'slower'
    : typical < -noiseRatio && pairs.length - fell <= allowed ? 'faster' : 'within-noise';
}

/** A before B on even pairs, B before A on odd ones, so that drift does not favour a side. */
export function pairOrder<A, B>(pair: number, a: A, b: B): readonly [A | B, A | B] {
  return pair % 2 === 0 ? [a, b] : [b, a];
}
