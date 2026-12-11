import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, realpathSync } from 'node:fs';
import { arch, cpus, hostname, release } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { cleanTimingLaunchWhenQuiet, parseQuietWait, timingHealthReasons } from '../../tools/bench/browser-gate-health.ts';
import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from '../../tools/bench/gate.ts';
import { powerLimits } from '../../tools/bench/machine.ts';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from '../../tools/chrome.ts';
import {
  expectPins, groupName, lockResults, observedName, order, pairFile, readJson, readPrefix, readRegular, readUnpaired,
  reportName, schedule, sha256, verifyObservation, writeRecord, type Group, type Lane, type Observation, type Phase, type SealedPair, type Slot,
} from './checkpoint.ts';
import { siteDigest } from './pins.ts';
import { browserRejection, metricNames, sampleVerifier, shotSettings, type Metric, type Metrics, type Shot } from './sample.ts';

const args = parseArgs({ options: {
  work: { type: 'string' }, out: { type: 'string' }, backend: { type: 'string' }, smoke: { type: 'boolean' },
  'quiet-wait': { type: 'string' },
} }).values;
if (!args.work || !args.out || (args.backend !== 'webgpu' && args.backend !== 'webgl2')) {
  throw new Error('Usage: node bench/pyre/formal.ts --work <prepared directory> --out <result directory> --backend webgpu|webgl2 [--smoke]');
}
const strict = !args.smoke, cpu = cpus()[0]?.model, backend = args.backend;
const wait = parseQuietWait(args['quiet-wait']);
if (strict && (process.platform !== 'darwin' || cpu !== 'Apple M5')) throw new Error('Strict Pyre timing requires Apple M5');
const work = realpathSync(args.work), output = resolve(args.out);
const out = join(realpathSync(dirname(output)), basename(output));
if (work === out || out.startsWith(work + sep)) throw new Error('Keep results outside the prepared benchmark directory');
const site = join(work, 'site');
const prepared = readJson<{ revision: string; pyre: string; archiveSha256: string; siteSha256: string }>(join(work, 'prepared.json'));
const git = (command: string[]): string => {
  const result = spawnSync('git', command, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'Git failed');
  return result.stdout.trim();
};
if (prepared.pyre !== '5a78c3ae770a831eb35e968fb5a93581744ab22e') throw new Error('Unexpected Pyre revision');
if (strict && (git(['rev-parse', 'HEAD']) !== prepared.revision || git(['status', '--porcelain', '--untracked-files=no']))) {
  throw new Error('Run from the clean Zorza revision that prepared the site');
}
const archives = readdirSync(work).filter(name => /^zorzajs-.*\.tgz$/.test(name));
if (archives.length !== 1 || sha256(readRegular(join(work, archives[0]))) !== prepared.archiveSha256) {
  throw new Error('The prepared Pyre package archive changed or is missing');
}
if (siteDigest(site) !== prepared.siteSha256) throw new Error('The prepared Pyre site changed');
const groups = schedule(strict);
const lanes: Record<Phase, [Lane, Lane]> = { calibrate: ['cpu', 'cpu'], validate: ['cpu', 'cpu'], compare: ['cpu', 'pilot'] };
const pins = {
  protocol: 1, prepared, archive: archives[0], host: hostname(), os: release(), platform: process.platform, arch: arch(),
  cpu, node: process.version, strict, backend, groups, lanes, shotSettings,
  launch: { chrome: CHROME, headless: CHROME_HEADLESS, flags: CHROME_FLAGS },
};
const runId = randomUUID();
const closeLock = lockResults(out);
const stop = (): never => process.exit(1);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
process.once('exit', closeLock);
const runs: { phase: Phase; index: number; samples: [Metrics, Metrics]; reports: string[] }[] = [];
const verifier = sampleVerifier(backend, strict);
let failure: string | null = null, interrupted = false;
const explain = (error: unknown): string => error instanceof Error ? error.message : String(error);
class RejectedLaunch extends Error {}

function readSample(group: Group, batch: string, observation: Observation): Metrics {
  const raw = verifyObservation(out, group, batch, observation.slot, observation);
  return verifier.inspect(JSON.parse(raw.toString('utf8')) as Shot, lanes[group.phase][observation.slot], observation.power, observation.report);
}

function acceptPair({ group, batch, observations }: SealedPair): void {
  const samples = [] as unknown as [Metrics, Metrics], reports: string[] = [];
  for (const observation of observations) {
    samples[observation.slot] = readSample(group, batch, observation);
    reports[observation.slot] = observation.report;
  }
  runs.push({ ...group, samples, reports });
}

