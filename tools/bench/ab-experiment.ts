// One paired experiment: the order of its runs, the raw files, the A/A estimate and the report with its verdict.
// How a run is measured is handed in (ab-browser.ts launches Chrome; the tests measure nothing).
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { median, type Noise } from './ab-stats.ts';
import type { BudgetProfile, RelativeRule } from './budget.ts';
import {
  inputProblems, judgeChange, judgeLimit, MIN_PAIRS, noiseByMetric, overallVerdict, sideValues,
  type LimitName, type MetricName, type MetricResult, type RunInputs, type RunSample, type Verdict,
} from './ab-verdict.ts';

/** What a side is: the build it serves and the page parameters it adds. */
export interface Variant {
  /** Name of the build tree: `base` or `candidate`. */
  tree: string;
  /** Page URL parameters of the engine and adapter. */
  params: string;
}

export interface Revision {
  /** As the caller named it. */
  rev: string;
  /** Commit hash; of the checkout's HEAD when the side is a working tree. */
  commit: string;
  /** Hash of the src/ and shaders/ that ran. */
  engineHash: string;
  workingTree: boolean;
}

export interface Settings {
  scene: string;
  backend: 'webgpu' | 'webgl2';
  width: number;
  height: number;
  quality: string;
  pairs: number;
  warmupFrames: number;
  cpuFrames: number;
  gpuFrames: number;
  uncapped: boolean;
  /** A software adapter makes a hardware run incomplete. */
  hardware: boolean;
  /** `name=a,b` when the experiment changes a knob instead of a revision. */
  knob?: { name: string; a: string; b: string };
}

/** What has to be equal for an A/A estimate of an earlier run to apply to this one. */
const NOISE_KEYS = ['scene', 'backend', 'width', 'height', 'quality', 'warmupFrames', 'cpuFrames', 'gpuFrames', 'uncapped'] as const;

export interface StoredNoise {
  settings: Settings;
  machine: Pick<RunInputs, 'browser' | 'adapter'>;
  metrics: Partial<Record<MetricName, Noise>>;
  report: string;
}

export interface Checks {
  limits: BudgetProfile['limits'];
  relative?: RelativeRule;
  /** `--max-increase` or nothing: the timings compared without a budget. */
  compare?: { maxIncrease: number | null };
}

export interface Report {
  schema: 'zorzajs-perf/1';
  command: 'bench' | 'perf';
  verdict: Verdict;
  reasons: string[];
  settings: Settings;
  baseline: Revision | null;
  candidate: Revision;
  machine: Pick<RunInputs, 'browser' | 'adapter'> | null;
  /** Lowest and highest load average over the runs. */
  load: [number, number] | null;
  metrics: MetricResult[];
  /** Median ms over the runs of each side, apart from the steady state. */
  startup: { metric: MetricName; baseline: number | null; candidate: number | null }[];
  noise: { metrics: Partial<Record<MetricName, Noise>>; from: string } | null;
  runs: { phase: RunSample['phase']; side: RunSample['side']; pair: number; ok: boolean; file: string }[];
}

export interface Experiment {
  command: Report['command'];
  settings: Settings;
  baseline: (Revision & { variant: Variant }) | null;
  candidate: Revision & { variant: Variant };
  checks: Checks;
  /** `run` measures A/A pairs of the baseline first; `only` measures nothing else; a stored estimate is reused. */
  noise: 'run' | 'only' | StoredNoise | null;
  out: string;
}

export type Measure = (variant: Variant, settings: Settings) => Promise<Omit<RunSample, 'side' | 'pair' | 'phase'>>;

/** A before B on even pairs, B before A on odd ones, so that drift does not favour a side. */
export function pairOrder(pair: number): readonly ['base', 'candidate'] | readonly ['candidate', 'base'] {
  return pair % 2 === 0 ? ['base', 'candidate'] : ['candidate', 'base'];
}

/** Launches that fail this often in a row will fail again. */
const GIVE_UP = 3;

const STARTUP: readonly MetricName[] = ['startupInitMs', 'startupBuildMs', 'startupFirstFrameMs'];
const COMPARED: readonly MetricName[] = ['frameIntervalP95Ms', 'cpuP95Ms', 'gpuSpanP95Ms'];
const DISTRIBUTIONS: readonly MetricName[] = [
  'frameIntervalP50Ms', 'frameIntervalP99Ms', 'cpuP50Ms', 'cpuP99Ms', 'gpuSpanP50Ms', 'gpuSpanP99Ms',
];

function storedNoiseProblems(stored: StoredNoise, settings: Settings, machine: Report['machine']): string[] {
  const out: string[] = NOISE_KEYS.filter(key => stored.settings[key] !== settings[key])
    .map(key => `unmatched input '${key}' in the A/A report ${stored.report}: ${stored.settings[key]} and ${settings[key]}`);
  for (const key of ['browser', 'adapter'] as const) {
    if (machine && stored.machine[key] !== machine[key]) out.push(`unmatched input '${key}' in the A/A report ${stored.report}`);
  }
  return out;
}

