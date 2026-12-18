// In CPU tests one browser invocation times both libraries. Use the same workload and within-page
// order for A, B, C and D, in four separate browsers per group and backend.
import assert from 'node:assert/strict';
import { judgePairedRatios, noiseMargin, validatedControlMargin } from './gate.ts';

export interface ControlSample {
  group: number;
  role: string;
  receipt: string;
  zorza: number;
  pixi: number;
}

// Each role occupies every position once per four groups. Reverse each sequence
// on its next appearance with the same starting engine.
export function controlOrder(group: number): string[] {
  assert(Number.isInteger(group) && group >= 1 && group <= 9, 'expected groups 1 through 9');
  return ['ABDC', 'BCAD', 'CDBA', 'DACB'][(group - 1) % 4].split('');
}

/** Evaluate one workload, metric and backend. Keep the deciding pair in A regardless of its rank. */
export function controlVerdict(samples: ControlSample[]) {
  const receipts = new Set<string>();
  const calibration: number[] = [], replay: number[] = [], comparison: number[] = [];
  assert.equal(samples.length, 36, 'expected nine complete groups');
  for (let group = 1; group <= 9; group++) {
    const rows = samples.slice(4 * (group - 1), 4 * group);
    assert.deepEqual(rows.map(row => row.role), controlOrder(group), 'wrong control order');
    for (const row of rows) {
      assert.equal(row.group, group, 'wrong launch group');
      assert(/^[a-f0-9]{64}$/.test(row.receipt) && !receipts.has(row.receipt), 'invalid or repeated shot');
      receipts.add(row.receipt);
      assert([row.zorza, row.pixi].every(t => Number.isFinite(t) && t > 0), 'invalid measurement');
    }
    const { A, B, C, D } = Object.fromEntries(rows.map(row => [row.role, row]));
    if (group <= 5) calibration.push(B.zorza / A.zorza);
    replay.push(D.zorza / C.zorza);
    comparison.push(A.pixi / A.zorza);
  }
  assert([...calibration, ...replay, ...comparison].every(r => Number.isFinite(r) && r > 0), 'invalid ratio');
  const calibrated = noiseMargin(calibration);
  const five = judgePairedRatios(replay.slice(0, 5), calibrated, 5);
  const nine = judgePairedRatios(replay, validatedControlMargin(calibrated, five), 9);
  const margin = validatedControlMargin(calibrated, nine);
  return { calibration, calibrated, replay, five, nine, margin, comparison, decision: judgePairedRatios(comparison, margin, 9) };
}

/** One GPU timing per browser. Keep the PixiJS launch next to A and alternate their order. */
export function gpuControlOrder(group: number) {
  const roles = controlOrder(group);
  roles.splice(roles.indexOf('A') + group % 2, 0, 'P');
  return roles;
}

interface GpuRow { launch: number; role?: string; sha256: string }

/** The caller checks renderer identity, work and order before combining the five readings. */
export function gpuComparison<T extends GpuRow>(series: T[], ms: (row: T) => number, local: string, reference: string) {
  const pixi = series.filter(r => r.role === 'P').map(ms);
  const samples = series.filter(r => r.role !== 'P').map(r => ({
    group: r.launch, role: r.role!, receipt: r.sha256, zorza: ms(r), pixi: pixi[r.launch - 1],
  }));
  const verdict = controlVerdict(samples);
  const zorza = samples.filter(r => r.role === 'A').map(r => r.zorza);
  const median = (series: number[]) => series.sort((a, b) => a - b)[4];
  return { medianMs: { [local]: median(zorza), [reference]: median(pixi) }, verdict };
}
