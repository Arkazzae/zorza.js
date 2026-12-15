// The rule compare.ts applies per cell: one simplifier's output against the baseline's at the same fixture and
// triangle count, both measured against the source by measure.ts.
import type { SurfaceQuality } from './measure.ts';
import type { SimplifierEntry } from './registry.ts';

export type ClauseName = 'rms' | 'normal' | 'uv' | 'max';

export interface ClauseRule {
  readonly name: ClauseName;
  /** A figure passes at most this many times the baseline's, */
  readonly factor: number;
  /** or at most this much above it, in the figure's own unit. */
  readonly allowance: number;
}

/**
 * The four clauses, each against the baseline (attribute-aware meshoptimizer) at the same triangle count:
 * - RMS two-sided distance at most 1.15 times the baseline's.
 * - Mean normal deviation at most 1.15 times the baseline's, or within 0.05 degrees of it.
 * - Mean UV deviation at most 1.15 times the baseline's, or within 1e-5 of it.
 * - Maximum two-sided distance at most 1.5 times the baseline's. It is looser because the baseline's own
 *   maximum moves by a factor of 0.75 to 1.04 when its input is only rescaled, its RMS by 0.95 to 1.01;
 *   compare.ts prints that spread beside the gate.
 */
export const GATE_CLAUSES: readonly ClauseRule[] = [
  { name: 'rms', factor: 1.15, allowance: 0 },
  { name: 'normal', factor: 1.15, allowance: 0.05 },
  { name: 'uv', factor: 1.15, allowance: 1e-5 },
  { name: 'max', factor: 1.5, allowance: 0 },
];

export interface ClauseVerdict extends ClauseRule {
  readonly value: number | null;
  readonly baseline: number | null;
  /** 'allowance' passes by the absolute allowance alone; 'n/a' when neither side has the figure (UVs on a fixture without them). */
  readonly result: 'pass' | 'allowance' | 'fail' | 'n/a';
}

export interface CellVerdict {
  readonly pass: boolean;
  readonly clauses: readonly ClauseVerdict[];
}

/** The figures the gate reads from a measurement. */
export type GateFigures = Pick<SurfaceQuality, 'max' | 'rms' | 'normal' | 'uv'>;

function figure(q: GateFigures, name: ClauseName): number | null {
  switch (name) {
    case 'rms': return q.rms;
    case 'max': return q.max;
    case 'normal': return q.normal === null ? null : q.normal.mean;
    case 'uv': return q.uv === null ? null : q.uv.mean;
  }
}

/** Applies every clause of the gate to one cell. A NaN figure fails its clause. */
export function judgeCell(candidate: GateFigures, baseline: GateFigures): CellVerdict {
  const clauses = GATE_CLAUSES.map((rule): ClauseVerdict => {
    const value = figure(candidate, rule.name), base = figure(baseline, rule.name);
    if ((value === null) !== (base === null)) throw new Error(`Only one side of the ${rule.name} clause has a figure`);
    const result = value === null || base === null ? 'n/a'
      : value <= rule.factor * base ? 'pass'
        : value - base <= rule.allowance ? 'allowance' : 'fail';
    return { ...rule, value, baseline: base, result };
  });
  return { pass: clauses.every(c => c.result !== 'fail'), clauses };
}

/**
 * The cells that fail the run: failing cells of the entries marked 'tested'. Every other entry is judged and
 * printed, but gates nothing: the baseline itself, the 'reference' entries and the unmarked ones.
 */
export function gateFailures<T extends { readonly role?: SimplifierEntry['role']; readonly verdict: CellVerdict }>(cells: readonly T[]): T[] {
  return cells.filter(c => c.role === 'tested' && !c.verdict.pass);
}
