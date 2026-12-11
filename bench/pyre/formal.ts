import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, hostname, release } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { cleanTimingLaunchWhenQuiet, parseQuietWait, requireMatchingBrowser, timingHealthReasons } from '../../tools/bench/browser-gate-health.ts';
import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from '../../tools/bench/gate.ts';
import { powerLimits, type LaunchMachine } from '../../tools/bench/machine.ts';
import { siteDigest } from './pins.ts';

const args = parseArgs({ options: {
  work: { type: 'string' }, out: { type: 'string' }, backend: { type: 'string' }, smoke: { type: 'boolean' },
  'quiet-wait': { type: 'string' },
} }).values;
if (!args.work || !args.out || (args.backend !== 'webgpu' && args.backend !== 'webgl2')) {
  throw new Error('Usage: node bench/pyre/formal.ts --work <prepared directory> --out <new result directory> --backend webgpu|webgl2 [--smoke]');
}
const strict = !args.smoke, cpu = cpus()[0]?.model, backend = args.backend;
const wait = parseQuietWait(args['quiet-wait']);
if (strict && (process.platform !== 'darwin' || cpu !== 'Apple M5')) throw new Error('Strict Pyre timing requires Apple M5');
const work = resolve(args.work), out = resolve(args.out);
if (work === out || out.startsWith(work + '/')) throw new Error('Keep results outside the prepared benchmark directory');
const site = join(work, 'site');
const prepared = JSON.parse(readFileSync(join(work, 'prepared.json'), 'utf8')) as {
  revision: string; pyre: string; archiveSha256: string; siteSha256: string;
};
const git = (command: string[]): string => {
  const result = spawnSync('git', command, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'Git failed');
  return result.stdout.trim();
};
if (prepared.pyre !== '5a78c3ae770a831eb35e968fb5a93581744ab22e') throw new Error('Unexpected Pyre revision');
if (strict && (git(['rev-parse', 'HEAD']) !== prepared.revision || git(['status', '--porcelain', '--untracked-files=no']))) {
  throw new Error('Run from the clean Zorza revision that prepared the site');
}
if (siteDigest(site) !== prepared.siteSha256) throw new Error('The prepared Pyre site changed');
mkdirSync(out);
const metricNames = ['paint', 'pixels', 'submit', 'minimap', 'capture', 'png', 'firstFrame', 'frameP99'] as const;
type Metric = typeof metricNames[number];
type Metrics = Record<Metric, number>;
type Lane = 'cpu' | 'pilot';
type Phase = 'calibrate' | 'validate' | 'compare';
type Adapter = { vendor?: string; architecture?: string; description?: string; fallback: boolean };
interface Sample {
  lane: Lane;
  backend: string;
  glRenderer: string | null;
  points: [number, number][];
  thumbnailHash: string;
  pngHash: string;
  firstLateCompiles: number;
  lateCompiles: number;
  windows: Record<'draw' | 'pixels' | 'submit' | 'minimap' | 'frame' | 'capture' | 'endPng', number[]>;
  metrics: Metrics;
}
interface Shot {
  ok: boolean;
  machine?: LaunchMachine;
  chrome: { version: string; flags: string[] };
  adapter?: Adapter;
  gpuErrors?: { count: number };
  stats?: { pyre?: Sample };
}
const lanes: Record<Phase, [Lane, Lane]> = { calibrate: ['cpu', 'cpu'], validate: ['cpu', 'cpu'], compare: ['cpu', 'pilot'] };
const groups: { phase: Phase; index: number }[] = [];
if (strict) {
  groups.push({ phase: 'compare', index: 0 });
  for (let index = 0; index < 5; index++) groups.push({ phase: 'calibrate', index });
  for (let index = 0; index < 9; index++) {
    groups.push({ phase: 'validate', index });
    if (index > 0) groups.push({ phase: 'compare', index });
  }
} else groups.push({ phase: 'compare', index: 0 });
const runs: { phase: Phase; index: number; samples: [Metrics, Metrics]; reports: string[] }[] = [];
const matching = requireMatchingBrowser();
let signature: string | undefined, failure: string | null = null;
try {
  for (const { phase, index } of groups) {
    const reports: string[] = [];
    const metrics: [Metrics, Metrics] = [{} as Metrics, {} as Metrics];
    for (const slot of index % 2 === 0 ? [0, 1] : [1, 0]) {
      const lane = lanes[phase][slot], label = `${phase}-${index + 1}-${slot}`;
      let attempt = 0;
      const result = await cleanTimingLaunchWhenQuiet(label, strict, () => {
        const power = powerLimits();
        const report = `${label}-attempt-${++attempt}.json`;
        const shot = spawnSync(process.execPath, ['tools/shot.ts', '--root', site, '--page', 'pilot070-timing.html',
          '--mode', 'plain', '--size', '448x252', '--dpr', '1', '--timeout', '90', '--frames', '1', '--timing-health',
          '--url-params', `backend=${backend}&lane=${lane}`], { encoding: 'utf8', timeout: 110_000, maxBuffer: 8 * 1024 * 1024 });
        writeFileSync(join(out, report), shot.stdout ?? '', { flag: 'wx' });
        if (shot.status !== 0) throw new Error(`${label} failed; see ${report}: ${shot.stderr || shot.error?.message || ''}`);
        const data = JSON.parse(shot.stdout) as Shot;
        return { data, report, health: { power: power ?? data.machine?.limits ?? null, machine: data.machine } };
      }, wait);
      const { data } = result, sample = data.stats?.pyre;
      if (!data.ok || data.gpuErrors?.count !== 0 || !sample || sample.lane !== lane || sample.backend !== backend ||
          sample.firstLateCompiles !== 0 || sample.lateCompiles !== 0) throw new Error(`Invalid lane or late compiles in ${label}`);
      const hardware = backend === 'webgpu' ? data.adapter : sample.glRenderer;
      if (!hardware || (typeof hardware !== 'string' && hardware.fallback) || (typeof hardware === 'string' && /swiftshader|llvmpipe|softpipe|software/i.test(hardware))) {
        throw new Error(`Missing hardware adapter for ${label}`);
      }
      matching(data.chrome, hardware);
      if (sample.points.length !== 4 || sample.points[0]?.[0] !== 0 || sample.points[0]?.[1] !== 1937280654 ||
          sample.points[1]?.[0] !== 144 || !sample.points.every(row => row.every(Number.isSafeInteger)) ||
          JSON.stringify(sample.points[1]) !== JSON.stringify(sample.points[2]) ||
          JSON.stringify(sample.points[1]) !== JSON.stringify(sample.points[3]) ||
          ![sample.thumbnailHash, sample.pngHash].every(hash => /^[a-f0-9]{64}$/.test(hash))) throw new Error(`Invalid world replay or capture in ${label}`);
      for (const [key, count] of [['draw', 120], ['pixels', 120], ['submit', 120], ['minimap', 20], ['frame', 120], ['capture', 12], ['endPng', 12]] as const) {
        const values = sample.windows[key];
        if (values.length !== count || !values.every(ms => Number.isFinite(ms) && ms >= 0)) throw new Error(`Invalid ${key} samples in ${label}`);
      }
      if (!metricNames.every(name => Number.isFinite(sample.metrics[name]) && sample.metrics[name] >= 0)) throw new Error(`Invalid timing summary in ${label}`);
      const identity = JSON.stringify([sample.points, sample.thumbnailHash, sample.pngHash]);
      signature ??= identity;
      if (identity !== signature) throw new Error(`State, minimap or PNG mismatch in ${label}`);
      metrics[slot] = sample.metrics;
      reports[slot] = result.report;
      if (!strict) console.error(`${label} telemetry: ${timingHealthReasons(result.health).join(', ') || 'clean'}`);
    }
    runs.push({ phase, index, samples: metrics, reports });
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
  console.error(failure);
}
const ratios = (phase: Phase, metric: Metric): number[] => runs.filter(run => run.phase === phase)
  .map(({ samples: [control, other] }) => pairedRatio(other[metric], control[metric]) ?? NaN);
const decision = strict && !failure ? Object.fromEntries(metricNames.map(metric => {
  const calibrated = noiseMargin(ratios('calibrate', metric));
  const validation = judgePairedRatios(ratios('validate', metric), calibrated, 9);
  const margin = validatedControlMargin(calibrated, validation);
  return [metric, { calibrated, validation, margin, comparison: judgePairedRatios(ratios('compare', metric), margin, 9) }];
})) : null;
writeFileSync(join(out, 'report.json'), JSON.stringify({
  strict, backend, cpu, host: hostname(), os: release(), prepared,
  signature: signature ? JSON.parse(signature) : null, runs, failure, decision,
}, null, 2));
process.exitCode = failure || (strict && (!decision || Object.values(decision).some(row => row.comparison.verdict === 'incomplete'))) ? 1 : 0;
