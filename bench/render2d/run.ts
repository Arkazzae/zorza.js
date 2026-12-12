import { h3HardwareMatches, readH3ReleaseHost, releaseHostMatches } from '../../tools/bench/release-070-host.ts';
import { acquireTimingLock } from '../../tools/bench/timing-lock.ts';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { arch, cpus, platform, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { comparisonOutput, writeComparisonJson } from '../../tools/bench/paths.ts';
import { build } from '../../tools/build.ts';
import { decodePng } from '../../tools/bench/png.ts';
import { readTimingHealth, timingHealthReasons, waitForQuietTiming } from '../../tools/bench/browser-gate-health.ts';
import { powerLimits, type LaunchMachine } from '../../tools/bench/machine.ts';
import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from '../../tools/bench/gate.ts';

import { checkStockRevisions, compareStock, STOCK_SIZES as sizes, stockLaunchOrder, stockModes } from '../../tools/bench/stock-2d.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
type Scene = keyof typeof sizes;
type Mode = 'canvas2d' | 'zorza-a' | 'zorza-b' | 'zorza-c' | 'zorza-d' | 'region' | 'pixi' | 'tag';
type Backend = 'webgpu' | 'webgl2';
const backends: Backend[] = ['webgpu', 'webgl2'];
type Timing = { mean: number; median: number; p95: number; p99: number; count: number };
type FrameStats = {
  cpu: Timing; frameMs: Timing; gpuPassMs: Timing | null; initMs: number; firstFrameMs: number;
  cpuUploadMs: Timing | null; cpuDrawMs: Timing | null;
  observedBackend: string; glRenderer: string | null; targetBytes: number | null;
  updates: number; drawCalls: number | null; uploadBytes: number; instanceBytes: number | null;
  gpuErrors: number; lateCompiles: number; fallbackAdapter: boolean;
};
type Launch = { chrome: { version: string; flags: string[] }; adapter: { vendor: string; architecture: string; description: string; fallback: boolean } | null; stats: FrameStats; machine?: LaunchMachine };

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const { values } = parseArgs({
  options: {
    reps: { type: 'string', default: '9' },
    'quiet-wait': { type: 'string', default: '300' },
    backends: { type: 'string', default: backends.join(',') },
    'engine-root': { type: 'string' },
    'baseline-root': { type: 'string' },
    'no-pixi': { type: 'boolean', default: false },
    mode: { type: 'string' },
    'allow-busy': { type: 'boolean', default: false },
    'profile-upload': { type: 'boolean', default: false },
    cases: { type: 'string', default: Object.keys(sizes).join(',') },
    timestamps: { type: 'boolean', default: false },
    name: { type: 'string' }, out: { type: 'string' }, shots: { type: 'string' },
  },
});
const output = comparisonOutput(join(root, 'bench'), 'render2d', values);
const reps = Number(values.reps);
if (!Number.isInteger(reps) || reps < 1 || reps > 31) throw new Error('--reps must be an integer from 1 to 31.');
const names = values.cases.split(',');
if (names.some(name => !Object.hasOwn(sizes, name)) || new Set(names).size !== names.length) {
  throw new Error(`--cases takes a comma-separated selection of ${Object.keys(sizes).join(', ')}.`);
}

const selectedBackends = values.backends.split(',') as Backend[];
if (selectedBackends.some(backend => !backends.includes(backend)) || new Set(selectedBackends).size !== selectedBackends.length) {
  throw new Error('--backends takes webgpu, webgl2 or both.');
}
const strict = reps === 9 && !values['allow-busy'], quietWait = Number(values['quiet-wait']);
if (!Number.isFinite(quietWait) || quietWait < 0) throw new Error('--quiet-wait must be a nonnegative number of seconds');
const engineRoot = resolve(values['engine-root'] ?? root);
const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout?.trim();
if (strict) acquireTimingLock();
const releaseHost = strict ? readH3ReleaseHost() : undefined;
const releaseMachine = releaseHostMatches(platform(), cpus()[0]?.model, releaseHost);
const h3Cards = releaseHost?.cards.map(card => card.index);
const baselineRoot = values['baseline-root'] === undefined ? undefined : resolve(values['baseline-root']);
let pairedBuild: { revision: string; baselineRevision: string; candidateSha256: string; tagSha256: string; harnessSha256: string } | undefined;
function pinnedInputs() {
  const revision = git(engineRoot, 'rev-parse', 'HEAD'), baselineRevision = git(baselineRoot!, 'rev-parse', 'HEAD');
  checkStockRevisions(revision, baselineRevision);
  for (const dir of new Set([root, engineRoot, baselineRoot!])) {
    if (git(dir, 'status', '--porcelain') !== '') throw new Error(`Stock comparison requires a clean checkout: ${dir}`);
  }
  return { revision, baselineRevision };
}
function stagedHash(dir: string, paths: string[]): string {
  const hash = createHash('sha256');
  for (const base of paths) {
    const path = join(dir, base);
    const files = readdirSync(path, { recursive: true, withFileTypes: true })
      .filter(file => file.isFile()).map(file => join(file.parentPath, file.name)).sort();
    for (const file of files) hash.update(file.slice(dir.length)).update('\0').update(createHash('sha256').update(readFileSync(file)).digest());
  }
  return hash.digest('hex');
}
const serveMode = values.mode ?? (values['no-pixi'] ? 'opaque' : 'plain');
if (!['opaque', 'plain', 'origin'].includes(serveMode)) throw new Error('--mode takes opaque, plain or origin.');
if (!values['no-pixi'] && serveMode !== 'plain') throw new Error('PixiJS requires --mode plain. Use --no-pixi for iframe modes.');

async function launch(stage: string, scene: Scene, backend: Backend, mode: Mode, timestamps = false, profile = false) {
  if (strict) await waitForQuietTiming(`${scene}/${backend}/${mode}`, quietWait, h3Cards);
  const preLaunchPowerLimit = powerLimits();
  const params = new URLSearchParams({ case: scene, backend, mode: mode === 'tag' || mode.startsWith('zorza-') ? 'zorza' : mode });
  if (profile) params.set('profile', '1');
  if (timestamps) params.set('gpu', '1');
  const screenshot = join(stage, 'frame.png');
  const result = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', stage,
    '--page', 'bench/render2d/index.html', '--mode', serveMode, '--size', sizes[scene], '--frames', '2',
    '--url-params', params.toString(), '--out', screenshot, ...(strict ? ['--timing-health'] : [])], { encoding: 'utf8', timeout: 90_000 });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || result.error?.message || 'Chrome benchmark failed.');
  const { chrome, adapter, stats, machine } = JSON.parse(result.stdout) as Launch;
  if (releaseHost && !h3HardwareMatches(mode === 'canvas2d' ? 'canvas2d' : backend, adapter, stats.glRenderer)) {
    throw new Error(`${scene}/${mode} did not use the h3 Radeon R9700 Vulkan profile.`);
  }
  if (stats.observedBackend !== (mode === 'canvas2d' ? 'canvas2d' : backend)) {
    throw new Error(`${scene}/${mode} started ${stats.observedBackend}, expected ${backend}.`);
  }
  if (mode !== 'canvas2d' && backend === 'webgpu' && (!adapter || adapter.fallback || stats.fallbackAdapter)) {
    throw new Error(`${scene}/${mode} did not use a hardware WebGPU adapter.`);
  }
  if (mode !== 'canvas2d' && backend === 'webgl2'
    && (!stats.glRenderer || /swiftshader|llvmpipe|software/i.test(stats.glRenderer))) {
    throw new Error(`${scene}/${mode} did not use a hardware WebGL 2 renderer.`);
  }
  if (stats.gpuErrors || stats.lateCompiles) throw new Error(`${scene}/${mode} reported GPU errors or late compiles.`);
  if (timestamps && !stats.gpuPassMs) throw new Error(`${scene}/${mode} returned no GPU timestamps.`);
  const { width, height, rgb } = decodePng(await readFile(screenshot));
  if (`${width}x${height}` !== sizes[scene]) throw new Error(`Unexpected screenshot size for ${scene}/${mode}.`);
  if (!rgb.some((value, i) => i % 3 === 0 && value === 201)) {
    throw new Error(`${scene}/${mode} did not capture the fixture palette.`);
  }
  if (mode !== 'canvas2d' && mode !== 'pixi' && stats.drawCalls !== 1) throw new Error(`${scene}/${mode} should draw one batch.`);
  const pixelHash = createHash('sha256').update(rgb).digest('hex');
  const health = readTimingHealth(machine, preLaunchPowerLimit);
  const powerLimit = health.power;
  const dirtyReasons = strict ? timingHealthReasons(health, platform(), h3Cards) : powerLimit === null ? [] : [powerLimit];
  return { chrome, adapter, pixelHash, powerLimit, machine, dirtyReasons, ...stats };
}

