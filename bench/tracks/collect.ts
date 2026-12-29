// Run from a clean checkout. Each file in raw/ holds a whole round, a depth check or a lighting page.
//   node bench/tracks/collect.ts --apple --out .shots/m5 [--suite all|depth|timed|lights] [--resume]
//   node bench/tracks/collect.ts --apple --out .shots/m5 --check     # offline, even on another host
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { powerLimits } from '../../tools/bench/machine.ts';
import { build, SOURCE_DIRS } from '../../tools/build.ts';
import { CHROME_FLAGS, CHROME_HEADLESS } from '../../tools/chrome.ts';
import { collection, jobs, type Job } from './collection.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));

function revision(): string {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain')) throw new Error('need a clean checkout and an ignored output directory such as .shots/m5');
  return git('rev-parse', 'HEAD');
}

function host() {
  return { revision: revision(), platform: process.platform, arch: process.arch, os: release(), cpu: cpus()[0]?.model,
    node: process.version, flags: CHROME_FLAGS, headless: CHROME_HEADLESS };
}

interface Run { id: string; started: string; suite: string; apple: boolean; host: ReturnType<typeof host> }

function save(path: string, value: unknown): void {
  writeFileSync(path + '.tmp', JSON.stringify(value, null, 2) + '\n');
  renameSync(path + '.tmp', path);
}

async function measure(job: Job, work: string): Promise<unknown[]> {
  const shot = job.kind === 'cost' || job.kind === 'recovery';
  const site = join(work, 'site');
  if (shot && !existsSync(site)) await build({ root, outDir: site, dirs: SOURCE_DIRS });
  const paths = shot ? ['--root', site, '--out', join(work, 'page.png')] : ['--out', join(work, 'tracks')];
  const child = spawnSync(process.execPath, [...job.args, ...paths], { cwd: root, encoding: 'utf8', timeout: 900_000, maxBuffer: 8 << 20 });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`browser run failed (${child.status ?? child.signal})\n${child.stderr}\n${child.stdout.slice(-2000)}`);
  return shot ? [JSON.parse(child.stdout)] : child.stdout.trim().split('\n').map(line => JSON.parse(line));
}

async function main(): Promise<void> {
  const { values: v } = parseArgs({ options: {
    out: { type: 'string' }, suite: { type: 'string' }, apple: { type: 'boolean' }, resume: { type: 'boolean' }, check: { type: 'boolean' },
  } });
  if (!v.out || (v.resume && v.check)) throw new Error('usage: node bench/tracks/collect.ts --out .shots/m5 [--apple] [--suite all|depth|timed|lights] [--resume|--check]');
  const out = resolve(v.out), meta = join(out, 'run.json'), raw = join(out, 'raw'), report = join(out, 'summary.json');
  const existing = v.resume || v.check;
  const run: Run = existing ? JSON.parse(readFileSync(meta, 'utf8')) :
    { id: randomUUID(), started: new Date().toISOString(), suite: v.suite ?? 'all', apple: !!v.apple, host: host() };
  const expected = jobs(run.suite), apple = v.apple || run.apple;
  if (!run.id || !run.host.cpu || !run.host.platform || !/^[0-9a-f]{40}$/.test(run.host.revision) ||
      (v.suite && v.suite !== run.suite)) throw new Error('invalid run or wrong suite');
  if (apple && run.host.platform !== 'darwin') throw new Error('--apple requires a macOS run');
  if (v.resume && !isDeepStrictEqual(host(), run.host)) throw new Error('host, revision or flags changed, start in a fresh directory');
  if (!existing) {
    if (existsSync(out) && readdirSync(out).length) throw new Error('output folder must be empty, use --resume to continue a run');
    mkdirSync(raw, { recursive: true });
    save(meta, run);
  }
  const collected = collection(apple);
  const work = v.check ? '' : mkdtempSync(join(tmpdir(), 'zorza-collect-'));
  try {
    if (!v.check) save(report, { run, complete: false });
    for (const [i, job] of expected.entries()) {
      const file = join(raw, job.id + '.json');
      const cached = existsSync(file);
      if (!cached && v.check) throw new Error(`missing ${file}`);
      console.error(`[${i + 1}/${expected.length}] ${job.id}${cached ? ' (saved)' : ''}`);
      if (!cached && revision() !== run.host.revision) throw new Error('revision changed during the run');
      const batch = cached ? JSON.parse(readFileSync(file, 'utf8')) : {
        run: run.id, revision: run.host.revision, job, date: new Date().toISOString(),
        powerWarningBefore: powerLimits(), rows: await measure(job, work), powerWarningAfter: powerLimits(),
      };
      if (batch.run !== run.id || batch.revision !== run.host.revision || !isDeepStrictEqual(batch.job, job)) throw new Error(`wrong batch in ${file}`);
      collected.accept(job, batch.rows);
      if (!cached) {
        if (revision() !== run.host.revision) throw new Error('revision changed during the run');
        save(file, batch);
      }
    }
    const result = { run, complete: true, batches: expected.length, ...collected.report() };
    if (v.check) console.log(JSON.stringify(result, null, 2));
    else { save(report, result); console.log(report); }
  } finally { if (work) rmSync(work, { recursive: true, force: true }); }
}

if (import.meta.main) await main().catch((error: unknown) => {
  console.error(`collect: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
