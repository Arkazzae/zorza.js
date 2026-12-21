// `zorzajs bench` and `zorzajs perf` in a checkout of the repository (tools/cli.ts). Both make the same experiment
// (ab-experiment.ts) with the same settings and report fields: `bench` asks whether one change moved the timings,
// `perf` whether a budget holds.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ENGINE_ROOT } from '../bench-driver/suite-paths.ts';
import { acquireTimingLock } from './timing-lock.ts';
import { runTimestamp } from './paths.ts';
import { browserMeasure } from './ab-browser.ts';
import { checkSource, withBuilds, type Source } from './ab-builds.ts';
import { runExperiment, type Checks, type Report, type Settings, type StoredNoise, type Variant } from './ab-experiment.ts';
import { BACKENDS, parseBudget, TIERS, type BudgetProfile } from './budget.ts';
import { EXIT_CODE, MIN_PAIRS, worstVerdict } from './ab-verdict.ts';

/** Page parameters of the Zorza bench adapter that an experiment may change. A misspelt one would change nothing. */
const KNOBS = ['tier', 'backend', 'merge', 'fk', 'opaqueColor', 'dither', 'direct', 'fog', 'ibl', 'hemi', 'shadows', 'bloom', 'dof', 'distort', 'hook', 'soft'];

export const benchUsage = (scenes: readonly string[]): string => `Usage: zorzajs bench --compare <rev> --scene <id> [options]
       zorzajs bench --knob <name>=<a>,<b> --scene <id> [options]
       zorzajs perf --budget <file> [--compare <rev>] [--scene <id>] [options]

bench compares one change: this checkout against a revision, or two values of one knob.
perf checks a budget file (docs/reference/performance-budget.schema.json).

  --candidate <rev|dir>  side B instead of this checkout's working tree
  --backend webgpu|webgl2  (bench; default webgpu)    --res <w>x<h>  (bench; default 1920x1080)
  --quality low|medium|high|ultra  (bench; default high)
  --max-increase <ratio>  (bench) judge the change against this allowance, such as 0.03
  --pairs <n>            paired runs, default ${MIN_PAIRS}, the fewest that can pass
  --warmup <n>           frames before timing, default 180
  --frames <n>           CPU and interval frames per run, default 300
  --gpu-frames <n>       GPU timer frames per run, default 150
  --uncapped             no vsync and no frame rate limit
  --aa                   only measure A/A noise of the baseline
  --noise <report.json>  take A/A noise from an earlier report with the same inputs
  --allow-software       accept a software adapter (not a hardware result)
  --out <dir>            default bench/.runs/<time>/bench or perf

Knobs: ${KNOBS.join(', ')}.
Scenes: ${scenes.join(', ')}, with optional parameters such as static10k:merge=0.
Exit status: 0 pass, 1 fail, 2 usage or set-up error, 3 inconclusive, 4 incomplete.`;

const OPTIONS = {
  help: { type: 'boolean', short: 'h' }, compare: { type: 'string' }, candidate: { type: 'string' }, knob: { type: 'string', multiple: true },
  scene: { type: 'string' }, budget: { type: 'string' }, backend: { type: 'string' }, res: { type: 'string' }, quality: { type: 'string' },
  'max-increase': { type: 'string' }, pairs: { type: 'string' }, warmup: { type: 'string' }, frames: { type: 'string' },
  'gpu-frames': { type: 'string' }, uncapped: { type: 'boolean', default: false }, aa: { type: 'boolean', default: false },
  noise: { type: 'string' }, 'allow-software': { type: 'boolean', default: false }, out: { type: 'string' },
} as const;

/** One experiment the command line asks for, before anything is built. */
export interface Plan {
  settings: Settings;
  sources: Source[];
  variants: { base: Variant | null; candidate: Variant };
  checks: Checks;
  noise: 'run' | 'only' | 'stored' | null;
  folder: string;
}
export interface Request { command: 'bench' | 'perf'; plans: Plan[]; noise?: string; out: string }

