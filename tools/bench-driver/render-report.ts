// The render suite's report: which launches were clean, the aggregated figures with each row's likeness to the
// reference engine's picture, the run's metadata in report.json and report.md, and the performance gate (--gate).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join, relative } from 'node:path';
import { dirtyReasons, newBest, StopRun, updateBest, type Best } from './clean-runs.ts';
import {
  calibrateGateMargins, evaluatePerformanceGate, evaluateReleaseGate, isLoadScene, metricsFor, releaseMetrics,
  type GateMargins, type GateReport, type GateRun,
} from '../bench/gate.ts';
import { readRunInput, runDirectory } from '../bench/paths.ts';
import { aggregate, isDirty, markdown, type Run } from '../bench/report.ts';
import { runGpu } from './run-cell.ts';
import { compareThumbs } from './shots.ts';
import { median, round } from '../bench/stats.ts';
import { vendorVersions } from './suite-build.ts';
import { BENCH, FULL, OUT, QUICK, type GateOptions } from './suite-paths.ts';

function assessLaunches(runs: Run[], quietCalibration?: Pick<Best, 'cpu' | 'gpu'>, requireStrict = false, macGate = false): Best {
  const best: Best = { ...newBest(), ...quietCalibration };
  for (const r of runs) if (r.ok && !isLoadScene(r.scene)) updateBest(best, r, !quietCalibration);
  for (const r of runs) {
    if (r.scene === 'bundle') continue;
    const ref = r.strictReference;
    if (requireStrict && !(ref && Number.isFinite(ref.cpu) && ref.cpu > 0
      && (ref.gpu === null || (Number.isFinite(ref.gpu) && ref.gpu > 0)))) {
      throw new StopRun(`--strict: missing quiet calibration in ${r.source} for ${r.engine} ${r.scene}`);
    }
    if (r.ok && (ref || r.calibrationStart || r.machine)) {
      r.dirty = dirtyReasons(r, ref ? { cpu: ref.cpu, gpu: ref.gpu ?? Infinity, update: best.update } : best, Boolean(ref), macGate);
    }
  }
  return best;
}

export async function writeReport(name: string, runs: Run[], extra: { quick: boolean; reps: number; sources: string[]; quietCalibration?: Pick<Best, 'cpu' | 'gpu'>; strictMerge?: boolean; gate?: GateOptions }): Promise<void> {
  const best = assessLaunches(runs, extra.quietCalibration, extra.strictMerge, extra.gate?.platform === 'darwin');
  const resultsDir = runDirectory(BENCH, name, 'render');
  await mkdir(resultsDir, { recursive: true });
  const referenceEngine = runs.some(run => run.engine === 'zorza') ? 'zorza'
    : runs.some(run => run.engine === 'zorza-webgl2') ? 'zorza-webgl2' : runs.find(run => run.engineTree)?.engine ?? 'zorza';
  const invalid = extra.quietCalibration || extra.strictMerge ? runs.filter(r => !r.superseded && (!r.ok || isDirty(r))) : [];
  const performanceGate = extra.gate ? await performanceReport(extra.gate, name, resultsDir, runs as GateRun[], referenceEngine, invalid.length > 0) : undefined;
  const aggregated = aggregate(runs);
  // Visual similarity to the reference tree's screenshot of the same scene and resolution.
  for (const [k, a] of Object.entries(aggregated)) {
    if (!a.shot?.thumb) continue;
    const parts = k.split('|');
    const refKey = `${parts[0]}|${parts[1]}|${referenceEngine}`;
    const ref = aggregated[refKey]?.shot?.thumb;
    if (ref && refKey !== k) a.similarity = compareThumbs(a.shot.thumb, ref);
  }
  const bgs = runs.map(r => r.background?.loadavg?.[0]).filter(Number.isFinite) as number[];
  const engines = [...new Set(runs.map(r => r.engine))];
  const perEngine: Record<string, unknown> = {};
  for (const e of engines) {
    const list = runs.filter(r => r.engine === e);
    const times = list.map(r => r.startedAt).filter(Boolean).sort();
    const l = list.map(r => r.background?.loadavg?.[0]).filter(Number.isFinite) as number[];
    perEngine[e] = {
      engineHash: [...new Set(list.map(r => r.engineHash))], builtAt: [...new Set(list.map(r => r.builtAt))], tree: list[0]?.engineTree,
      from: times[0], to: times[times.length - 1], runs: list.length, failed: list.filter(r => !r.ok).length,
      loadavg: { min: round(Math.min(...l), 2), median: round(median(l), 2), max: round(Math.max(...l), 2) },
    };
  }
  const loadBytes: Record<string, number> = Object.assign({}, ...runs.filter(r => isLoadScene(r.scene)).map(r => r.assets ?? {}));
  const date = new Date().toISOString().replace(/[:]/g, '-').replace(/\..*$/, '');
  const meta = {
    date, name, quick: extra.quick, reps: extra.reps, sources: extra.sources, engines,
    performanceGate, referenceEngine,
    scenes: [...new Set(runs.map(r => r.scene))], resolutions: [...new Set(runs.filter(r => r.scene !== 'bundle').map(r => `${r.width}x${r.height}`))],
    frames: extra.quick ? QUICK : FULL, perEngine, versions: await vendorVersions(),
    engineHash: [...new Set(runs.filter(r => r.engineTree || String(r.engine).startsWith('zorza')).map(r => r.engineHash))].join(', ') || '?',
    bundleBytes: JSON.parse(await readFile(join(OUT, 'build-info.json'), 'utf8').catch(() => '{}')).bundleBytes ?? null,
    chrome: runs.find(r => r.chrome)?.chrome?.version ?? '?',
    machine: { cpu: cpus()[0]?.model ?? '?', cores: cpus().length, memory: totalmem(), platform: process.platform, node: process.version, gpu: runGpu },
    background: { min: round(Math.min(...bgs), 2), median: round(median(bgs), 2), max: round(Math.max(...bgs), 2) },
    loadBytes: Object.keys(loadBytes).length ? loadBytes : null,
    calibrationBest: { cpuMs: round(best.cpu, 4), gpuMs: round(best.gpu, 4) },
    cleanliness: {
      launches: runs.filter(r => r.ok && r.scene !== 'bundle').length,
      dirty: runs.filter(isDirty).length,
      superseded: runs.filter(r => r.superseded).length,
      reasons: Object.entries(runs.flatMap(r => (Array.isArray(r.dirty) ? r.dirty : []).map((d: string) => d
        .replace(/[\d.]+ CPU cores \(.*\)$/, 'N CPU cores')
        .replace(/-?[\d.]+ %/, 'N %')
        .replace(/ \([\d.]+ MHz vs [\d.]+ MHz\)$/, '')
        .replace(/ \(PID [\d, ]+\)$/, ''))).reduce((m: Record<string, number>, d: string) => { m[d] = (m[d] ?? 0) + 1; return m; }, {})),
    },
  };
  const slim = runs.map(r => { const c = { ...r }; if (c.shot) c.shot = { ...c.shot, thumb: undefined }; return c; });
  for (const a of Object.values(aggregated)) if (a.shot) a.shot = { ...a.shot, thumb: undefined };
  await writeFile(join(resultsDir, 'report.json'), JSON.stringify({ meta, aggregated, runs: slim }, null, 1));
  await writeFile(join(resultsDir, 'report.md'), markdown(meta, aggregated, runs));
  console.log(`bench: wrote ${relative(process.cwd(), join(resultsDir, 'report.json'))} and .md`);
  if (invalid.length) {
    const first = invalid[0];
    throw new StopRun(`--strict: ${invalid.length} failed or dirty launches in final report; first: ${first.engine} ${first.scene} rep ${first.rep}`);
  }
  if (performanceGate && performanceGate.status !== 'pass') throw new StopRun(`--gate ${performanceGate.mode}: ${performanceGate.status}`);
}

