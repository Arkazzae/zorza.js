import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { cpus, hostname, release } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { cleanTimingLaunchWhenQuiet } from '../../tools/bench/browser-gate-health.ts';
import { powerLimits } from '../../tools/bench/machine.ts';
import { decideGi, type GiPair, type PairPhase } from './decision.ts';
import { inspectGi, pairedQuality, type Engine, type ProbeReport } from './eligibility.ts';

const args = parseArgs({ options: {
  work: { type: 'string' }, out: { type: 'string' }, rays: { type: 'string', default: '128' },
  'quiet-wait': { type: 'string', default: '300' }, smoke: { type: 'boolean' },
} }).values;
if (!args.work || !args.out || !['128', '256', '512'].includes(args.rays)) {
  throw new Error('Usage: node bench/gi/formal.ts --work <prepared directory> --out <report directory> [--rays 128|256|512]');
}
const strict = !args.smoke;
const quietWait = Number(args['quiet-wait']);
if (!Number.isFinite(quietWait) || quietWait < 0) throw new Error('Expected nonnegative quiet wait seconds');
if (strict && (process.platform !== 'darwin' || cpus()[0]?.model !== 'Apple M5')) throw new Error('Strict GI timing requires Apple M5');
const work = resolve(args.work), out = resolve(args.out);
if (work === out || out.startsWith(work + '/')) throw new Error('Store reports outside the prepared benchmark directory');
const runGit = (command: string[]) => {
  const result = spawnSync('git', command, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'Git failed');
  return result.stdout.trim();
};
const prepared = JSON.parse(readFileSync(join(work, 'prepared.json'), 'utf8'));
const revision = strict ? runGit(['rev-parse', 'HEAD']) : prepared.revision;
if (strict && (prepared.revision !== revision || runGit(['status', '--porcelain']))) throw new Error('Use the prepared clean candidate checkout');
if (prepared.ddgi !== 'fd25b5a5f33990a3d883a68f2299e880760134a0' || prepared.three !== '0.187.0') {
  throw new Error('Unexpected DDGI comparison pin');
}
const sites = { zorza: join(work, 'site'), ddgi: join(work, 'comparison/dist') };
function treeDigest(directory: string): string {
  const hash = createHash('sha256');
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  for (const file of files) hash.update(file.slice(directory.length)).update('\0').update(createHash('sha256').update(readFileSync(file)).digest());
  return hash.digest('hex');
}
mkdirSync(out, { recursive: true });
const header = {
  revision, prepared, strict, rays: Number(args.rays), platform: process.platform, host: hostname(), os: release(), cpu: cpus()[0]?.model,
  build: { zorza: treeDigest(sites.zorza), ddgi: treeDigest(sites.ddgi) },
};
const runLock = join(out, 'active.lock');
writeFileSync(runLock, String(process.pid) + '\n', { flag: 'wx' });
process.once('exit', () => unlinkSync(runLock));
const pins = join(out, 'pins.json');
const headerText = JSON.stringify(header, null, 2) + '\n';
if (existsSync(pins) && readFileSync(pins, 'utf8') !== headerText) throw new Error('Saved run inputs differ');
writeFileSync(pins, headerText);
const schedule: { phase: PairPhase; rep: number; left: Engine; right: Engine }[] = [];
const pair = (phase: PairPhase, rep: number) => ({ phase, rep, left: 'zorza' as const, right: phase === 'compare' ? 'ddgi' as const : 'zorza' as const });
if (strict) {
  // Start with a counted matched pair to test quality before spending the full A/A budget.
  schedule.push(pair('compare', 0));
  for (let rep = 0; rep < 5; rep++) schedule.push(pair('calibrate', rep));
  for (let rep = 0; rep < 9; rep++) {
    schedule.push(pair('validate', rep));
    if (rep > 0) schedule.push(pair('compare', rep));
  }
} else schedule.push(pair('compare', 0));

