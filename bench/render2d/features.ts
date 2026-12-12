import { isolatedClockSample } from '../../tools/bench/isolated-clock.ts';
import { h3HardwareMatches, readH3ReleaseHost, releaseHostMatches, type H3ReleaseHost } from '../../tools/bench/release-070-host.ts';
import { acquireTimingLock } from '../../tools/bench/timing-lock.ts';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { arch, cpus, platform, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from '../../tools/bench/gate.ts';
import { acceptedTimingHealth, cleanTimingLaunchWhenQuiet, readTimingHealth, type TimingHealth } from '../../tools/bench/browser-gate-health.ts';
import { powerLimits, type LaunchMachine } from '../../tools/bench/machine.ts';
import { comparisonOutput, writeComparisonJson } from '../../tools/bench/paths.ts';
import { build } from '../../tools/build.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
type Backend = 'webgpu' | 'webgl2';
type Metric = 'cpuP99Ms' | 'cpuMeanMs' | 'firstDrawMs' | 'firstFrameMs' | 'frameP99Ms' | 'captureMs' | 'captureSurroundingP99Ms' | 'gpuMs';
interface Timing {
  mode: string;
  backend: string;
  hash: string;
  captures?: number[];
  captureFrameIntervals?: readonly (readonly number[])[];
  captureSurroundingP99Ms?: number;
  cpuMeanMs: number;
  firstDrawMs: number;
  firstFrameMs: number;
  cpuP99Ms: number;
  frameP99Ms: number;
  gpuMs?: number;
  gpuSamples?: number;
  drawCalls?: number;
  uploadBytes?: number;
  lumaGain?: number;
  targetBytes?: number;
  glRenderer?: string | null;
}
type Run = Timing & { captureMs?: number; health: TimingHealth; clock?: unknown; cpuSamplesMs?: number[]; frameIntervalsMs?: number[] };
interface Fixture {
  page: string; stats: string; native: string; alternatives: string[]; width: number; height: number; metrics: Metric[];
  match?: 'probes' | 'luma';
  noRegression?: boolean;
}
const workload = 'bench/render2d/workloads';
const cpuMetrics: Metric[] = ['cpuMeanMs', 'frameP99Ms', 'firstFrameMs'];
const blendMetrics: Metric[] = ['cpuMeanMs', 'cpuP99Ms', 'frameP99Ms', 'firstFrameMs'];
const gpuMetrics: Metric[] = ['gpuMs', 'cpuMeanMs', 'frameP99Ms', 'firstFrameMs'];
const fixtures: Record<string, Fixture> = {
  chunks: { page: workload, stats: 'workload', native: 'chunks', alternatives: ['full', 'canvas2d'],
    width: 896, height: 504, metrics: cpuMetrics },
  'chunks-patch': { page: workload, stats: 'workload', native: 'chunks', alternatives: ['full', 'canvas2d'],
    width: 896, height: 504, metrics: cpuMetrics },
  'shapes-debug': { page: workload, stats: 'workload', native: 'engine', alternatives: ['retained060', 'pixi', 'canvas2d'],
    width: 896, height: 504, metrics: cpuMetrics },
  'shapes-flow': { page: workload, stats: 'workload', native: 'engine', alternatives: ['retained060', 'pixi', 'canvas2d'],
    width: 448, height: 252, metrics: cpuMetrics, match: 'probes' },
  'blend-alpha1000': { page: workload, stats: 'workload', native: 'alpha', alternatives: ['alpha060'],
    width: 896, height: 504, metrics: blendMetrics, noRegression: true },
  'blend-alpha10000': { page: workload, stats: 'workload', native: 'alpha', alternatives: ['alpha060'],
    width: 896, height: 504, metrics: blendMetrics, noRegression: true },
  'blend-mixed1000': { page: workload, stats: 'workload', native: 'mixed', alternatives: ['alphalayers'],
    width: 896, height: 504, metrics: blendMetrics, match: 'probes', noRegression: true },
  'blend-mixed10000': { page: workload, stats: 'workload', native: 'mixed', alternatives: ['alphalayers'],
    width: 896, height: 504, metrics: blendMetrics, match: 'probes', noRegression: true },
  bloom448: { page: workload, stats: 'workload', native: 'engine', alternatives: ['pixi'],
    width: 448, height: 252, metrics: gpuMetrics, match: 'luma' },
  bloom896: { page: workload, stats: 'workload', native: 'engine', alternatives: ['pixi'],
    width: 896, height: 504, metrics: gpuMetrics, match: 'luma' },
  cameras: { page: 'examples/2d-check', stats: 'cameraTiming', native: 'engine', alternatives: ['canvas2d'],
    width: 391, height: 739, metrics: ['cpuMeanMs', 'frameP99Ms', 'firstFrameMs'] },
  hooks: { page: 'bench/render2d/sprite-hook', stats: 'hookTiming', native: 'engine', alternatives: ['pixi', 'canvas2d'],
    width: 896, height: 504, metrics: ['cpuMeanMs', 'gpuMs', 'frameP99Ms', 'firstFrameMs'] },
  targets: { page: 'examples/2d-target-check', stats: 'targetTiming', native: 'engine', alternatives: ['pixi', 'canvas2d'],
    width: 448, height: 252, metrics: ['cpuMeanMs', 'captureMs', 'captureSurroundingP99Ms', 'frameP99Ms', 'firstFrameMs'] },
  data448: { page: 'examples/2d-data-check', stats: 'dataTiming', native: 'map', alternatives: ['rgba060', 'pixi', 'canvas2d'],
    width: 448, height: 252, metrics: ['cpuMeanMs', 'frameP99Ms', 'firstFrameMs'] },
  data896: { page: 'examples/2d-data-check', stats: 'dataTiming', native: 'map', alternatives: ['rgba060', 'pixi', 'canvas2d'],
    width: 896, height: 504, metrics: ['cpuMeanMs', 'frameP99Ms', 'firstFrameMs'] },
};
const { values } = parseArgs({ options: {
  'isolated-clock': { type: 'boolean' },
  case: { type: 'string', default: 'targets' }, backend: { type: 'string', default: 'webgpu' },
  reps: { type: 'string', default: '9' }, ref: { type: 'string', default: 'HEAD' },
  'quiet-wait': { type: 'string', default: '300' }, resume: { type: 'string' }, diagnostic: { type: 'boolean' }, name: { type: 'string' }, out: { type: 'string' },
} });
if (!Object.hasOwn(fixtures, values.case)) throw new Error(`--case must be one of ${Object.keys(fixtures).join(', ')}`);
if (values.backend !== 'webgpu' && values.backend !== 'webgl2') throw new Error('--backend must be webgpu or webgl2');
const clockProtocol = values['isolated-clock'] ? 'isolated-v1' : undefined;
if (clockProtocol && !values.case.startsWith('blend-')) throw new Error('--isolated-clock currently supports the blend workloads');
const fixture = fixtures[values.case], backend: Backend = values.backend, reps = Number(values.reps);
if (!Number.isInteger(reps) || reps < 1 || reps > 9) throw new Error('--reps must be an integer from 1 to 9');
const strict = values.diagnostic !== true, quietWait = Number(values['quiet-wait']);
if (!Number.isFinite(quietWait) || quietWait < 0) throw new Error('--quiet-wait must be a nonnegative number of seconds');
const releaseHost = strict ? readH3ReleaseHost() : undefined;
const h3Cards = releaseHost?.cards.map(card => card.index);
if (strict) acquireTimingLock();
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
  stats: Record<string, Timing | string>; error: string | null; clock?: unknown; machine?: LaunchMachine;
};

