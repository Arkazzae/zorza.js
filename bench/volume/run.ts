import { acquireTimingLock } from '../../tools/bench/timing-lock.ts';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from '../../tools/build.ts';
import { cleanTimingLaunchWhenQuiet, parseQuietWait, readTimingHealth, requireMatchingBrowser, type TimingHealth } from '../../tools/bench/browser-gate-health.ts';
import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from '../../tools/bench/gate.ts';
import { powerLimits, type LaunchMachine } from '../../tools/bench/machine.ts';
import type { Extension } from './extensions.ts';
import { makeVolumeAssets } from './pack.ts';
import type { shadowError } from './shadow-quality.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { values } = parseArgs({ options: {
  case: { type: 'string', default: 'cloud1080' },
  backend: { type: 'string', default: 'webgpu' },
  tier: { type: 'string', default: 'medium' },
  reps: { type: 'string', default: '9' },
  slices: { type: 'string', default: '1,2,3,4,5,6,7,8,10,12,16,24,32,48,64,96,128' },
  out: { type: 'string', default: 'bench/results/volume-gate.json' },
  'pack-stream': { type: 'boolean' },
  diagnostic: { type: 'boolean' },
  'shadow-quality-only': { type: 'boolean' },
  'quiet-wait': { type: 'string' },
} });
const cases = { cloud1080: [1920, 1080], cloud1664: [2560, 1664], smoke: [1920, 1080],
  pack: [640, 360], lights4: [1920, 1080], lights16: [1920, 1080], lights64: [1920, 1080], shadows: [1920, 1080], glass: [1920, 1080], glasshouse: [1920, 1080] } as const;
const extension = /^(lights|shadows|glass)/.test(values.case) ? values.case as Extension : undefined;
const storage = values.case === 'pack';
if (values['pack-stream'] && !storage) throw new Error('--pack-stream requires --case pack');
const glass = Boolean(extension?.startsWith('glass'));
const lights = Boolean(extension?.startsWith('lights'));
const dimensions = cases[values.case as keyof typeof cases];
const shadowQualityOnly = Boolean(values['shadow-quality-only']);
const reps = Number(values.reps), strict = !values.diagnostic && !shadowQualityOnly;
const quietWait = parseQuietWait(values['quiet-wait']);
const counts = values.slices.split(',').map(Number).sort((a, b) => a - b);
if (!dimensions || !['webgpu', 'webgl2'].includes(values.backend) || !['low', 'medium', 'high', 'ultra'].includes(values.tier) ||
  !Number.isSafeInteger(reps) || (strict ? reps !== 9 : reps < 1) || !counts.every(n => Number.isSafeInteger(n) && n > 0 && n <= 192)) {
  throw new Error('Provide a supported volume case, backend and tier, and exactly nine repetitions for a strict gate');
}
if (extension === 'shadows' && values.tier === 'low') throw new Error('The low tier has no volume shadow maps');
if (lights && values.backend !== 'webgpu') throw new Error('The WebGL 2 volume backend uses the flat light list');
const comparison = storage ? 'png' : !extension ? 'slices' : lights ? 'flat' : glass ? 'fog' : 'unshadowed';
const backdropLane = !extension && !storage ? 'backdrop' : glass ? 'panes' : undefined;
const compareShadows = extension === 'shadows' && values.backend === 'webgpu';
if (shadowQualityOnly && !compareShadows) throw new Error('--shadow-quality-only requires WebGPU shadows');
let lanes = ['a', 'b', 'c', 'd', comparison, ...(backdropLane ? [backdropLane] : [])];
const [width, height] = dimensions;
const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
const dirty = Boolean(spawnSync('git', ['status', '--porcelain', '--', 'bench/volume', 'src', 'shaders'], { cwd: root, encoding: 'utf8' }).stdout.trim());
if (strict && dirty) throw new Error('Commit engine and volume harness changes before a strict gate');

if (strict) acquireTimingLock();

