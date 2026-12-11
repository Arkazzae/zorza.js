import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from '../../tools/bench/gate.ts';

export const STOCK_BASELINE_REVISION = 'ec9611e1ec3318190520be7695f78928c723dbff';

export function checkStockRevisions(candidate: string, baseline: string): void {
  if (!/^[0-9a-f]{40}$/.test(candidate) || candidate === baseline || baseline !== STOCK_BASELINE_REVISION) {
    throw new Error('Stock comparison requires a distinct candidate and the pinned v0.6.0 checkout.');
  }
}

export function stockLaunchOrder<T>(modes: readonly T[], group: number): T[] {
  return modes.map((_, slot) => modes[(slot + group) % modes.length]);
}

export interface StockSample {
  cpu: { mean: number };
  pixelHash: string;
  updates: number;
  drawCalls: number | null;
  uploadBytes: number;
  instanceBytes: number | null;
  targetBytes: number | null;
}
type Control = 'zorza-a' | 'zorza-b' | 'zorza-c' | 'zorza-d';
type StockMode = Control | 'tag';

export function compareStock(samples: ReadonlyMap<string, readonly StockSample[]>, groups: number, releaseEligible: boolean) {
  function cpuRatios(reference: StockMode, comparison: StockMode, count = groups): number[] {
    const left = samples.get(reference), right = samples.get(comparison);
    if (!left || !right) return [];
    return left.slice(0, Math.min(count, right.length)).map((sample, i) => pairedRatio(sample.cpu?.mean, right[i].cpu?.mean) ?? NaN);
  }
  const candidate = samples.get('zorza-a') ?? [], tag = samples.get('tag') ?? [];
  const controls: readonly StockMode[] = ['zorza-a', 'zorza-b', 'zorza-c', 'zorza-d', 'tag'];
  const hasGroups = groups > 0 && controls.every(mode => samples.get(mode)?.length === groups);
  const fields = ['pixelHash', 'updates', 'drawCalls', 'uploadBytes', 'instanceBytes', 'targetBytes'] as const;
  const workMatches = hasGroups && candidate.every((sample, i) => /^[0-9a-f]{64}$/.test(sample.pixelHash)
    && fields.every(field => sample[field] !== undefined && sample[field] === tag[i][field]));
  const calibration = noiseMargin(cpuRatios('zorza-a', 'zorza-b', 5));
  const validation = judgePairedRatios(cpuRatios('zorza-c', 'zorza-d', 5), calibration, 5);
  const replay = judgePairedRatios(cpuRatios('zorza-c', 'zorza-d', 9), validatedControlMargin(calibration, validation), 9);
  const margin = releaseEligible && groups === 9 && workMatches ? validatedControlMargin(calibration, replay) : null;
  // A positive regression makes candidate/tag > 1, so a shared-gate 'win' is evidence for a regression here.
  const ratios = cpuRatios('tag', 'zorza-a');
  const judgment = judgePairedRatios(ratios, margin, 9);
  const status = !hasGroups ? 'incomplete' : !workMatches ? 'work-mismatch'
    : !releaseEligible ? 'diagnostic' : judgment.verdict === 'incomplete' ? 'incomplete'
      : judgment.verdict === 'win' ? 'regression' : 'no-confirmed-regression';
  return { status, workMatches, metric: 'cpu.mean', calibration, validation, replay, margin, judgment,
    candidateToTagRatios: ratios.map(value => Number.isFinite(value) ? value : value === Infinity ? 'Infinity' : null) };
}