async function performanceReport(options: GateOptions, name: string, resultsDir: string, runs: GateRun[], referenceEngine: string, invalidLaunches: boolean): Promise<GateReport> {
  const profile = options.mode === 'calibrate' && !options.columns ? releaseMetrics(options.platform, 5) : metricsFor;
  const selectMetrics: typeof metricsFor = (group, engine) => profile(group, engine)
    .filter(metric => !options.columns || options.columns.includes(metric.id));
  const marginsFile = options.marginsFile ?? join(resultsDir, 'gate-margins.json');
  if (options.mode === 'calibrate') {
    const { report, margins } = calibrateGateMargins(runs, name, selectMetrics);
    if (invalidLaunches) {
      report.status = 'incomplete';
      margins.validated = false;
    }
    await writeFile(marginsFile, JSON.stringify(margins, null, 2) + '\n');
    console.log(`bench: wrote ${relative(process.cwd(), marginsFile)} (${report.status})`);
    return report;
  }
  const margins: GateMargins = JSON.parse(await readFile(marginsFile, 'utf8'));
  if (margins?.version !== 1 || typeof margins.calibrationRun !== 'string' || typeof margins.validated !== 'boolean'
    || !Array.isArray(margins.margins) || margins.margins.some(row => !row || typeof row.scene !== 'string'
      || typeof row.metric !== 'string' || !Number.isFinite(row.margin) || row.margin < 0.05)) {
    throw new Error(`invalid performance gate margins in ${marginsFile}`);
  }
  const sourceRuns = runs.map(run => ({
    ...run, source: run.source ?? name,
    // The evaluator pairs its baseline under the Zorza row. Keep the chosen tree's label in the outer report.
    engine: run.engine === referenceEngine ? 'zorza' : run.engine,
  }));
  const reruns = options.rerun
    ? (JSON.parse(await readRunInput(BENCH, options.rerun, 'render', 'raw/runs.json')) as GateRun[])
      .map(run => ({ ...run, source: options.rerun }))
    : [];
  if (options.strict && reruns.length) {
    assessLaunches(reruns, undefined, true, options.platform === 'darwin');
    invalidLaunches ||= reruns.some(r => !r.superseded && (!r.ok || isDirty(r)));
  }
  const report = options.mode === 'release' ? evaluateReleaseGate(sourceRuns, margins, options.platform, reruns)
    : evaluatePerformanceGate(sourceRuns, margins, 5, 'dev', selectMetrics);
  if (invalidLaunches) report.status = 'incomplete';
  return report;
}
