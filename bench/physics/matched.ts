import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { qualifyConfiguration } from './qualification.ts';
import { lateralLoss } from './retention.ts';
import type { RunResult, SettleResult, Settings, StepDiagnostics } from './runner.ts';

export const MATCH_SCENES = ['pile1000', 'rest2000', 'cylinders200', 'rays1000', 'chain20', 'pour', 'bin'];
export const JOLT_MATCH: Settings = { collision: 4, velocity: 20, slop: 0.001 };
export const MATCH_SCAN_VERSION = 3;
const ENGINE_SWEEP: readonly Settings[] = [
  {},
  { substeps: 1 }, { substeps: 2 }, { substeps: 3 }, { substeps: 8 },
  { substeps: 2, collisionSubsteps: 1 }, { substeps: 3, collisionSubsteps: 1 }, { substeps: 4, collisionSubsteps: 1 },
  { contactSlop: 0.0001 }, { contactSlop: 0.0005 }, { contactSlop: 0.001 }, { contactSlop: 0.003 }, { contactSlop: 0.005 },
  { blockSweeps: 1 }, { blockSweeps: 2 }, { maxRelaxIterations: 1 }, { maxRelaxIterations: 2 },
  { relaxBudget: 0 }, { supportPass: 0 }, { timeToSleep: 0.5, sleepThreshold: 0.03 },
];
const JOINT_SWEEP: readonly Settings[] = [
  { jointPasses: 0 }, { jointPasses: 2 }, { jointSubstepProjection: 0 },
  { jointPasses: 0, jointSubstepProjection: 0 },
];
const EPS_MM = 0.1;

export function withinAccuracy(candidate: Quality, reference: Quality): boolean {
  const c = candidate.overlapsAtEnd, r = reference.overlapsAtEnd;
  const cFloor = Number(candidate.checks.lostThroughFloor ?? 0), rFloor = Number(reference.checks.lostThroughFloor ?? 0);
  return candidate.supported && reference.supported && Number.isFinite(c.maxDepth) && Number.isFinite(r.maxDepth)
    && c.maxDepth <= r.maxDepth + EPS_MM / 1000 && cFloor <= rFloor
    && (['0.1mm', '0.5mm', '1mm'] as const).every(k => c.over[k] <= r.over[k])
    && candidate.lost.throughFloor <= reference.lost.throughFloor && candidate.lost.sunkIntoFloor <= reference.lost.sunkIntoFloor
    && lateralLoss(candidate.lost) <= lateralLoss(reference.lost)
    && (reference.peakJointGapMm === null || (Number.isFinite(reference.peakJointGapMm)
      && candidate.peakJointGapMm !== null && Number.isFinite(candidate.peakJointGapMm)
      && candidate.peakJointGapMm <= reference.peakJointGapMm + EPS_MM))
    && (!reference.rayAccuracy || (!!candidate.rayAccuracy && candidate.rayAccuracy.tested === reference.rayAccuracy.tested
      && candidate.rayAccuracy.hitMismatches === 0 && candidate.rayAccuracy.maxErrorMm <= EPS_MM));
}

type Quality = Omit<SettleResult, 'allAsleep' | 'awake' | 'maxLinear' | 'maxAngular' | 'maxDv'>;
type Row = { quality: Quality; matches: boolean; activeWorkPerSceneStep: number };
type Case = { scene: string; selected: Settings | null; reference: Quality; joltDefault: Quality; trials: Row[] };
export interface MatchScan {
  version: number;
  cases: Case[];
  qualification: { engine: string; result: ReturnType<typeof qualifyConfiguration> }[];
}

type Failure = { error: string };
export type MatchRunResult = RunResult | SettleResult | Failure;
export type MatchRun = (engine: string, scene: string, settings: Settings, args: string[]) => Promise<MatchRunResult>;

/** Rate the observed work over the full fixed-step horizon, including the benefit of settling. */
export function activeWorkPerSceneStep(work: Pick<StepDiagnostics, 'narrow' | 'visits' | 'passes'>, sceneSteps: number): number {
  return (work.narrow + work.visits + work.passes) / sceneSteps;
}

function qualityOf(result: SettleResult): Quality {
  const { allAsleep, awake, maxLinear, maxAngular, maxDv, ...quality } = result;
  return quality;
}

async function analyze(run: MatchRun, engine: string, scene: string, settings: Settings, seed = 1): Promise<Quality> {
  const args = ['--analyze', '--seed', String(seed)];
  if (engine === 'engine') args.push('--diagnostics');
  const r = await run(engine, scene, settings, args);
  if ('error' in r) throw new Error(`${engine} ${scene}: ${r.error}`);
  if (!r.supported || !('overlapsAtEnd' in r)) throw new Error(`${engine} ${scene}: ${r.note ?? 'analysis missing'}`);
  return qualityOf(r);
}

