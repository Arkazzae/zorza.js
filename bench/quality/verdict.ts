// From measured differences to a verdict per model. Two references on purpose:
// where they agree with each other and Zorza is further from them than they are
// from each other, the difference is Zorza's; where they disagree with each
// other, the model cannot judge. Pure and tested (test/bench/quality-verdict.test.ts).

import type { Difference } from './metrics.ts';

export type Verdict =
  | 'agrees'
  | 'differs'
  /** tools/pack.ts refused the file: there is no pack to draw. */
  | 'not packed'
  /** The two references differ from each other by more than the tolerance. */
  | 'reference disagreement'
  /** One of the three launches gave no valid picture (page error, lost device, blank or unstable frame). */
  | 'no picture'
  /** No tolerance to judge by: too few calibration models in the run and none taken from an earlier one. */
  | 'not judged';

/** The two measures a verdict is read from: the mean over covered pixels and the worst tile (metrics.ts). */
export interface Distance {
  mean: number;
  local: number;
}

export const distanceOf = (d: Difference): Distance => ({ mean: d.coveredMad, local: d.worstTile });

export interface Tolerance {
  mean: number;
  local: number;
  /** The reference-against-reference distances the limits were read from. */
  sample: { model: string; mean: number; local: number }[];
  /** 'this run', or the name of the run whose tolerance was reused. */
  source: string;
}

/** Fewer calibration models than this is no floor: one easy model would set a limit nothing else meets. */
export const MIN_SAMPLE = 5;

/**
 * The noise floor is what the two references show between themselves on the calibration models:
 * both draw those correctly, so that much difference is what two correct renderers have (different
 * BRDF terms, mip generation, MSAA resolve). The limit of each measure is the largest value in that
 * sample, with nothing added: a difference up to there cannot be told from the references' own, and
 * one above it is larger than any the two showed on a model both got right.
 */
export function deriveTolerance(sample: readonly { model: string; mean: number; local: number }[], source = 'this run'): Tolerance | null {
  if (sample.length < MIN_SAMPLE) return null;
  return {
    mean: Math.max(...sample.map((s) => s.mean)),
    local: Math.max(...sample.map((s) => s.local)),
    sample: sample.map((s) => ({ ...s })),
    source,
  };
}

export const within = (d: Distance, t: Tolerance): boolean => d.mean <= t.mean && d.local <= t.local;

export interface JudgeInput {
  /** tools/pack.ts wrote a pack. */
  packed: boolean;
  /** Zorza's launch gave a valid picture. */
  zorza: boolean;
  /** Zorza against each reference; null where that reference (or Zorza) has no picture. */
  against: Record<string, Distance | null>;
  /** The references against each other; null unless every reference has a picture. */
  references: Distance | null;
  /** How many warnings the packer and the pack reader gave about the file: things they changed or left out. */
  leftOut?: number;
}

export interface Judgement {
  overall: Verdict;
  perReference: Record<string, Verdict>;
  /** What stands behind a verdict that is not a measurement, or what a reader must know to take it rightly. */
  note: string;
  /**
   * An `agrees` on a file the packer or the reader warned about. Where a warning says a feature was
   * ignored, the picture did not show the omission beyond the tolerance, which is not the same as
   * the feature working: a wheel that should have turned looks much like one that did not.
   */
  qualified?: boolean;
}

const d2 = (v: number): string => v.toFixed(2);

export function judge(input: JudgeInput, tolerance: Tolerance | null): Judgement {
  const ids = Object.keys(input.against);
  const all = (v: Verdict, note: string): Judgement => ({ overall: v, perReference: Object.fromEntries(ids.map((id) => [id, v])), note });
  if (!input.packed) return all('not packed', 'the packer rejected the file');
  if (!input.zorza) return all('no picture', 'Zorza gave no picture');
  if (!tolerance) return all('not judged', `fewer than ${MIN_SAMPLE} calibration models in this run and no tolerance from an earlier one`);
  const pair = (id: string): Verdict => {
    const d = input.against[id];
    return d === null ? 'no picture' : within(d, tolerance) ? 'agrees' : 'differs';
  };
  if (input.references === null) {
    // One reference alone cannot say whose a difference is, so the model is not judged as a whole;
    // the pair that does exist is still reported for what it is.
    const missing = ids.filter((id) => input.against[id] === null);
    return { overall: 'no picture', perReference: Object.fromEntries(ids.map((id) => [id, pair(id)])), note: `${missing.join(' and ')} gave no picture` };
  }
  if (!within(input.references, tolerance)) {
    // The verdict stays with the rule; the numbers say how far Zorza is from references that are this far apart.
    const zorza = ids.map((id) => input.against[id]).filter((d): d is Distance => d !== null);
    return all('reference disagreement',
      `the references differ from each other by mean ${d2(input.references.mean)}, local ${d2(input.references.local)}, more than the tolerance; ` +
      `Zorza differs from them by mean ${zorza.map((d) => d2(d.mean)).join(' and ')}, local ${zorza.map((d) => d2(d.local)).join(' and ')}`);
  }
  const perReference = Object.fromEntries(ids.map((id) => [id, pair(id)]));
  if (!ids.every((id) => perReference[id] === 'agrees')) return { overall: 'differs', perReference, note: '' };
  const leftOut = input.leftOut ?? 0;
  if (leftOut === 0) return { overall: 'agrees', perReference, note: '' };
  return {
    overall: 'agrees', perReference, qualified: true,
    note: `within the tolerance; the packer or the reader gave ${leftOut} warning(s) about this file, and whatever they changed or left out does not show in this picture beyond the tolerance`,
  };
}

export const VERDICTS: readonly Verdict[] = ['agrees', 'differs', 'not packed', 'reference disagreement', 'no picture', 'not judged'];

export interface FeatureSummary {
  feature: string;
  models: number;
  counts: Record<Verdict, number>;
  /** Models by verdict, in list order. */
  names: Record<Verdict, string[]>;
}

/** Appended to the name of a model whose `agrees` is qualified (Judgement.qualified). */
export const QUALIFIED_MARK = '*';

/** One row per feature, in the order features first appear. */
export function summarise(models: readonly { name: string; feature: string; overall: Verdict; qualified?: boolean }[]): FeatureSummary[] {
  const rows = new Map<string, FeatureSummary>();
  for (const m of models) {
    let row = rows.get(m.feature);
    if (!row) {
      row = {
        feature: m.feature, models: 0,
        counts: Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<Verdict, number>,
        names: Object.fromEntries(VERDICTS.map((v) => [v, [] as string[]])) as Record<Verdict, string[]>,
      };
      rows.set(m.feature, row);
    }
    row.models++;
    row.counts[m.overall]++;
    row.names[m.overall].push(m.qualified ? m.name + QUALIFIED_MARK : m.name);
  }
  return [...rows.values()];
}