type ShadowError = ReturnType<typeof shadowError>;
type GodraysSettings = { scale: number; steps: number; falloff: number };
type GodraysMatch = ShadowError & { density: number; settings: GodraysSettings };
interface VolumeStats {
  rmse: number | null;
  densityRmse: number | null;
  silhouetteRmse: number | null;
  gpuMs: number | null;
  backend: string;
  densityBytesPerFrame: number;
  firstLateCompiles: number;
  firstFrameMs?: number;
  cappedSamples?: number;
  cappedP99FrameIntervalMs?: number;
  warmedCpuP99Ms?: number;
  glRenderer: string | null;
  clustered: number;
  loadMs?: number;
  payloadBytes?: number;
  densityHash?: string;
  rgba?: number[];
  comparison?: ShadowError;
  rows?: (ShadowError & { density: number })[];
  targetBytes?: number;
}
interface Shot {
  readonly stats: { volume: VolumeStats };
  readonly chrome: { version: string; flags: string[] };
  readonly adapter?: { vendor?: string; architecture?: string; fallback: boolean; description?: string };
  readonly machine?: LaunchMachine;
  readonly gpuErrors: { count: number };
  readonly health?: TimingHealth;
}

const stage = await mkdtemp(join(tmpdir(), 'zorza-volume-'));
const shots: Record<string, Shot[]> = Object.fromEntries(lanes.map(lane => [lane, []]));
interface ErrorMetrics { rmse: number; densityRmse: number; silhouetteRmse: number }
const calibration: (ErrorMetrics & { slices: number })[] = [];
let matched: ErrorMetrics & { slices: number } | undefined;
let nativeError: ErrorMetrics | undefined, stopped: string | undefined;
let assets: Awaited<ReturnType<typeof makeVolumeAssets>> | undefined, capture: string | undefined;
const godrays: { threeVersion?: string; chrome?: Shot['chrome'];
  adapter?: Shot['adapter']; native?: ShadowError; attempts: GodraysMatch[]; matched?: GodraysMatch } = { attempts: [] };
let godraysCase = false;
const matchingBrowser = requireMatchingBrowser();
function measureError(stats: VolumeStats): ErrorMetrics {
  const { rmse, densityRmse, silhouetteRmse } = stats;
  if (rmse === null || densityRmse === null || silhouetteRmse === null ||
    ![rmse, densityRmse, silhouetteRmse].every(Number.isFinite)) throw new Error('Invalid volume quality probes');
  return { rmse, densityRmse, silhouetteRmse };
}