export async function runExperiment(experiment: Experiment, measure: Measure, signal?: AbortSignal,
  log: (message: string) => void = () => {}): Promise<Report> {
  const { settings, baseline, candidate, checks, noise: noiseSource } = experiment;
  const raw = join(experiment.out, 'raw');
  await mkdir(raw, { recursive: true });
  const runs: RunSample[] = [];
  const listed: Report['runs'] = [];
  let failures = 0;
  const phase = async (name: RunSample['phase'], sides: Partial<Record<RunSample['side'], Variant>>): Promise<void> => {
    for (let pair = 0; pair < settings.pairs && failures < GIVE_UP; pair++) {
      for (const side of pairOrder(pair)) {
        const variant = sides[side];
        if (!variant) continue;
        signal?.throwIfAborted();
        let measured: Awaited<ReturnType<Measure>>;
        try {
          measured = await measure(variant, settings);
        } catch (error) {
          signal?.throwIfAborted();
          measured = { ok: false, error: (error as Error).message.split('\n')[0].slice(0, 500) };
        }
        signal?.throwIfAborted();
        const run: RunSample = { ...measured, phase: name, side, pair };
        const file = join(raw, `${name}-${pair}-${side}.json`);
        await writeFile(file, JSON.stringify(run));
        runs.push(run);
        listed.push({ phase: name, side, pair, ok: run.ok, file });
        log(`${name} pair ${pair + 1}/${settings.pairs} ${side}: ${run.ok ? 'measured' : `failed: ${run.error}`}`);
        failures = run.ok ? 0 : failures + 1;
        if (failures >= GIVE_UP) return;
      }
    }
  };

  const control = baseline ?? candidate;
  if (baseline && (noiseSource === 'run' || noiseSource === 'only')) {
    await phase('aa', { base: control.variant, candidate: control.variant });
  }
  if (noiseSource !== 'only') {
    await phase('ab', { base: baseline?.variant, candidate: candidate.variant });
  }
  // An absolute budget alone has one side: the candidate's runs are all there is to judge.
  const aa = runs.filter(r => r.phase === 'aa');
  const measured = noiseSource === 'only' ? aa : runs.filter(r => r.phase === 'ab');

  const machineOf = (list: readonly RunSample[]): Report['machine'] => {
    const inputs = list.find(r => r.ok && r.inputs)?.inputs;
    return inputs ? { browser: inputs.browser, adapter: inputs.adapter } : null;
  };
  const machine = machineOf(measured);
  const variable = settings.knob?.name === 'tier' ? 'quality' : settings.knob?.name === 'backend' ? 'backend' : undefined;
  const reasons = inputProblems(measured, { hardware: settings.hardware, variable });
  if (noiseSource !== 'only' && aa.length) reasons.push(...inputProblems(aa, { hardware: settings.hardware }).map(p => `A/A: ${p}`));

  const names: MetricName[] = [...new Set<MetricName>([...COMPARED, ...DISTRIBUTIONS, ...(checks.relative ? [checks.relative.metric] : [])])];
  let noise: Report['noise'] = null;
  if (typeof noiseSource === 'object' && noiseSource) {
    reasons.push(...storedNoiseProblems(noiseSource, settings, machine));
    noise = { metrics: noiseSource.metrics, from: noiseSource.report };
  } else if (aa.length) noise = { metrics: noiseByMetric(aa, names), from: 'A/A pairs of this run' };

  const metrics: MetricResult[] = [];
  const webgpu = settings.backend === 'webgpu' || settings.knob?.name === 'backend';
  if (noiseSource !== 'only') {
    for (const [name, limit] of Object.entries(checks.limits)) metrics.push(judgeLimit(name as LimitName, limit, measured));
    if (checks.relative) {
      if (!baseline) reasons.push('relative budget without a baseline: give --compare or relative.baseline');
      else metrics.push(judgeChange(checks.relative.metric, measured, noise?.metrics[checks.relative.metric] ?? null, checks.relative.maxIncrease));
    }
    if (checks.compare) {
      for (const name of COMPARED) {
        // WebGL 2 has no GPU timer here: its GPU row is reported as missing and decides nothing.
        metrics.push(judgeChange(name, measured, noise?.metrics[name] ?? null, checks.compare.maxIncrease,
          name !== 'gpuSpanP95Ms' || webgpu));
      }
      for (const name of DISTRIBUTIONS) metrics.push(judgeChange(name, measured, noise?.metrics[name] ?? null, null, false));
      if (checks.limits.gpuErrors === undefined) metrics.push(judgeLimit('gpuErrors', 0, measured));
    }
  }
  if (measured.filter(r => r.ok && r.side === 'candidate').length < MIN_PAIRS) {
    reasons.push(`fewer than ${MIN_PAIRS} valid candidate runs`);
  }
  if (noiseSource === 'only') {
    reasons.push('A/A only: this report is a noise estimate, not a check of a change');
  }
  const loads = runs.flatMap(r => (r.load === undefined ? [] : [r.load]));
  const side = (name: RunSample['side'], metric: MetricName): number | null => {
    const values = sideValues(measured, name, metric).filter((v): v is number => v !== null);
    return values.length ? median(values) : null;
  };
  const revision = ({ rev, commit, engineHash, workingTree }: Revision): Revision => ({ rev, commit, engineHash, workingTree });
  const report: Report = {
    schema: 'zorzajs-perf/1', command: experiment.command,
    // An A/A run that measured everything it set out to is inconclusive by definition, not incomplete.
    verdict: noiseSource === 'only' ? (reasons.length === 1 ? 'inconclusive' : 'incomplete') : overallVerdict(metrics, reasons),
    reasons, settings, baseline: baseline ? revision(baseline) : null, candidate: revision(candidate), machine,
    load: loads.length ? [Math.min(...loads), Math.max(...loads)] : null, metrics,
    startup: STARTUP.map(metric => ({ metric, baseline: baseline ? side('base', metric) : null, candidate: side('candidate', metric) })),
    noise, runs: listed,
  };
  await writeFile(join(experiment.out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  await writeFile(join(experiment.out, 'report.md'), reportMarkdown(report, experiment.out));
  return report;
}

const number = (v: number | null | undefined): string => (v === null || v === undefined ? 'missing' : String(Math.round(v * 1000) / 1000));
const revisionText = (r: Revision | null): string => (r
  ? `${r.rev} = ${r.commit.slice(0, 12)}${r.workingTree ? ' (working tree)' : ''}, engine ${r.engineHash}` : 'none');

export function reportMarkdown(report: Report, out: string): string {
  const s = report.settings;
  const failing = report.metrics.filter(m => m.required && m.verdict !== 'pass');
  const rows = report.metrics.map(m => [
    m.metric, m.rule + (m.required ? '' : ' (information)'), number(m.threshold), number(m.baseline), number(m.candidate),
    m.ratio ? `${(m.ratio.median * 100).toFixed(1)} % (${(m.ratio.min * 100).toFixed(1)} to ${(m.ratio.max * 100).toFixed(1)})` : '',
    m.delta ? number(m.delta.median) : '', m.verdict, m.detail,
  ]);
  return [
    `# ${report.command === 'perf' ? 'Performance budget' : 'A/B benchmark'}: ${report.verdict}`, '',
    `Scene \`${s.scene}\`, ${s.backend}, ${s.width}x${s.height}, quality ${s.quality}. ${s.pairs} pairs, `
      + `${s.warmupFrames} warm-up, ${s.cpuFrames} CPU and ${s.gpuFrames} GPU frames, ${s.uncapped ? 'uncapped' : 'vsync'}.`
      + (s.knob ? ` Knob \`${s.knob.name}\`: ${s.knob.a} against ${s.knob.b}.` : ''),
    `Baseline: ${revisionText(report.baseline)}.`,
    `Candidate: ${revisionText(report.candidate)}.`,
    report.machine ? `Machine: ${report.machine.browser}, ${report.machine.adapter}.` : 'Machine: not recorded.',
    ...(report.load ? [`Load average during the runs: ${number(report.load[0])} to ${number(report.load[1])}.`] : []),
    ...(report.reasons.length ? ['', '## Why', '', ...report.reasons.map(r => `- ${r}`)] : []),
    ...(failing.length ? ['', '## Checks that did not pass', '', ...failing.map(m =>
      `- **${m.metric}** ${m.verdict}: threshold ${number(m.threshold)}, baseline ${number(m.baseline)}, candidate ${number(m.candidate)}. ${m.detail}`)] : []),
    ...(rows.length ? ['', '## Metrics', '',
      '| Metric | Rule | Threshold | Baseline | Candidate | Paired change (range) | Paired delta | Verdict | Detail |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |', ...rows.map(r => `| ${r.join(' | ')} |`)] : []),
    ...(report.noise ? ['', `## A/A noise (${report.noise.from})`, '', '| Metric | Ratio | Unit | Pairs |', '| --- | --- | --- | --- |',
      ...Object.entries(report.noise.metrics).map(([name, n]) => `| ${name} | ${(n.ratio * 100).toFixed(1)} % | ${number(n.delta)} | ${n.pairs} |`)] : []),
    '', '## Startup (median ms)', '', '| Metric | Baseline | Candidate |', '| --- | --- | --- |',
    ...report.startup.map(m => `| ${m.metric} | ${number(m.baseline)} | ${number(m.candidate)} |`),
    '', '## Raw runs', '', `Report: \`${join(out, 'report.json')}\``, '',
    ...report.runs.map(r => `- \`${r.file}\`${r.ok ? '' : ' (failed)'}`), '',
  ].join('\n');
}