async function collect(group: Group, position: Slot, slot: Slot): Promise<Observation> {
  const lane = lanes[group.phase][slot], label = `${groupName(group)}-${slot}`;
  let attempt = 0;
  const clean = await cleanTimingLaunchWhenQuiet(label, strict, () => {
    const power = powerLimits();
    const report = reportName(group, runId, slot, ++attempt), path = join(out, report);
    const fd = openSync(path, 'wx');
    const { page, mode, width, height, dpr, timeout, frames } = shotSettings;
    const screenshot = path.slice(0, -5) + '.png';
    try {
      const shot = spawnSync(process.execPath, ['tools/shot.ts', '--root', site, '--page', page,
        '--mode', mode, '--size', `${width}x${height}`, '--dpr', String(dpr), '--timeout', String(timeout),
        '--frames', String(frames), '--timing-health', '--out', screenshot,
        '--url-params', new URLSearchParams({ backend, lane }).toString()],
      { encoding: 'utf8', stdio: ['ignore', fd, 'pipe'], timeout: 110_000, maxBuffer: 8 * 1024 * 1024 });
      if (shot.status !== 0) {
        const error = browserRejection(readRegular(path));
        if (error) throw new RejectedLaunch(`${label} rejected; see ${report}: ${error}`);
        throw new Error(`${label} interrupted; see ${report}: ${shot.stderr || shot.error?.message || ''}`);
      }
    } finally { closeSync(fd); }
    const raw = readRegular(path);
    const data = JSON.parse(raw.toString('utf8')) as Shot;
    const health = { power: power ?? data.machine?.limits ?? null, machine: data.machine };
    return { observation: { position, slot, report, sha256: sha256(raw), power }, health };
  }, wait);
  if (!strict) console.error(`${label} telemetry: ${timingHealthReasons(clean.health).join(', ') || 'clean'}`);
  return clean.observation;
}

try {
  expectPins(out, pins);
  const finalReport = join(out, 'report.json'), rejected = join(out, 'rejected.json');
  if (existsSync(finalReport)) throw new Error('Pyre results are terminal. The existing report is preserved.');
  const completed = readPrefix(out, groups);
  for (const pair of completed) acceptPair(pair);
  const reject = (error: unknown) => {
    failure = explain(error);
    writeRecord(rejected, { failure });
  };
  const inspect = (group: Group, batch: string, observation: Observation) => {
    try { readSample(group, batch, observation); } catch (error) { reject(error); }
  };
  if (existsSync(rejected)) {
    failure = readJson<{ failure: string }>(rejected).failure;
    if (typeof failure !== 'string' || !failure) throw new Error('Invalid Pyre rejection record');
  } else {
    const next = groups[completed.length];
    const pending = readUnpaired(out, next, groups.slice(completed.length + 1));
    const attempts = next ? readdirSync(out).filter(name =>
      name.startsWith(`${groupName(next)}-`) && /-attempt-[1-3]\.json$/.test(name)) : [];
    for (const report of attempts) {
      const error = browserRejection(readRegular(join(out, report)));
      if (error) {
        reject(`Saved browser rejection in ${report}: ${error}`);
        break;
      }
    }
    for (const { group, batch, observations } of pending) {
      for (const observation of observations) {
        if (!failure) inspect(group, batch, observation);
      }
    }
    const recoverable = pending.filter(pair => pair.observations.length === 2);
    if (recoverable.length > 1) throw new Error('Multiple complete attempts for the same Pyre pair');
    if (!failure && recoverable.length === 1) {
      writeRecord(join(out, pairFile(completed.length)), recoverable[0]);
      acceptPair(recoverable[0]);
    }
    const start = runs.length;
    for (const [ordinal, group] of groups.entries()) {
      if (failure) break;
      if (ordinal < start) continue;
      const observations: Observation[] = [];
      const [first, second] = order(group);
      for (const [position, slot] of [[0, first], [1, second]] as const) {
        let observation: Observation;
        try { observation = await collect(group, position, slot); } catch (error) {
          if (error instanceof RejectedLaunch) reject(error);
          else {
            failure = explain(error);
            interrupted = true;
          }
          break;
        }
        writeRecord(join(out, observedName(group, runId, slot)), observation);
        inspect(group, runId, observation);
        if (failure) break;
        observations.push(observation);
      }
      if (failure) break;
      const pair = { group, batch: runId, observations };
      writeRecord(join(out, pairFile(ordinal)), pair);
      acceptPair(pair);
    }
  }
  if (failure) console.error(failure);
  const ratios = (phase: Phase, metric: Metric): number[] => runs.filter(run => run.phase === phase)
    .map(({ samples: [control, other] }) => pairedRatio(other[metric], control[metric]) ?? NaN);
  const decision = strict && !failure ? Object.fromEntries(metricNames.map(metric => {
    const calibrated = noiseMargin(ratios('calibrate', metric));
    const validation = judgePairedRatios(ratios('validate', metric), calibrated, 9);
    const margin = validatedControlMargin(calibrated, validation);
    return [metric, { calibrated, validation, margin, comparison: judgePairedRatios(ratios('compare', metric), margin, 9) }];
  })) : null;
  const included = new Set(runs.flatMap(run => run.reports));
  const uncommittedReports = readdirSync(out).filter(name => /-attempt-[1-3]\.json$/.test(name) && !included.has(name)).sort();
  const report = {
    strict, backend, cpu, host: pins.host, os: pins.os, prepared,
    signature: verifier.signature(), runs, failure, decision,
  };
  if (interrupted) writeRecord(join(out, `partial-${runId}.json`), { ...report, uncommittedReports });
  else {
    const path = join(out, 'collection.json'), collection = { acceptedReports: [...included], uncommittedReports };
    if (existsSync(path)) {
      if (JSON.stringify(readJson(path)) !== JSON.stringify(collection)) throw new Error('Saved Pyre collection summary changed');
    } else writeRecord(path, collection);
    writeRecord(finalReport, report);
  }
  process.exitCode = failure || (strict && (!decision || Object.values(decision).some(row => row.comparison.verdict === 'incomplete'))) ? 1 : 0;
} finally {
  process.removeListener('exit', closeLock);
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  closeLock();
}