try {
  const built = join(stage, 'site');
  await build({ root, outDir: built, dirs: ['src', 'shaders', 'bench/volume', 'bench/harness', 'examples/lifecycle'] });
  if (storage) assets = await makeVolumeAssets(join(built, 'bench/volume'));
  const workload = values.case === 'smoke' || lights || extension === 'glass' ? 'smoke' : 'cloud';
  function launch(lane: string, count: number, quality: boolean, extra?: URLSearchParams, picture = join(stage, 'sample.png')): Shot {
    const params = new URLSearchParams({ backend: values.backend, tier: values.tier, workload, lane,
      slices: String(count), width: String(width), height: String(height) });
    if (quality) params.set('quality', '');
    if (extension) params.set('extension', extension);
    if (storage) params.set('storage', '');
    if (values['pack-stream']) params.set('pack-stream', '');
    extra?.forEach((value, key) => params.set(key, value));
    const call = spawnSync(process.execPath, [join(root, 'tools/shot.ts'), '--root', built,
      '--page', 'bench/volume/index.html', '--mode', 'plain', '--size', `${width}x${height}`, '--frames', '1',
      '--out', picture, '--url-params', params.toString(), ...(strict && !quality && !params.has('shadow-probe') ? ['--timing-health'] : [])],
    { encoding: 'utf8', timeout: 90_000 });
    if (call.status !== 0) throw new Error(call.stderr || call.stdout || String(call.error));
    const report = JSON.parse(call.stdout) as Shot, stats = report.stats.volume;
    if (report.gpuErrors.count || stats.backend !== values.backend || stats.firstLateCompiles ||
      (values.backend === 'webgpu' && (!report.adapter || report.adapter.fallback)) ||
      (values.backend === 'webgl2' && (!stats.glRenderer || /swiftshader|llvmpipe|software/i.test(stats.glRenderer)))) {
      throw new Error('Volume workload did not use the requested hardware backend');
    }
    if (!quality && !params.has('shadow-probe') && (stats.cappedSamples !== 72 ||
      !(stats.cappedP99FrameIntervalMs! > 0) || !Number.isFinite(stats.cappedP99FrameIntervalMs) ||
      !Number.isFinite(stats.firstFrameMs) || stats.firstFrameMs! < 0 ||
      !Number.isFinite(stats.warmedCpuP99Ms) || stats.warmedCpuP99Ms! < 0)) throw new Error('Missing volume first-frame or capped timing');
    matchingBrowser(report.chrome, values.backend === 'webgpu' ? report.adapter! : stats.glRenderer!);
    if (storage) {
      const shown = JSON.stringify(stats.rgba);
      if (stats.densityHash !== assets?.hash || !Number.isFinite(stats.loadMs) ||
        (stats.rgba?.[0] ?? 0) < 70 || (capture && shown !== capture)) throw new Error('Volume asset bytes or display probe differ');
      capture = shown;
    }
    if (lights && stats.clustered !== Number(lane !== 'flat')) throw new Error('Volume light lane used the wrong light list');
    return report;
  }

  if (compareShadows) {
    const vendor = join(root, 'bench/.vendor');
    const tools = join(vendor, 'node_modules/.bin/esbuild');
    godrays.threeVersion = JSON.parse(await readFile(join(vendor, 'node_modules/three/package.json'), 'utf8')).version;
    const bundle = spawnSync(tools, [join(root, 'bench/volume/three-godrays.mjs'), '--bundle', '--minify',
      '--platform=browser', '--format=esm', `--outfile=${join(built, 'bench/volume/three-godrays-bundle.mjs')}`],
    { cwd: vendor, encoding: 'utf8', env: { ...process.env, NODE_PATH: join(vendor, 'node_modules') } });
    if (bundle.status !== 0) throw new Error(bundle.stderr || String(bundle.error));
    for (const [lane, name] of [['volume', 'shadowed'], ['unshadowed', 'unshadowed'], ['empty', 'empty']]) {
      launch(lane, 1, false, new URLSearchParams({ tier: 'ultra', 'shadow-probe': '' }), join(built, 'bench/volume', name + '.png'));
    }
    const nativeProbe = launch('volume', 1, false, new URLSearchParams({ 'shadow-probe': '', 'shadow-compare': '' }));
    const native = nativeProbe.stats.volume.comparison;
    if (!native) throw new Error('Missing native shadow quality report');
    godrays.native = native;
    godrays.chrome = nativeProbe.chrome;
    godrays.adapter = nativeProbe.adapter;
    for (const [scale, steps, falloff] of [[0.5, 40, 2], [0.5, 60, 0], [1, 80, 2], [1, 80, 0]]) {
      const settings = { scale, steps, falloff };
      const params = new URLSearchParams(Object.entries(settings).map(([key, n]) => [key, String(n)]));
      const rows = launch('godrays', 1, true, params).stats.volume.rows ?? [];
      for (const row of rows) {
        const result = { ...row, settings };
        godrays.attempts.push(result);
        if (row.density > 0 && !godrays.matched && (['rmse', 'shaftRmse', 'outsideRmse'] as const).every(metric =>
          row[metric] <= native[metric] + Math.max(0.35, native[metric] * 0.1))) godrays.matched = result;
      }
      if (godrays.matched) break;
    }
    godraysCase = Boolean(godrays.matched);
    if (godraysCase) {
      lanes = [...lanes, 'godrays'];
      shots.godrays = [];
    } else console.error('Three.js Godrays did not match reference shafts and bounded density');
  }
  if (!extension && !storage) {
    const native = measureError(launch('volume', 1, true).stats.volume);
    nativeError = native;
    const metrics = ['rmse', 'densityRmse', 'silhouetteRmse'] as const;
    for (const count of counts) {
      const row = { slices: count, ...measureError(launch('slices', count, true).stats.volume) };
      calibration.push(row);
      if (metrics.every(metric => row[metric] <= native[metric] + Math.max(0.35, native[metric] * 0.1))) {
        matched = row;
        break;
      }
    }
    if (!matched) throw new Error(`No tested stack matched native RGB RMSE ${JSON.stringify(native)}`);
    console.error(`${values.case}/${values.backend}: native RMSE ${native.rmse.toFixed(3)}, ${matched.slices} slices at ${matched.rmse.toFixed(3)}`);
  }
  for (let rep = 0; !shadowQualityOnly && rep < reps; rep++) {
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[(i + rep) % lanes.length];
      const result = await cleanTimingLaunchWhenQuiet(`${values.case}/${values.backend}/${lane}`, strict, () => {
        const before = powerLimits();
        const settings = lane === 'godrays' ? { ...godrays.matched!.settings, density: godrays.matched!.density } : null;
        const params = settings ? new URLSearchParams(Object.entries(settings).map(([key, n]) => [key, String(n)])) : undefined;
        const shot = launch(lane.length === 1 ? (storage ? 'pack' : 'volume') : lane, matched?.slices ?? 1, false, params);
        return { shot, health: readTimingHealth(shot.machine, before) };
      }, quietWait);
      shots[lane].push({ ...result.shot, health: result.health });
    }
    console.error(`${values.case}/${values.backend}: group ${rep + 1}/${reps}`);
  }
} catch (error) {
  stopped = error instanceof Error ? error.message : String(error);
  console.error(stopped);
  process.exitCode = 1;
} finally {
  const metric = storage ? 'loadMs' : 'gpuMs';
  const ratio = (control: Shot[], comparison: Shot[], count: number): number[] => control.slice(0, count).map((shot, i) =>
    pairedRatio(shot.stats.volume[metric] ?? NaN, comparison[i]?.stats.volume[metric] ?? NaN) ?? NaN);
  const noise = noiseMargin(ratio(shots.a, shots.b, 5));
  const validation = judgePairedRatios(ratio(shots.c, shots.d, 5), noise, 5);
  const validated = validatedControlMargin(noise, validation);
  const replay = judgePairedRatios(ratio(shots.c, shots.d, 9), validated, 9);
  const margin = validatedControlMargin(validated, replay);
  const qualificationScope = extension !== 'shadows' || godraysCase ? 'gate'
    : compareShadows ? 'quality-blocked' : 'cost-only';
  const qualified = strict && !stopped && margin !== null && qualificationScope === 'gate';
  const alternate = glass ? shots.fog.map((shot, i) => ({
    ...shot, stats: { volume: { ...shot.stats.volume,
      gpuMs: (shot.stats.volume.gpuMs ?? NaN) + (shots.panes[i]?.stats.volume.gpuMs ?? NaN),
    } },
  })) : shots[godraysCase ? 'godrays' : comparison];
  const verdict = qualified && (extension !== 'shadows' || godraysCase)
    ? judgePairedRatios(ratio(shots.a, alternate, 9), margin, 9) : null;
  const nonRegression = margin !== null && verdict?.medianRatio != null && Number(verdict.medianRatio) >= 1 / (1 + margin);
  const payloadNoHigher = !storage || shots.a.length === reps && shots.png.length === reps &&
    shots.a.every((shot, i) => (shot.stats.volume.payloadBytes ?? Infinity) <= (shots.png[i].stats.volume.payloadBytes ?? 0));
  const host = { platform: platform(), architecture: arch(), systemRelease: release(), cpu: cpus()[0]?.model };
  const releaseMachine = host.platform === 'darwin' && host.cpu === 'Apple M5';
  const output = resolve(values.out);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify({
    case: values.case, backend: values.backend, tier: values.tier, strict, revision, dirty, reps, width, height, host, releaseMachine,
    shadowQualityOnly: shadowQualityOnly || undefined,
    packTransport: storage ? values['pack-stream'] ? 'stream' : 'buffer' : undefined,
    nativeError, calibration, matched, qualificationScope, qualified, stopped, controls: ['a', 'b', 'c', 'd'], noise, validation, replay, margin, verdict, metric, assets, payloadNoHigher,
    godrays: compareShadows ? godrays : undefined,
    releaseGate: releaseMachine && qualified && payloadNoHigher && (glass || extension === 'lights4'
      ? nonRegression : verdict?.verdict === 'win'), shots,
  }, null, 2) + '\n');
  await rm(stage, { recursive: true, force: true });
}
