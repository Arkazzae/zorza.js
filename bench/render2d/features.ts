import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { arch, cpus, platform, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { judgePairedRatios, noiseMargin, pairedRatio } from '../../tools/bench/gate.ts';
import { cleanTimingLaunch, readTimingHealth, type TimingHealth } from '../../tools/bench/browser-gate-health.ts';
import { powerLimits, type LaunchMachine } from '../../tools/bench/machine.ts';
import { comparisonOutput, writeComparisonJson } from '../../tools/bench/paths.ts';
import { build } from '../../tools/build.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
type Backend = 'webgpu' | 'webgl2';
type Metric = 'cpuMeanMs' | 'firstDrawMs' | 'firstFrameMs' | 'frameP99Ms' | 'captureMs' | 'gpuMs';
interface Timing {
  mode: string;
  backend: string;
  hash: string;
  captures?: number[];
  cpuMeanMs: number;
  firstDrawMs: number;
  firstFrameMs: number;
  cpuP99Ms: number;
  frameP99Ms: number;
  gpuMs?: number;
  glRenderer?: string | null;
}
type Run = Timing & { captureMs?: number; health: TimingHealth };
interface Fixture {
  page: string; stats: string; native: string; alternatives: string[]; width: number; height: number; metrics: Metric[];
}
const fixtures: Record<string, Fixture> = {
  cameras: { page: 'examples/2d-check', stats: 'cameraTiming', native: 'engine', alternatives: ['canvas2d'],
    width: 391, height: 739, metrics: ['cpuMeanMs', 'frameP99Ms', 'firstFrameMs'] },
  hooks: { page: 'bench/render2d/sprite-hook', stats: 'hookTiming', native: 'engine', alternatives: ['pixi', 'canvas2d'],
    width: 896, height: 504, metrics: ['cpuMeanMs', 'gpuMs', 'frameP99Ms', 'firstFrameMs'] },
  targets: { page: 'examples/2d-target-check', stats: 'targetTiming', native: 'engine', alternatives: ['pixi', 'canvas2d'],
    width: 448, height: 252, metrics: ['cpuMeanMs', 'captureMs', 'frameP99Ms', 'firstFrameMs'] },
  data448: { page: 'examples/2d-data-check', stats: 'dataTiming', native: 'map', alternatives: ['rgba060', 'pixi', 'canvas2d'],
    width: 448, height: 252, metrics: ['cpuMeanMs', 'frameP99Ms', 'firstFrameMs'] },
  data896: { page: 'examples/2d-data-check', stats: 'dataTiming', native: 'map', alternatives: ['rgba060', 'pixi', 'canvas2d'],
    width: 896, height: 504, metrics: ['cpuMeanMs', 'frameP99Ms', 'firstFrameMs'] },
};
const { values } = parseArgs({ options: {
  case: { type: 'string', default: 'targets' }, backend: { type: 'string', default: 'webgpu' },
  reps: { type: 'string', default: '9' }, ref: { type: 'string', default: 'HEAD' },
  diagnostic: { type: 'boolean' }, name: { type: 'string' }, out: { type: 'string' },
} });
if (!Object.hasOwn(fixtures, values.case)) throw new Error(`--case must be one of ${Object.keys(fixtures).join(', ')}`);
if (values.backend !== 'webgpu' && values.backend !== 'webgl2') throw new Error('--backend must be webgpu or webgl2');
const fixture = fixtures[values.case], backend: Backend = values.backend, reps = Number(values.reps);
if (!Number.isInteger(reps) || reps < 1 || reps > 9) throw new Error('--reps must be an integer from 1 to 9');
const strict = values.diagnostic !== true;
const out = comparisonOutput(join(root, 'bench'), 'render2d', {
  name: values.name ?? (values.out === undefined ? `070-${values.case}-${backend}` : undefined), out: values.out,
});
const stage = await mkdtemp(join(tmpdir(), 'zorza-feature-gate-'));

function git(...args: string[]): string {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message || 'git failed');
  return result.stdout.trim();
}

async function stageRef(ref: string, dir: string): Promise<string> {
  const revision = git('rev-parse', '--verify', `${ref}^{commit}`);
  const packed = join(dir, 'engine.tar');
  await mkdir(dir, { recursive: true });
  git('archive', '--output', packed, revision, 'src', 'shaders');
  const unpacked = spawnSync('tar', ['-xf', packed, '-C', dir], { encoding: 'utf8' });
  if (unpacked.status !== 0) throw new Error(unpacked.stderr || 'Could not extract engine archive');
  return revision;
}