const pairs: GiPair[] = [];
let settings: string | null = null;
let stopped: string | null = null;
try {
  for (const { phase, rep, left, right } of schedule) {
    const group = `${phase}-${rep + 1}`;
    const groupRoot = join(out, group);
    mkdirSync(groupRoot, { recursive: true });
    const sealed = join(groupRoot, 'paired.json');
    let accepted: { report: string; sha256: string; power: string | null }[];
    if (existsSync(sealed)) {
      accepted = JSON.parse(readFileSync(sealed, 'utf8'));
    } else {
      accepted = [];
      const slots = rep % 2 === 0 ? [0, 1] : [1, 0];
      const batch = readdirSync(groupRoot).length;
      for (const slot of slots) {
        const engine = [left, right][slot];
        let attempt = 0;
        const clean = await cleanTimingLaunchWhenQuiet(group, strict, () => {
          const power = powerLimits();
          const name = `batch-${batch}-slot-${slot}-attempt-${++attempt}.json`;
          const page = engine === 'zorza' ? 'bench/gi/index.html' : 'index.html';
          const p = engine === 'zorza' ? 'backend=webgpu&mode=gi&timings=1' : 'response-frames=60';
          const shot = spawnSync(process.execPath, ['tools/shot.ts', '--root', sites[engine], '--page', page,
            '--size', '384x288', '--mode', 'plain', '--frames', '1', '--timeout', '90', '--timing-health',
            '--url-params', `${p}&formal=1&rays=${args.rays}`], { encoding: 'utf8', timeout: 110_000, maxBuffer: 8 * 1024 * 1024 });
          writeFileSync(join(groupRoot, name), shot.stdout ?? '', { flag: 'wx' });
          if (shot.status !== 0) throw new Error(shot.stderr || shot.error?.message || `Invalid browser launch: ${group}/${name}`);
          const report = JSON.parse(shot.stdout) as ProbeReport;
          return { report: name, sha256: createHash('sha256').update(shot.stdout).digest('hex'), power, health: { machine: report.machine, power: power ?? report.machine?.limits ?? null } };
        }, quietWait);
        accepted[slot] = { report: clean.report, sha256: clean.sha256, power: clean.power };
      }
    }
    const readAccepted = (slot: number, engine: Engine) => {
      const entry = accepted[slot];
      const raw = readFileSync(join(groupRoot, entry.report), 'utf8');
      if (createHash('sha256').update(raw).digest('hex') !== entry.sha256) throw new Error(`Saved report changed at ${group}`);
      const report = JSON.parse(raw) as ProbeReport;
      const data = report.stats?.gi;
      if ((data?.rays ?? data?.raysPerProbe) !== header.rays) throw new Error(`Ray count changed at ${group}`);
      return inspectGi(report, engine, true, entry.power);
    };
    const a = readAccepted(0, left), b = readAccepted(1, right);
    const comparison = pairedQuality(a, b);
    settings ??= a.settings;
    if (a.settings !== settings) throw new Error(`Browser, hardware or room settings changed at ${group}`);
    const status = { ...comparison, telemetry: [a.telemetry, b.telemetry] };
    writeFileSync(join(groupRoot, 'eligibility.json'), JSON.stringify(status, null, 2));
    if (!a.telemetry.length && !b.telemetry.length && !existsSync(sealed)) {
      // Preserve the first clean pair, including a quality failure, on resume.
      writeFileSync(sealed, JSON.stringify(accepted, null, 2), { flag: 'wx' });
    }
    if (comparison.quality.length || a.telemetry.length || b.telemetry.length) throw new Error(`Ineligible ${group}; see ${groupRoot}/eligibility.json`);
    pairs.push({ phase, samples: [a, b] });
    process.stderr.write(`Accepted ${group} (${pairs.length}/${schedule.length})\n`);
  }
} catch (error) {
  stopped = error instanceof Error ? error.message : String(error);
  process.stderr.write(stopped + '\n');
}
const decision = strict ? decideGi(pairs) : null;
writeFileSync(join(out, 'report.json'), JSON.stringify({ ...header, acceptedPairs: pairs.length, stopped, decision }, null, 2));
process.exitCode = stopped || (strict && decision?.status !== 'pass') ? 1 : 0;
