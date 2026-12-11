import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from '../../tools/bench/gate.ts';
import { pairedQuality, type GiSample } from './eligibility.ts';

export const metrics = ['activeMs', 'firstFrameMs', 'frameP99Ms'] as const;
export type PairPhase = 'calibrate' | 'validate' | 'compare';
export interface GiPair { phase: PairPhase; samples: readonly [GiSample, GiSample]; }

export function decideGi(pairs: readonly GiPair[]) {
  const gated = pairs.filter(({ samples: [a, b] }) =>
    a.motionOutcomes && b.motionOutcomes && !a.telemetry.length && !b.telemetry.length && !pairedQuality(a, b).quality.length);
  const phasePairs = (phase: PairPhase) => gated.filter(pair => pair.phase === phase);
  const calibrated = phasePairs('calibrate'), validated = phasePairs('validate'), comparisons = phasePairs('compare');
  const decisions = metrics.map(metric => {
    const ratios = (entries: GiPair[]) => entries.map(({ samples: [a, b] }) =>
      pairedRatio(a.motion?.[metric] ?? NaN, b.motion?.[metric] ?? NaN) ?? NaN);
    const noise = calibrated.length === 5 ? noiseMargin(ratios(calibrated)) : null;
    const calibrationReplay = judgePairedRatios(ratios(validated.slice(0, 5)), noise, 5);
    const validatedNoise = validatedControlMargin(noise, calibrationReplay);
    const controlReplay = judgePairedRatios(ratios(validated), validatedNoise, 9);
    const margin = validatedControlMargin(validatedNoise, controlReplay);
    const comparison = judgePairedRatios(ratios(comparisons), margin, 9);
    // Primary work must improve. Guard frame pacing and first response even when their sign test ties.
    const passed = metric === 'activeMs' ? comparison.verdict === 'win' :
      margin !== null && comparison.medianRatio !== null && Number(comparison.medianRatio) >= 1 / (1 + margin);
    return { metric, noise, calibrationReplay, controlReplay, margin, comparison, passed };
  });
  const sufficient = calibrated.length === 5 && validated.length === 9 && comparisons.length === 9;
  return { status: !sufficient ? 'incomplete' : decisions.every(row => row.passed) ? 'pass' : 'hold', decisions };
}