type Sample = Awaited<ReturnType<typeof launch>>;
function ratios(reference: Sample[], candidate: Sample[], count = reference.length): number[] {
  return reference.slice(0, count).map((sample, i) => pairedRatio(sample.cpu.mean, candidate[i].cpu.mean) ?? NaN);
}

const stage = await mkdtemp(join(tmpdir(), 'zorza-render2d-'));
try {
  const pins = baselineRoot && pinnedInputs();
  await build({ root: engineRoot, outDir: stage, dirs: ['src', 'shaders'] });
  const harnessStage = join(stage, 'harness');
  await build({ root, outDir: harnessStage, dirs: ['bench/render2d'] });
  await rename(join(harnessStage, 'bench'), join(stage, 'bench'));
  let pixi: string | null = null;
  if (!values['no-pixi']) {
    const packageDir = join(root, 'bench/.vendor/node_modules/pixi.js');
    try {
      pixi = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8')).version;
      await copyFile(join(packageDir, 'dist/pixi.min.mjs'), join(stage, 'bench/render2d/pixi.min.mjs'));
    } catch (error) {
      throw new Error('PixiJS is missing. Run sh bench/fetch-vendors.sh.', { cause: error });
    }
  }

  const tagStage = join(stage, 'tag');
  if (pins) {
    await build({ root: baselineRoot!, outDir: tagStage, dirs: ['src', 'shaders'] });
    await cp(join(stage, 'bench'), join(tagStage, 'bench'), { recursive: true });
    const harnessSha256 = stagedHash(stage, ['bench']);
    if (harnessSha256 !== stagedHash(tagStage, ['bench'])) throw new Error('Stock fixture build differs between trees.');
    pairedBuild = { ...pins, candidateSha256: stagedHash(stage, ['src', 'shaders']),
      tagSha256: stagedHash(tagStage, ['src', 'shaders']), harnessSha256 };
  }

  const scenes = [];
  let browserKey: string | undefined, browserFlags: string | undefined;
  const hardware = new Map<Backend, string>();
  for (const scene of names as Scene[]) {
    for (const backend of selectedBackends) {
      const modes = stockModes(scene, pixi !== null, pairedBuild !== undefined);
      const samples = new Map(modes.map(mode => [mode, [] as Sample[]]));
      let pixelHash: string | undefined;
      async function checkedLaunch(mode: Mode, timestamps = false, profile = false): Promise<Sample> {
        const launchStage = mode === 'tag' ? tagStage : stage;
        let sample = await launch(launchStage, scene, backend, mode, timestamps, profile);
        if (strict) {
          for (let retry = 0; sample.dirtyReasons.length; retry++) {
            const reason = `${scene}/${backend}/${mode}: ${sample.dirtyReasons.join('; ')}`;
            if (retry >= 2) throw new Error(`Timing launch stayed dirty: ${reason}`);
            process.stderr.write(`Retrying dirty launch ${reason}\n`);
            sample = await launch(launchStage, scene, backend, mode, timestamps, profile);
          }
        }
        if (!pixelHash && values.shots) {
          const directory = resolve(values.shots);
          await mkdir(directory, { recursive: true });
          await copyFile(join(launchStage, 'frame.png'), join(directory, `${scene}-${backend}.png`));
        }
        pixelHash ??= sample.pixelHash;
        if (sample.pixelHash !== pixelHash) throw new Error(`${scene}/${backend}/${mode} screenshot differs from the reference.`);
        browserKey ??= sample.chrome.version;
        const flags = JSON.stringify(sample.chrome.flags);
        browserFlags ??= flags;
        if (sample.chrome.version !== browserKey || flags !== browserFlags) throw new Error('Chrome version or flags changed during comparison.');
        if (mode !== 'canvas2d') {
          const key = backend === 'webgpu' ? JSON.stringify(sample.adapter) : sample.glRenderer!;
          if (hardware.has(backend) && key !== hardware.get(backend)) throw new Error(`${backend} adapter changed during comparison.`);
          hardware.set(backend, key);
        }
        return sample;
      }
      const launchGroups = [];
      for (let rep = 0; rep < reps; rep++) {
        const order = stockLaunchOrder(modes, rep, pairedBuild !== undefined);
        for (const mode of order) samples.get(mode)!.push(await checkedLaunch(mode));
        launchGroups.push(order);
      }
      const a = samples.get('zorza-a')!, b = samples.get('zorza-b')!, c = samples.get('zorza-c')!, d = samples.get('zorza-d')!;
      const calibrationRatios = ratios(a, b, 5);
      const measuredMargin = noiseMargin(calibrationRatios);
      const validation = judgePairedRatios(ratios(c, d, 5), measuredMargin, 5);
      const replay = judgePairedRatios(ratios(c, d), validatedControlMargin(measuredMargin, validation), 9);
      const powerLimitsSeen = [...new Set([...samples.values()].flat()
        .map(sample => sample.powerLimit).filter(limit => limit !== null))];
      const margin = strict && powerLimitsSeen.length === 0 ? validatedControlMargin(measuredMargin, replay) : null;
      const rows = [...samples].map(([mode, runs]) => ({
        mode, cpuMeanMs: median(runs.map(run => run.cpu.mean)), frameP95Ms: median(runs.map(run => run.frameMs.p95)),
        frameP99Ms: median(runs.map(run => run.frameMs.p99)), firstDrawMs: median(runs.map(run => run.initMs)),
        firstFrameMs: median(runs.map(run => run.firstFrameMs)),
        warmedCpuP99Ms: median(runs.map(run => run.cpu.p99)),
        uploadBytes: runs[0].uploadBytes, instanceBytes: runs[0].instanceBytes, targetBytes: runs[0].targetBytes,
        cpuGate: mode === 'canvas2d' || mode === 'pixi'
          ? judgePairedRatios(ratios(a, runs), margin, 9) : null,
        runs,
      }));
      const gpu = [];
      if (values.timestamps && backend === 'webgpu') {
        for (const mode of modes.filter(mode => mode === 'zorza-a' || mode === 'region' || mode === 'tag')) {
          gpu.push({ mode, ...await checkedLaunch(mode, true) });
        }
      }
      const uploadProfile = [];
      if (values['profile-upload'] && (scene.startsWith('surface') || scene === 'patch896')) {
        for (const mode of modes.filter(mode => ['canvas2d', 'zorza-a', 'region', 'pixi', 'tag'].includes(mode))) {
          uploadProfile.push({ mode, ...await checkedLaunch(mode, false, true) });
        }
      }
      scenes.push({ scene, backend, pixelHash, rows, gpu, uploadProfile,
        ...(pairedBuild ? { launchGroups, stockComparison: compareStock(samples, reps, strict && releaseMachine && powerLimitsSeen.length === 0) } : {}),
        cpuCalibration: { measuredMargin, margin, validation, replay, powerLimitsSeen },
        referenceToZorza: median(ratios(a, samples.get('canvas2d')!)),
        maxAaDifference: Math.max(...a.map((sample, i) => Math.abs(sample.cpu.mean - b[i].cpu.mean))),
      });
      process.stderr.write(`Captured ${scene}/${backend} (${reps} repetitions)\n`);
    }
  }
  if (pairedBuild) {
    const latest = pinnedInputs();
    if (latest.revision !== pairedBuild.revision || latest.baselineRevision !== pairedBuild.baselineRevision) {
      throw new Error('Stock comparison checkouts changed during collection.');
    }
  }
  const report = {
    aaProtocol: 'independent-cd',
    releaseMachine, releaseHost,
    ...(pairedBuild ? { pairedBuild } : {}),
    revision: git(engineRoot, 'rev-parse', 'HEAD'), dirty: Boolean(git(engineRoot, 'status', '--porcelain')),
    harnessRevision: git(root, 'rev-parse', 'HEAD'), harnessDirty: Boolean(git(root, 'status', '--porcelain', '--', 'bench/render2d')),
    platform: platform(), osRelease: release(), architecture: arch(), cpu: cpus()[0]?.model, chrome: browserKey, serveMode, pixi, reps, strict, scenes,
  };
  const json = JSON.stringify(report, null, 2) + '\n';
  await writeComparisonJson(output, json);
  process.stdout.write(json);
} finally {
  await rm(stage, { recursive: true, force: true });
}
