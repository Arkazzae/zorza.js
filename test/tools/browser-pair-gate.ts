import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from '../../tools/bench/gate.ts';

export const controls = ['a', 'b', 'c', 'd'] as const;

export interface FrameTimings {
  meanCpuMs: number;
  firstFrameMs: number;
  warmedCpuP99Ms: number;
  cappedP99FrameIntervalMs: number;
}

export function pairedBrowserGate(rows: Record<string, FrameTimings[]>, mode: string) {
  function ratios(base: string, candidate: string): number[] {
    return rows[candidate].map((r, i) => pairedRatio(r.meanCpuMs, rows[base][i].meanCpuMs) ?? NaN);
  }
  const calibrated = noiseMargin(ratios('a', 'b').slice(0, 5));
  const validation = judgePairedRatios(ratios('c', 'd').slice(0, 5), calibrated, 5);
  const replay = judgePairedRatios(ratios('c', 'd'), validation.verdict === 'tie' ? calibrated : null, 9);
  const margin = validatedControlMargin(calibrated, replay);
  const gate = judgePairedRatios(ratios('a', mode), margin, 9);
  const passed = margin !== null && gate.pairs === 9 && gate.medianRatio !== null
    && Number(gate.medianRatio) >= 1 / (1 + margin);
  return { calibrated, validation, replay, margin, gate, passed };
}