interface EarlierAttempt {
  stopped: string;
  completeGroups: number;
  incompleteGroup: Record<string, Run[]>;
}

interface PartialReport {
  clockProtocol?: string;
  case: string;
  backend: Backend;
  revision: string;
  harnessRevision: string;
  harnessDirty: boolean;
  pixi: string | null;
  pixiFilters?: string | null;
  pixiSha256?: string | null;
  baselineRevision?: string;
  platform: string;
  os: string;
  arch: string;
  cpu: string;
  strict: boolean;
  reps: number;
  stopped: string;
  hash?: string;
  nativeGain?: number;
  chrome?: Shot['chrome'];
  hardware?: Shot['adapter'];
  glRenderer?: string | null;
  match: string;
  powerLimit: string | null;
  aaProtocol?: string;
  releaseHost?: H3ReleaseHost;
  samples: Record<string, Run[]>;
  earlierAttempts?: EarlierAttempt[];
}


try {
  const engine = join(stage, 'engine'), built = join(stage, 'dist');
  const revision = await stageRef(values.ref, engine);
  const harnessRevision = git('rev-parse', 'HEAD');
  const harnessDirty = Boolean(git('status', '--porcelain', '--', fixture.page, 'examples/lifecycle', 'bench/harness',
    'bench/render2d/features.ts', 'tools/build.ts', 'tools/chrome.ts', 'tools/chrome-xvfb.sh', 'tools/shot.ts', 'tools/bench/browser-gate-health.ts',
    'tools/bench/machine.ts'));
  const runnerSha256 = createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).digest('hex');
  await build({ root: engine, outDir: built, dirs: ['src', 'shaders'] });
  const fixturesStage = join(stage, 'harness');
  const dirs = [fixture.page, 'examples/lifecycle',
    ...(values.case === 'hooks' || fixture.page === workload ? ['bench/harness'] : [])];
  await build({ root, outDir: fixturesStage, dirs });
  for (const dir of dirs) await cp(join(fixturesStage, dir), join(built, dir), { recursive: true });
  const targetFixture = join(built, fixture.page);
  const vendor = join(root, 'bench/.vendor');
  let pixi: string | null = null, pixiFilters: string | null = null, pixiSha256: string | null = null;
  if (fixture.alternatives.includes('pixi')) {
    const pixiDir = join(vendor, 'node_modules/pixi.js');
    pixi = JSON.parse(await readFile(join(pixiDir, 'package.json'), 'utf8')).version;
    const pixiFile = join(pixiDir, 'dist/pixi.min.mjs');
    pixiSha256 = createHash('sha256').update(await readFile(pixiFile)).digest('hex');
    if (fixture.match === 'luma') {
      pixiFilters = JSON.parse(await readFile(join(vendor, 'node_modules/pixi-filters/package.json'), 'utf8')).version;
      const result = spawnSync(join(vendor, 'node_modules/.bin/esbuild'), [
        '--bundle', '--minify', '--platform=browser', '--format=esm', `--outfile=${join(targetFixture, 'pixi-bloom.mjs')}`,
      ], { cwd: vendor, encoding: 'utf8', input: "export * from 'pixi.js'; export { AdvancedBloomFilter } from 'pixi-filters/advanced-bloom';" });
      if (result.status !== 0) throw new Error(result.stderr || result.error?.message || 'Could not bundle PixiJS bloom');
    } else await copyFile(pixiFile, join(targetFixture, 'pixi.min.mjs'));
  }
  let baselineRevision: string | undefined;
  if (fixture.alternatives.includes('rgba060') || fixture.alternatives.includes('retained060') || fixture.alternatives.includes('alpha060')) {
    const baseline = join(stage, 'baseline');
    baselineRevision = await stageRef('v0.6.0', baseline);
    await build({ root: baseline, outDir: join(targetFixture, 'v060'), dirs: ['src', 'shaders'] });
  }
  const variants = ['a', 'b', 'c', 'd', ...fixture.alternatives];
  const samples = new Map(variants.map(variant => [variant, [] as Run[]]));
  let hash: string | undefined, chrome: Shot['chrome'] | undefined, hardware: Shot['adapter'] | undefined;
  let maxPower: string | null = null, glRenderer: string | null = null;
  let stopped: string | null = null, nativeGain: number | undefined;
  const earlierAttempts: EarlierAttempt[] = [];
  let startGroup = 0;
  if (values.resume !== undefined) {
    const earlier = JSON.parse(await readFile(resolve(values.resume), 'utf8')) as PartialReport;
    if (earlier.clockProtocol !== clockProtocol || JSON.stringify(earlier.releaseHost) !== JSON.stringify(releaseHost) || earlier.aaProtocol !== 'independent-cd' || !strict || !earlier.strict || earlier.powerLimit !== null || earlier.reps !== reps || earlier.case !== values.case ||
      earlier.backend !== backend || earlier.revision !== revision || earlier.harnessRevision !== harnessRevision || earlier.harnessDirty || harnessDirty ||
      earlier.pixi !== pixi || (earlier.pixiFilters ?? null) !== pixiFilters || earlier.baselineRevision !== baselineRevision ||
      (earlier.pixiSha256 !== undefined && earlier.pixiSha256 !== pixiSha256) ||
      earlier.platform !== platform() || earlier.os !== release() || earlier.arch !== arch() || earlier.cpu !== cpus()[0]?.model ||
      (earlier.match ?? 'exact') !== (fixture.match ?? 'exact') || !/Timing launch stayed dirty|machine did not become quiet/.test(earlier.stopped) ||
      Object.keys(earlier.samples).length !== variants.length) {
      throw new Error('Resume requires the same clean, pinned feature experiment stopped by machine health');
    }
    startGroup = Math.min(...variants.map(variant => earlier.samples[variant]?.length ?? -1));
    if (startGroup < 0 || startGroup >= reps) throw new Error('Resume requires an incomplete strict run');
    const incompleteGroup: Record<string, Run[]> = {};
    let incompleteEnded = false;
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[(i + startGroup) % variants.length], runs = earlier.samples[variant];
      const mode = variant.length === 1 ? fixture.native : variant;
      if (runs.length > startGroup + 1 || runs.some(run => run.mode !== mode || !acceptedTimingHealth(run.health) || (clockProtocol !== undefined && !isolatedClockSample(run)))) {
        throw new Error(`The prior run contains invalid ${variant} samples`);
      }
      if (runs.length > startGroup) {
        if (incompleteEnded) throw new Error('Prior samples do not form the scheduled group order');
        incompleteGroup[variant] = runs.slice(startGroup);
      } else {
        incompleteEnded = true;
      }
      samples.set(variant, runs.slice(0, startGroup));
    }
    earlierAttempts.push(...(earlier.earlierAttempts ?? []), { stopped: earlier.stopped, completeGroups: startGroup, incompleteGroup });
    hash = earlier.hash;
    chrome = earlier.chrome;
    hardware = earlier.hardware;
    glRenderer = earlier.glRenderer ?? null;
    nativeGain = earlier.nativeGain;
    process.stderr.write(`Resuming ${values.case}/${backend} with ${startGroup}/${reps} accepted groups\n`);
  }
  try {
    for (let rep = startGroup; rep < reps; rep++) {
      for (let i = 0; i < variants.length; i++) {
        const variant = variants[(i + rep) % variants.length], mode = variant.length === 1 ? fixture.native : variant;
        const sample = await cleanTimingLaunchWhenQuiet(`${values.case}/${backend}/${variant}`, strict, () => {
          const before = powerLimits();
          const p = new URLSearchParams({
            backend, timings: mode, fixture: values.case, width: String(fixture.width), height: String(fixture.height),
          });
          if (fixture.match === 'luma' && mode === 'pixi' && nativeGain !== undefined) p.set('match', String(nativeGain));
          if (clockProtocol) p.set('isolated-clock', '');
          const result = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', built,
            '--page', `${fixture.page}/index.html`, '--mode', 'plain',
            '--size', `${fixture.width}x${fixture.height}`, '--frames', '1',
            '--out', join(stage, 'sample.png'), '--url-params', p.toString(), ...(strict ? ['--timing-health'] : []), ...(clockProtocol ? ['--isolated-clock'] : [])],
            { encoding: 'utf8', timeout: 90_000 });
          if (result.status !== 0) throw new Error(result.stderr || result.stdout || result.error?.message || 'Chrome benchmark failed');
          const report = JSON.parse(result.stdout) as Shot;
          const raw = report.stats[fixture.stats];
          const timing = typeof raw === 'string' ? JSON.parse(raw) as Timing : raw;
          if (releaseHost && !h3HardwareMatches(mode === 'canvas2d' ? 'canvas2d' : backend, report.adapter, timing?.glRenderer)) {
            throw new Error(`${variant} did not use the h3 Radeon R9700 Vulkan profile`);
          }
          if (!timing || timing.backend !== (mode === 'canvas2d' ? 'canvas2d' : backend)) throw new Error(`Unexpected backend for ${variant}`);
          if (mode !== 'canvas2d' && backend === 'webgpu' && (!report.adapter || report.adapter.fallback)) {
            throw new Error('Expected hardware WebGPU');
          }
          if (mode !== 'canvas2d' && backend === 'webgl2') {
            if (!timing.glRenderer || /swiftshader|llvmpipe|software/i.test(timing.glRenderer)) throw new Error('Expected hardware WebGL 2');
            glRenderer ??= timing.glRenderer;
            if (glRenderer !== timing.glRenderer) throw new Error('WebGL renderer changed during comparison');
          }
          if (fixture.match === 'luma') {
            if (timing.lumaGain === undefined || !Number.isFinite(timing.lumaGain) || timing.lumaGain <= 0 ||
              timing.targetBytes === undefined || !Number.isSafeInteger(timing.targetBytes) || timing.targetBytes <= 0 ||
              timing.gpuSamples !== 24 || timing.gpuMs === undefined || !Number.isFinite(timing.gpuMs) || timing.gpuMs <= 0) {
              throw new Error(`Missing luma, target bytes or 24 GPU timestamps in ${variant}`);
            }
            if (mode === fixture.native) nativeGain ??= timing.lumaGain;
            if (nativeGain === undefined || Math.abs(timing.lumaGain - nativeGain) > Math.max(0.5, nativeGain * 0.05)) {
              throw new Error(`Measured luma gain differs in ${variant}`);
            }
          } else if (fixture.match !== 'probes' || mode === fixture.native) {
            hash ??= timing.hash;
            if (hash !== timing.hash) throw new Error(`Matched-output fixture differs in ${variant}`);
          }
          chrome ??= report.chrome;
          if (JSON.stringify(chrome) !== JSON.stringify(report.chrome)) throw new Error('Chrome version or flags changed during comparison');
          if (mode !== 'canvas2d') {
            hardware ??= report.adapter;
            if (JSON.stringify(hardware) !== JSON.stringify(report.adapter)) throw new Error('Adapter changed during comparison');
          }
          if (clockProtocol && !isolatedClockSample({ ...timing, clock: report.clock })) throw new Error('Incomplete isolated timing sample');
          return { ...timing, clock: report.clock, health: readTimingHealth(report.machine, before), browserAdapter: releaseHost ? report.adapter : undefined,
            captureMs: timing.captures?.length ? median(timing.captures) : undefined,
            captureSurroundingP99Ms: timing.captureFrameIntervals ? Math.max(...timing.captureFrameIntervals.flat()) : undefined };
        }, quietWait, h3Cards);
        maxPower ??= sample.health.power;
        samples.get(variant)!.push(sample);
      }
      process.stderr.write(`${values.case}/${backend}: ${rep + 1}/${reps} ${strict ? 'clean' : 'diagnostic'} groups\n`);
    }
  } catch (error) {
    stopped = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Stopped ${values.case}/${backend}: ${stopped}\n`);
  }
  const a = samples.get('a')!, b = samples.get('b')!, c = samples.get('c')!, d = samples.get('d')!;
  const ratios = (as: readonly Run[], bs: readonly Run[], metric: Metric, count: number) =>
    as.slice(0, count).map((sample, i) => pairedRatio(sample[metric] ?? NaN, bs[i]?.[metric] ?? NaN) ?? NaN);
  const alphaBaseline = samples.get('alpha060');
  const alphaDrawParity = alphaBaseline ? {
    native: a.map(sample => sample.drawCalls),
    baseline: alphaBaseline.map(sample => sample.drawCalls),
    matched: a.length === reps && alphaBaseline.length === reps &&
      a.every((sample, i) => Number.isSafeInteger(sample.drawCalls) && sample.drawCalls === alphaBaseline[i].drawCalls),
  } : undefined;
  const comparison = fixture.metrics.map(metric => {
    const noise = noiseMargin(ratios(a, b, metric, 5));
    const validation = judgePairedRatios(ratios(c, d, metric, 5), noise, 5);
    const validated = validatedControlMargin(noise, validation);
    const replay = judgePairedRatios(ratios(c, d, metric, 9), validated, 9);
    const margin = strict && !harnessDirty && values.case !== 'chunks-patch' && maxPower === null ? validatedControlMargin(validated, replay) : null;
    return {
      metric, noise, validation, replay, margin,
      variants: variants.map(variant => {
        const runs = samples.get(variant)!;
        const values = runs.flatMap(run => run[metric] ?? []);
        const verdict = judgePairedRatios(ratios(a, runs, metric, 9), margin, 9);
        const nonRegression = fixture.noRegression && margin !== null && verdict.medianRatio !== null
          ? alphaDrawParity?.matched !== false && Number(verdict.medianRatio) >= 1 / (1 + margin) : undefined;
        return { variant, median: runs.length && values.length === runs.length ? median(values) : null, verdict, nonRegression };
      }),
    };
  });

  const report = {
    aaProtocol: 'independent-cd', clockProtocol,
    releaseMachine: releaseHostMatches(platform(), cpus()[0]?.model, releaseHost), releaseHost,
    diagnosticOnly: values.case === 'chunks-patch',
    case: values.case, backend, revision, baselineRevision, harnessRevision, harnessDirty, runnerSha256,
    hash, nativeGain, match: fixture.match ?? 'exact', chrome, hardware, glRenderer, pixi, pixiSha256, pixiFilters, strict, stopped, earlierAttempts, platform: platform(), os: release(), arch: arch(), cpu: cpus()[0]?.model, reps, powerLimit: maxPower,
    bloomTargetBytes: fixture.match === 'luma' ? {
      native: a.map(sample => sample.targetBytes),
      comparator: samples.get('pixi')!.map(sample => sample.targetBytes),
      noHigher: a.length === reps && samples.get('pixi')!.length === reps &&
        a.every((sample, i) => sample.targetBytes! <= samples.get('pixi')![i].targetBytes!),
    } : undefined,
    alphaDrawParity,
    warmedFirstFrame: a.length === reps && a.every(sample => sample.firstDrawMs <= sample.cpuP99Ms), comparison, samples: Object.fromEntries(samples),
  };
  const printed = JSON.stringify(report, null, 2) + '\n';
  await writeComparisonJson(out, printed);
  process.stdout.write(printed);
  if (stopped) process.exitCode = 1;
} finally {
  await rm(stage, { recursive: true, force: true });
}