function median(values: readonly number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

type Shot = {
  chrome: { version: string; flags: string[] }; adapter: { vendor: string; architecture: string; fallback: boolean } | null;
  stats: Record<string, Timing | string>; error: string | null; machine?: LaunchMachine;
};

try {
  const engine = join(stage, 'engine'), built = join(stage, 'dist');
  const revision = await stageRef(values.ref, engine);
  await build({ root: engine, outDir: built, dirs: ['src', 'shaders'] });
  const fixturesStage = join(stage, 'harness');
  const dirs = [fixture.page, 'examples/lifecycle', ...(values.case === 'hooks' ? ['bench/harness'] : [])];
  await build({ root, outDir: fixturesStage, dirs });
  for (const dir of dirs) await cp(join(fixturesStage, dir), join(built, dir), { recursive: true });
  const targetFixture = join(built, fixture.page);
  const pixiDir = join(root, 'bench/.vendor/node_modules/pixi.js');
  const pixi = JSON.parse(await readFile(join(pixiDir, 'package.json'), 'utf8')).version;
  await copyFile(join(pixiDir, 'dist/pixi.min.mjs'), join(targetFixture, 'pixi.min.mjs'));
  let baselineRevision: string | undefined;
  if (fixture.alternatives.includes('rgba060')) {
    const baseline = join(stage, 'baseline');
    baselineRevision = await stageRef('v0.6.0', baseline);
    await build({ root: baseline, outDir: join(targetFixture, 'v060'), dirs: ['src', 'shaders'] });
  }
  const variants = ['a', 'b', 'c', ...fixture.alternatives];
  const samples = new Map(variants.map(variant => [variant, [] as Run[]]));
  let hash: string | undefined, chrome: Shot['chrome'] | undefined, hardware: Shot['adapter'] | undefined;
  let maxPower: string | null = null, glRenderer: string | null = null;
  let stopped: string | null = null;
  try {
    for (let rep = 0; rep < reps; rep++) {
      for (let i = 0; i < variants.length; i++) {
        const variant = variants[(i + rep) % variants.length], mode = variant.length === 1 ? fixture.native : variant;
        const sample = cleanTimingLaunch(`${values.case}/${backend}/${variant}`, strict, () => {
          const before = powerLimits();
          const p = new URLSearchParams({ backend, timings: mode, width: String(fixture.width) });
          const result = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', built,
            '--page', `${fixture.page}/index.html`, '--mode', 'plain',
            '--size', `${fixture.width}x${fixture.height}`, '--frames', '1',
            '--out', join(stage, 'sample.png'), '--url-params', p.toString(), ...(strict ? ['--timing-health'] : [])],
            { encoding: 'utf8', timeout: 90_000 });
          if (result.status !== 0) throw new Error(result.stderr || result.stdout || result.error?.message || 'Chrome benchmark failed');
          const report = JSON.parse(result.stdout) as Shot;
          const raw = report.stats[fixture.stats];
          const timing = typeof raw === 'string' ? JSON.parse(raw) as Timing : raw;
          if (!timing || timing.backend !== (mode === 'canvas2d' ? 'canvas2d' : backend)) throw new Error(`Unexpected backend for ${variant}`);
          if (mode !== 'canvas2d' && backend === 'webgpu' && (!report.adapter || report.adapter.fallback)) {
            throw new Error('Expected hardware WebGPU');
          }
          if (mode !== 'canvas2d' && backend === 'webgl2') {
            if (!timing.glRenderer || /swiftshader|llvmpipe|software/i.test(timing.glRenderer)) throw new Error('Expected hardware WebGL 2');
            glRenderer ??= timing.glRenderer;
            if (glRenderer !== timing.glRenderer) throw new Error('WebGL renderer changed during comparison');
          }
          hash ??= timing.hash;
          if (hash !== timing.hash) throw new Error(`Matched-output fixture differs in ${variant}`);
          chrome ??= report.chrome;
          if (chrome.version !== report.chrome.version) throw new Error('Chrome version changed during comparison');
          if (mode !== 'canvas2d') {
            hardware ??= report.adapter;
            if (JSON.stringify(hardware) !== JSON.stringify(report.adapter)) throw new Error('Adapter changed during comparison');
          }
          return { ...timing, health: readTimingHealth(report.machine, before),
            captureMs: timing.captures?.length ? median(timing.captures) : undefined };
        });
        maxPower ??= sample.health.power;
        samples.get(variant)!.push(sample);
      }
      process.stderr.write(`${values.case}/${backend}: ${rep + 1}/${reps} clean pairs\n`);
    }
  } catch (error) {
    stopped = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Stopped ${values.case}/${backend}: ${stopped}\n`);
  }
  const a = samples.get('a')!, b = samples.get('b')!, c = samples.get('c')!;
  const ratios = (as: readonly Run[], bs: readonly Run[], metric: Metric, count: number) =>
    as.slice(0, count).map((sample, i) => pairedRatio(sample[metric] ?? NaN, bs[i]?.[metric] ?? NaN) ?? NaN);
  const comparison = fixture.metrics.map(metric => {
    const noise = noiseMargin(ratios(a, b, metric, 5));
    const validation = judgePairedRatios(ratios(a, c, metric, 5), noise, 5);
    const replay = judgePairedRatios(ratios(a, c, metric, 9), validation.verdict === 'tie' ? noise : null, 9);
    const margin = strict && replay.verdict === 'tie' && maxPower === null ? noise : null;
    return {
      metric, noise, validation, replay, margin,
      variants: variants.map(variant => {
        const runs = samples.get(variant)!;
        const values = runs.flatMap(run => run[metric] ?? []);
        return { variant, median: runs.length && values.length === runs.length ? median(values) : null,
          verdict: judgePairedRatios(ratios(a, runs, metric, 9), margin, 9) };
      }),
    };
  });

  const report = {
    case: values.case, backend, revision, baselineRevision, harnessRevision: git('rev-parse', 'HEAD'),
    harnessDirty: Boolean(git('status', '--porcelain', '--', fixture.page, 'bench/render2d/features.ts')),
    hash, chrome, hardware, glRenderer, pixi, strict, stopped, platform: platform(), os: release(), arch: arch(), cpu: cpus()[0]?.model, reps, powerLimit: maxPower,
    warmedFirstFrame: a.length === reps && a.every(sample => sample.firstDrawMs <= sample.cpuP99Ms), comparison, samples: Object.fromEntries(samples),
  };
  const printed = JSON.stringify(report, null, 2) + '\n';
  await writeComparisonJson(out, printed);
  process.stdout.write(printed);
  if (stopped) process.exitCode = 1;
} finally {
  await rm(stage, { recursive: true, force: true });
}