async function pool<T, R>(jobs: number, inputs: readonly T[], task: (item: T) => Promise<R>): Promise<R[]> {
  let next = 0;
  const results: R[] = [];
  await Promise.all(Array.from({ length: Math.min(jobs, inputs.length) }, async () => {
    while (next < inputs.length) {
      const i = next++;
      results[i] = await task(inputs[i]);
    }
  }));
  return results;
}

export async function scanMatch(rawDir: string, scenes: string[], jobs: number, run: MatchRun, log: (msg: string) => void): Promise<void> {
  const qualifications = new Map<string, MatchScan['qualification'][number]>();
  const qualify = async (engine: string, settings: Settings): Promise<ReturnType<typeof qualifyConfiguration>> => {
    const key = `${engine}:${JSON.stringify(settings)}`;
    const cached = qualifications.get(key);
    if (cached) return cached.result;
    const scenes = ['cylinderstack20', 'boxstack10', 'disc-ccd'];
    const outcomes = await pool(jobs, scenes, scene => run(engine, scene, settings, []));
    const result = qualifyConfiguration(settings, scene => {
      const r = outcomes[scenes.indexOf(scene)];
      if ('error' in r) throw new Error(`${engine} ${scene}: ${r.error}`);
      if (!('version' in r)) throw new Error(`${engine} ${scene}: missing qualification result`);
      return r;
    });
    qualifications.set(key, { engine, result });
    return result;
  };
  if (!(await qualify('jolt', JOLT_MATCH)).eligible) throw new Error('Jolt reference failed the three correctness scenes');
  const cases: Case[] = [];
  const save = (): Promise<void> => writeFile(join(rawDir, 'match-scan.json'),
    JSON.stringify({ version: MATCH_SCAN_VERSION, cases, qualification: [...qualifications.values()] }, null, 2) + '\n');
  for (const scene of scenes) {
    const [reference, joltDefault] = await Promise.all([analyze(run, 'jolt', scene, JOLT_MATCH), analyze(run, 'jolt', scene, {})]);
    const scan = async (settings: Settings): Promise<Row> => {
      const quality = await analyze(run, 'engine', scene, settings);
      const work = quality.work!;
      return { quality, matches: withinAccuracy(quality, reference), activeWorkPerSceneStep: activeWorkPerSceneStep(work, quality.steps) };
    };
    const trials = await pool(jobs, scene === 'chain20' ? [...ENGINE_SWEEP, ...JOINT_SWEEP] : ENGINE_SWEEP, scan);
    const rank = (): Row[] => trials.filter(t => t.matches).sort((a, b) => a.activeWorkPerSceneStep - b.activeWorkPerSceneStep);
    const finalists = rank().filter(t => Object.keys(t.quality.settings).length === 1).slice(0, 3);
    if (finalists.length > 1) {
      const combined = Object.assign({}, ...finalists.map(t => t.quality.settings).reverse());
      if (Object.keys(combined).length > 1) trials.push(await scan(combined));
    }
    let selected: Settings | null = null;
    for (const row of rank()) {
      if ((await qualify('engine', row.quality.settings)).eligible) {
        selected = row.quality.settings;
        break;
      }
    }
    cases.push({ scene, selected, reference, joltDefault, trials });
    await save();
    log(`match-scan ${scene}: ${trials.filter(t => t.matches).length}/${trials.length} Zorza trials fit the limits; selected ${JSON.stringify(selected)}`);
  }
}

const mean = (data: number[]): number => data.reduce((a, b) => a + b, 0) / data.length;
const percentile = (data: number[], p: number): number | null => data.length
  ? [...data].sort((a, b) => a - b)[Math.ceil(data.length * p) - 1] : null;

export function stepStatistics(run: RunResult, analysis: Pick<SettleResult, 'hash' | 'firstImpact' | 'allAsleep'>) {
  if (run.hash !== analysis.hash || run.stepMs.length !== analysis.allAsleep.length || !run.stepMs.length) {
    throw new Error(`${run.engine} ${run.scene}: timed run diverged from its analysis`);
  }
  const active = run.stepMs.filter((_, i) => i >= Math.max(0, analysis.firstImpact) && !analysis.allAsleep[i]);
  const settled = run.stepMs.filter((_, i) => analysis.allAsleep[i]);
  return {
    meanMs: mean(run.stepMs), firstMs: run.firstStepMs, meanAfterFirstMs: run.stepMs.length > 1 ? mean(run.stepMs.slice(1)) : null,
    activeSteps: active.length, activeMedianMs: percentile(active, 0.5), activeP95Ms: percentile(active, 0.95),
    settledSteps: settled.length, settledMedianMs: percentile(settled, 0.5),
    rayMeanMs: run.rayMs ? mean(run.rayMs) : null, rayHits: run.rayHits,
  };
}