export function whole(value: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} takes a whole number from ${min} to ${max}, got '${value}'`);
  return n;
}

export function known<T extends string>(value: string, name: string, list: readonly T[]): T {
  if (!list.includes(value as T)) throw new Error(`--${name} takes ${list.join(', ')}, got '${value}'`);
  return value as T;
}

export function checkScene(scene: string, scenes: readonly string[]): string {
  if (!scenes.includes(scene.split(':')[0])) {
    throw new Error(`unknown bench scene '${scene}'; scenes: ${scenes.join(', ')}`);
  }
  return scene;
}

function parseKnob(text: string, scene: string): NonNullable<Settings['knob']> {
  const match = /^([A-Za-z]+)=([^,&=]+),([^,&=]+)$/.exec(text);
  if (!match) throw new Error(`--knob takes <name>=<a>,<b>, got '${text}'`);
  const [, name, a, b] = match;
  if (!KNOBS.includes(name)) throw new Error(`unknown knob '${name}'; knobs: ${KNOBS.join(', ')}`);
  if (a === b) throw new Error(`--knob ${name} has the same value twice: use --aa to measure noise`);
  if (new URLSearchParams(scene.split(':')[1]).has(name)) throw new Error(`the scene already sets '${name}'`);
  if (name === 'tier') { known(a, 'knob tier', TIERS); known(b, 'knob tier', TIERS); }
  if (name === 'backend') { known(a, 'knob backend', BACKENDS); known(b, 'knob backend', BACKENDS); }
  return { name, a, b };
}

function variant(tree: string, settings: Settings, value?: string): Variant {
  const params = new URLSearchParams({ backend: settings.backend, tier: settings.quality });
  if (settings.knob && value !== undefined) params.set(settings.knob.name, value);
  return { tree, params: params.toString() };
}

/** Reads the command line and the budget file into experiments. Throws an Error that says what to change. */
export function planRequest(command: 'bench' | 'perf', args: readonly string[], scenes: readonly string[], budgetText?: string): Request {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  const only = command === 'bench' ? ['budget'] as const : ['knob', 'backend', 'res', 'quality', 'max-increase'] as const;
  for (const name of only) {
    if (values[name] !== undefined) throw new Error(command === 'bench' ? `--${name} belongs to zorzajs perf` : `--${name} belongs to zorzajs bench; a budget profile sets its own`);
  }
  const pairs = whole(values.pairs, MIN_PAIRS, 'pairs', 1, 100);
  const shared = {
    pairs, warmupFrames: whole(values.warmup, 180, 'warmup', 1, 100000), cpuFrames: whole(values.frames, 300, 'frames', 31, 4096),
    gpuFrames: whole(values['gpu-frames'], 150, 'gpu-frames', 30, 4096), uncapped: values.uncapped, hardware: !values['allow-software'],
  };
  if (values.aa && values.noise !== undefined) throw new Error('--aa measures noise and --noise reuses it: give one');
  const out = resolve(values.out ?? join(ENGINE_ROOT, 'bench', '.runs', runTimestamp(), command));
  const noiseMode = (compared: boolean): Plan['noise'] => (!compared ? null : values.aa ? 'only' : values.noise !== undefined ? 'stored' : 'run');
  const plans: Plan[] = [];

  if (command === 'bench') {
    if (values.scene === undefined) throw new Error('bench needs --scene <id>');
    const scene = checkScene(values.scene, scenes);
    if ((values.compare === undefined) === (values.knob === undefined)) {
      throw new Error('bench changes one variable: give --compare <rev> or --knob <name>=<a>,<b>, one of them');
    }
    if (values.knob && values.knob.length > 1) throw new Error('bench changes one variable: give one --knob');
    const knob = values.knob ? parseKnob(values.knob[0], scene) : undefined;
    const size = /^(\d+)x(\d+)$/.exec(values.res ?? '1920x1080');
    if (!size) throw new Error(`--res takes <width>x<height>, got '${values.res}'`);
    if (knob?.name === 'tier' && values.quality !== undefined) throw new Error('--knob tier is the quality: drop --quality');
    if (knob?.name === 'backend' && values.backend !== undefined) throw new Error('--knob backend is the backend: drop --backend');
    const settings: Settings = {
      ...shared, scene, width: Number(size[1]), height: Number(size[2]),
      backend: known(knob?.name === 'backend' ? knob.a : values.backend ?? 'webgpu', 'backend', BACKENDS),
      quality: known(knob?.name === 'tier' ? knob.a : values.quality ?? 'high', 'quality', TIERS),
      ...(knob ? { knob } : {}),
    };
    const maxIncrease = values['max-increase'] === undefined ? null : Number(values['max-increase']);
    if (maxIncrease !== null && !(maxIncrease >= 0)) throw new Error('--max-increase takes a ratio of 0 or more, such as 0.03');
    const base = knob ? variant('candidate', settings, knob.a) : variant('base', settings);
    plans.push({
      settings, folder: out, noise: noiseMode(true), checks: { limits: {}, compare: { maxIncrease } },
      sources: [...(knob ? [] : [{ tree: 'base' as const, from: values.compare }]), { tree: 'candidate', from: values.candidate }],
      variants: { base, candidate: variant('candidate', settings, knob?.b) },
    });
  } else {
    if (values.budget === undefined || budgetText === undefined) throw new Error('perf needs --budget <file>');
    let profiles: BudgetProfile[] = parseBudget(budgetText);
    if (values.scene !== undefined) profiles = profiles.filter(p => p.scene === values.scene);
    if (profiles.length === 0) throw new Error(`no profile of ${values.budget} has the scene '${values.scene}'`);
    profiles.forEach((profile, i) => {
      const settings: Settings = {
        ...shared, scene: checkScene(profile.scene, scenes), backend: profile.backend, width: profile.resolution[0],
        height: profile.resolution[1], quality: profile.quality,
      };
      const from = values.compare ?? profile.relative?.baseline;
      const compared = profile.relative !== undefined && from !== undefined;
      if (values.aa && !compared) throw new Error('--aa needs a profile with a relative rule and a baseline');
      plans.push({
        settings, noise: noiseMode(compared), checks: { limits: profile.limits, ...(profile.relative ? { relative: profile.relative } : {}) },
        folder: profiles.length === 1 ? out : join(out, `${i}-${profile.scene.replace(/[^A-Za-z0-9]+/g, '-')}-${profile.backend}`),
        sources: [...(compared ? [{ tree: 'base' as const, from }] : []), { tree: 'candidate', from: values.candidate }],
        variants: { base: compared ? variant('base', settings) : null, candidate: variant('candidate', settings) },
      });
    });
  }
  return { command, plans, out, ...(values.noise !== undefined ? { noise: resolve(values.noise) } : {}) };
}

async function storedNoise(path: string): Promise<StoredNoise> {
  const report = JSON.parse(await readFile(path, 'utf8')) as Partial<Report>;
  if (report.schema !== 'zorzajs-perf/1' || !report.noise || !report.machine || !report.settings) {
    throw new Error(`${path} is not a bench report with an A/A estimate (make one with --aa)`);
  }
  return { settings: report.settings, machine: report.machine, metrics: report.noise.metrics, report: path };
}

async function run(request: Request, signal: AbortSignal): Promise<Report[]> {
  const stored = request.noise === undefined ? null : await storedNoise(request.noise);
  // Every revision resolves before the first build or launch.
  for (const plan of request.plans) for (const { from } of plan.sources) checkSource(from);
  acquireTimingLock();
  const reports: Report[] = [];
  for (const plan of request.plans) {
    reports.push(await withBuilds(plan.sources, async ({ port, revisions }) => {
      const candidate = { ...revisions.candidate!, variant: plan.variants.candidate };
      const revision = revisions.base ?? revisions.candidate!;
      const baseline = plan.variants.base ? { ...revision, variant: plan.variants.base } : null;
      const noise = plan.noise === 'stored' ? stored : plan.noise;
      return runExperiment({ command: request.command, settings: plan.settings, baseline, candidate, checks: plan.checks, noise, out: plan.folder },
        browserMeasure(port, signal), signal, message => console.error(`zorzajs ${request.command}: ${message}`));
    }));
  }
  return reports;
}

export async function runBenchCli(command: 'bench' | 'perf', args: readonly string[]): Promise<number> {
  const cancel = new AbortController();
  const interrupt = (): void => cancel.abort(new Error('cancelled'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    // The procedural scenes of the bench page; the ones that load generated files are not offered.
    const { SCENES } = await import(pathToFileURL(join(ENGINE_ROOT, 'bench', 'shared', 'scenes.ts')).href) as { SCENES: readonly string[] };
    if (args.includes('--help') || args.includes('-h')) { console.log(benchUsage(SCENES)); return 0; }
    const budget = parseArgs({ args: [...args], options: OPTIONS }).values.budget;
    const text = command === 'perf' && budget !== undefined
      ? await readFile(budget, 'utf8').catch(() => { throw new Error(`cannot read the budget file ${budget}`); })
      : undefined;
    const request = planRequest(command, args, SCENES, text);
    const reports = await run(request, cancel.signal);
    const verdict = worstVerdict(reports.map(r => r.verdict));
    if (reports.length > 1) {
      await mkdir(request.out, { recursive: true });
      await writeFile(join(request.out, 'report.json'), JSON.stringify({ schema: 'zorzajs-perf/1', command, verdict, profiles: reports }, null, 2) + '\n');
      await writeFile(join(request.out, 'report.md'), `# Performance budgets: ${verdict}\n\n${request.plans.map((p, i) =>
        `- ${reports[i].verdict}: ${p.settings.scene}, ${p.settings.backend} ([report](${relative(request.out, join(p.folder, 'report.md'))}))`).join('\n')}\n`);
    }
    console.log(await readFile(join(request.out, 'report.md'), 'utf8'));
    console.error(`zorzajs ${command}: ${verdict}; report in ${request.out}`);
    return EXIT_CODE[verdict];
  } catch (error) {
    console.error(`zorzajs ${command}: ${cancel.signal.aborted ? 'cancelled; temporary builds and browsers removed' : (error as Error).message}`);
    return 2;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