type TimingRow = {
  engine: string;
  label: string;
  settings: Settings;
  qualified: boolean;
  quality: Quality;
  matches: boolean;
  samples: (ReturnType<typeof stepStatistics> & { rep: number; background: unknown })[];
};

export async function timeMatch(
  rawDir: string, scan: MatchScan, runtime: string, reps: number, run: MatchRun,
  background: () => unknown, log: (message: string) => void,
): Promise<void> {
  const qualification = new Map<string, { engine: string; result: ReturnType<typeof qualifyConfiguration> }>();
  const records: { scene: string; selected: Settings | null; rows: TimingRow[] }[] = [];
  const save = (): Promise<void> => writeFile(join(rawDir, `match-time-${runtime.split('/')[0]}.json`),
    JSON.stringify({ runtime, reps, qualification: [...qualification.values()], records }, null, 2) + '\n');
  for (const { scene, selected } of scan.cases) {
    const configs = [
      { engine: 'engine', label: 'default', settings: {} as Settings },
      { engine: 'jolt', label: 'qualified', settings: JOLT_MATCH },
      { engine: 'jolt', label: 'default', settings: {} as Settings },
    ];
    if (selected && Object.keys(selected).length > 0) configs.push({ engine: 'engine', label: 'loosened', settings: selected });
    const entries = [];
    for (const config of configs) {
      const { engine, settings } = config;
      const key = `${engine}:${JSON.stringify(settings)}`;
      if (!qualification.has(key)) {
        const checks = new Map<string, RunResult>();
        for (const check of ['cylinderstack20', 'boxstack10', 'disc-ccd']) {
          const r = await run(engine, check, settings, []);
          if ('error' in r || !('stepMs' in r)) throw new Error(`${runtime} ${engine} ${check}: ${'error' in r ? r.error : 'missing timing result'}`);
          checks.set(check, r);
        }
        qualification.set(key, { engine, result: qualifyConfiguration(settings, check => checks.get(check)!) });
      }
      const result = await run(engine, scene, settings, ['--analyze', ...(runtime.startsWith('node/') ? ['--diagnostics'] : [])]);
      if ('error' in result || !('overlapsAtEnd' in result) || !result.supported) {
        throw new Error(`${runtime} ${engine} ${scene}: ${'error' in result ? result.error : result.note ?? 'missing analysis'}`);
      }
      entries.push({ ...config, qualified: qualification.get(key)!.result.eligible, analysis: result });
    }
    const reference = entries.find(e => e.engine === 'jolt' && e.label === 'qualified')!;
    if (!reference.qualified) throw new Error(`The Jolt reference failed qualification in ${runtime}`);
    if (scene === 'rays1000' && (!reference.analysis.rayAccuracy || !withinAccuracy(reference.analysis, reference.analysis))) {
      throw new Error(`The Jolt reference failed the analytic ray check in ${runtime}`);
    }
    const rows: TimingRow[] = entries.map(({ analysis, ...config }) => ({
      ...config, quality: qualityOf(analysis), matches: config.qualified && withinAccuracy(analysis, reference.analysis),
      samples: [],
    }));
    for (let rep = 0; rep < reps; rep++) {
      const order = rows.map((_, i) => (rep % 2 ? rows.length - 1 - i : i));
      for (const i of order) {
        const row = rows[i], bg = background();
        const r = await run(row.engine, scene, row.settings, []);
        if ('error' in r || !('stepMs' in r) || !r.supported) {
          throw new Error(`${runtime} ${row.engine} ${scene}: ${'error' in r ? r.error : r.note ?? 'missing timing result'}`);
        }
        row.samples.push({ rep, background: bg, ...stepStatistics(r, entries[i].analysis) });
      }
    }
    if (scene === 'rays1000') {
      const requiredHits = reference.analysis.steps * 100;
      const jolt = rows.find(row => row.engine === 'jolt' && row.label === 'qualified')!;
      if (jolt.samples.some(s => s.rayHits !== requiredHits)) throw new Error(`${runtime}: Jolt missed rays that should hit the ground`);
      for (const row of rows) row.matches &&= row.samples.every(s => s.rayHits === requiredHits);
    }
    records.push({ scene, selected, rows });
    await save();
    log(`match-time ${runtime} ${scene}: ${rows.map(r => `${r.engine} ${r.label} ${percentile(r.samples.map(s => s.meanMs), 0.5)?.toFixed(3)} ms${r.matches ? '' : ' (outside accuracy gate)'}`).join(', ')}`);
  }
}
