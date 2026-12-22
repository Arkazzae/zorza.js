// Runs the 0.7.2 release evidence that needs no quiet machine and writes one summary:
//   1. the full GPU case manifest (tools/gpu-pass-cases.ts) at 300 frame intervals on both backends;
//   2. the 51-model reference suite per backend (tools/bench.ts --suite quality) and the two Zorza digests,
//      against the 0.7.1 digests in docs/development/status-0.7.1.md;
//   3. the Node suite with the skinned Fox pack the reference suite writes.
// Every step runs in small groups under the machine's shared heavy lock (/tmp/zorza-heavy.lock.d). One hold covers
// the groups expected to end within --hold seconds of taking the lock (default 300, at most 420), so no hold comes
// near 8 minutes; then the lock goes back, also when a command fails, and the run asks again only --yield seconds
// later (at least 20), so the other waiters, which poll every 10 s, get their turn.
//
//   node tools/qualify-072.ts [--steps build,gpu,quality,node] [--frames 300] [--out .shots/qualify-072]
//     [--hold 300] [--yield 30] [--resume] [--dry-run]
//
// Nothing here is timed: cold load, heap windows and the render workloads need a quiet machine and are not run.
// The summary is <out>/summary.json and <out>/summary.md. The GPU groups write under <out>/gpu/<group>/, the
// reference runs under bench/.runs/q072-<run-id>-<backend>-<k>/quality/, and the Node groups under <out>/node/.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, globSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodePng } from './bench/png.ts';
import { GPU_CASES, planGpuPass, type Backend, type PlannedRun } from './gpu-pass-cases.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The 0.7.1 digests of the 51 Zorza pictures per backend (docs/development/status-0.7.1.md). */
export const DIGESTS_071 = {
  webgpu: '0a91d251d1eada08a709277bcede645a3fcdd98fe95e3fc36055fefb4f02256a',
  webgl2: '8297c7cbdeb9cdee6e06ad632a0770f2b748a1da065781ee9da362b33a43b9e7',
} as const;
type QualityBackend = keyof typeof DIGESTS_071;
/** The archived full reference run whose tolerance judges each small run (bench/results/g6-khronos-full-quality.json). */
export const TOLERANCE_RUN = 'g6-khronos-full';

// ---- the shared lock ----

export const HEAVY_LOCK = '/tmp/zorza-heavy.lock.d';

/** The machine's heavy lock: a directory whose `who` file names the holder. Only a holder that still finds its own line removes it. */
export class HeavyLock {
  private since = 0;
  private line = '';
  heldMs = 0;
  waitedMs = 0;
  holds = 0;

  readonly dir: string;
  readonly owner: string;
  readonly poll: number;

  constructor(dir = HEAVY_LOCK, owner = '072-qualify', poll = 10000) {
    this.dir = dir;
    this.owner = owner;
    this.poll = poll;
  }

  get held(): boolean { return this.since > 0; }
  /** How long the current hold has lasted. */
  elapsed(): number { return this.held ? Date.now() - this.since : 0; }

  /** Takes the lock, or names the next piece of work in `who` while it is held. */
  async acquire(what: string): Promise<void> {
    if (this.held) {
      let who = '';
      try { who = readFileSync(join(this.dir, 'who'), 'utf8').trim(); } catch { /* gone */ }
      if (who !== this.line) throw new Error('qualify-072: the heavy lock changed hands during a hold');
      const line = `${this.owner}: ${what}, pid ${process.pid}, held since ${new Date(this.since).toString()}`;
      writeFileSync(join(this.dir, 'who'), line + '\n');
      this.line = line;
      return;
    }
    const t0 = Date.now();
    for (;;) {
      try {
        mkdirSync(this.dir);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        await sleep(this.poll);
      }
    }
    this.line = `${this.owner}: ${what}, pid ${process.pid}, ${new Date().toString()}`;
    this.since = Date.now();
    writeFileSync(join(this.dir, 'who'), this.line + '\n');
    this.waitedMs += this.since - t0;
    this.holds++;
  }

  /** Removes the lock if it still names this holder; returns false when another line had replaced it. */
  release(): boolean {
    if (!this.held) return true;
    this.heldMs += Date.now() - this.since;
    this.since = 0;
    let who = '';
    try { who = readFileSync(join(this.dir, 'who'), 'utf8').trim(); } catch { /* gone */ }
    if (who !== this.line) {
      if (who) console.error(`qualify-072: the lock now names "${who}"; left in place`);
      return false;
    }
    rmSync(this.dir, { recursive: true, force: true });
    return true;
  }
}

// ---- the GPU manifest in groups ----

export interface GpuGroup { name: string; ids: string[]; backend: Backend; runs: PlannedRun[] }

const runKey = (run: PlannedRun): string => `${run.id} ${run.backend} ${run.params}`;

/**
 * The manifest split into groups that a separate `gpu-pass --only … --backend …` call each can select: `--only`
 * also matches a case by its page, so every case of a page stays in one group, and the GI fixtures share one
 * build. Throws unless the groups together select every planned run exactly once.
 */
export function gpuGroups(): GpuGroup[] {
  const byPage = new Map<string, string[]>();
  for (const entry of GPU_CASES) {
    const key = entry.gi ? 'gi' : entry.page.replace(/^examples\//, '').replace(/(\/index)?\.html$/, '').replace('/', '-');
    byPage.set(key, [...byPage.get(key) ?? [], entry.id]);
  }
  // WebGPU and the engine's own choice first, then WebGL 2.
  const groups: GpuGroup[] = [];
  for (const backend of ['webgpu', 'auto', 'webgl2'] as const) {
    for (const [key, ids] of byPage) {
      const runs = planGpuPass(ids).filter(run => run.backend === backend);
      if (runs.length) groups.push({ name: `${key}-${backend}`, ids, backend, runs });
    }
  }
  const full = planGpuPass().map(runKey).sort();
  const covered = groups.flatMap(group => group.runs.map(runKey)).sort();
  if (full.length !== covered.length || full.some((key, i) => key !== covered[i])) {
    throw new Error('qualify-072: the GPU groups do not select the manifest exactly once');
  }
  return groups;
}

/** Keys anywhere under `value` named `name`, with their paths, for numbers above zero or non-empty arrays. */
export function findNonZero(value: unknown, name: string, path = ''): { path: string; value: unknown }[] {
  if (!value || typeof value !== 'object') return [];
  const found: { path: string; value: unknown }[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const here = path ? `${path}.${key}` : key;
    if (key === name && ((typeof child === 'number' && child > 0) || (Array.isArray(child) && child.length > 0))) found.push({ path: here, value: child });
    else found.push(...findNonZero(child, name, here));
  }
  return found;
}

// ---- the reference suite ----

/**
 * SHA-256 of the concatenation of the Zorza pictures, `<case>/zorza.png`, sorted by that relative path in code
 * point order (docs/development/status-0.7.1.md). `files` maps each relative path to its absolute file.
 */
export function pictureDigest(files: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256');
  for (const rel of [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) hash.update(readFileSync(files.get(rel)!));
  return hash.digest('hex');
}

// ---- the Node suite ----

export interface TapTotals { tests: number; pass: number; fail: number; cancelled: number; skipped: number; todo: number; failures: string[]; skips: string[] }

/** The totals a TAP run prints at its end, with the names of failed and skipped tests. */
export function tapTotals(tap: string): TapTotals {
  const totals: TapTotals = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, failures: [], skips: [] };
  for (const line of tap.split('\n')) {
    const m = /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(line);
    if (m) totals[m[1] as 'tests'] = Number(m[2]);
    const failed = /^\s*not ok \d+ - (.*)$/.exec(line);
    if (failed && !/# TODO/.test(failed[1])) totals.failures.push(failed[1]);
    const skipped = /^\s*ok \d+ - (.*) # SKIP(.*)$/.exec(line);
    if (skipped) totals.skips.push(`${skipped[1]}:${skipped[2]}`);
  }
  return totals;
}

const chunk = <T>(list: readonly T[], parts: number): T[][] => {
  const size = Math.ceil(list.length / parts);
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
};

// ---- running ----

const lock = new HeavyLock();
let child: ChildProcess | null = null;

// A stop ends the running group's whole process group (its pages and their browsers) and gives up the lock only
// once they have exited, or after 15 s and a SIGKILL.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    const p = child, finish = (): void => { lock.release(); process.exit(130); };
    if (!p?.pid) return finish();
    const group = -p.pid;
    const timer = setTimeout(() => {
      try { process.kill(group, 'SIGKILL'); } catch { /* already gone */ }
      finish();
    }, 15000);
    p.once('close', () => {
      clearTimeout(timer);
      // The group's other members may outlive its leader.
      try { process.kill(group, 'SIGKILL'); } catch { /* already gone */ }
      finish();
    });
    try { process.kill(group, 'SIGTERM'); } catch { /* already gone */ }
  });
}
process.on('exit', () => lock.release());

/** Runs a command in its own process group, copying its output to the console and to `log`. */
function run(file: string, args: string[], log: string, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; output: string }> {
  mkdirSync(dirname(log), { recursive: true });
  const out = createWriteStream(log);
  out.write(`$ ${[file, ...args].join(' ')}\n`);
  return new Promise((done) => {
    let output = '';
    const p = spawn(file, args, { cwd: ROOT, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child = p;
    const copy = (chunk: Buffer, to: NodeJS.WriteStream): void => { output += chunk.toString(); out.write(chunk); to.write(chunk); };
    p.stdout!.on('data', (c: Buffer) => copy(c, process.stdout));
    p.stderr!.on('data', (c: Buffer) => copy(c, process.stderr));
    p.on('error', (error) => { output += `\n${error.message}\n`; });
    p.on('close', (code) => { child = null; out.end(() => done({ code, output })); });
  });
}

interface Step { name: string; started: string; load: number[]; ms: number; code: number | null }

// A completed failure remains evidence on resume. A later interrupted attempt must never
// inherit the earlier attempt's completion flag, even if a stale artifact survived.
export function finished(steps: readonly Step[], name: string): boolean {
  return Number.isInteger(steps.findLast(step => step.name === name)?.code);
}

interface RunInputs {
  commit: string;
  frames: string;
  chrome: string;
  gpu: string[];
  models: string[][];
  tests: string[][];
}
interface RunState {
  version: 1;
  id: string;
  inputs: RunInputs;
  steps: Step[];
  lock: { heldMs: number; waitedMs: number; holds: number };
}

/** A run only reuses evidence from its own complete, pinned checkpoint. */
export function resumeState(saved: unknown, inputs: RunInputs): RunState {
  const state = saved as Partial<RunState> | null;
  if (state?.version !== 1 || typeof state.id !== 'string' || !/^[a-f0-9]{12}$/.test(state.id)
      || !Array.isArray(state.steps) || !state.lock) {
    throw new Error('qualify-072: no compatible checkpoint; start a fresh run in another --out');
  }
  if (state.inputs?.commit !== inputs.commit) {
    throw new Error(`qualify-072: checkpoint was measured at ${state.inputs?.commit ?? 'an unknown commit'}, current HEAD is ${inputs.commit}`);
  }
  if (JSON.stringify(state.inputs) !== JSON.stringify(inputs)) {
    throw new Error('qualify-072: checkpoint has a different browser or group plan; start a fresh run in another --out');
  }
  return state as RunState;
}

/** A truncated TAP stream never stands in for a finished Node group. */
export function completeTap(tap: string): boolean {
  const summaries = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
  if (!summaries.every(key => tap.match(new RegExp(`^# ${key} \\d+$`, 'gm'))?.length === 1)) return false;
  const totals = tapTotals(tap);
  return totals.tests > 0 && totals.tests === totals.pass + totals.fail + totals.cancelled + totals.skipped + totals.todo;
}

/** Hardware preflight skips are terminal outcomes too, but every manifest case must appear exactly once. */
export function completeGpuGroup(report: any, group: GpuGroup): boolean {
  if (!Array.isArray(report?.outcomes) || !Array.isArray(report.skipped)) return false;
  const rows = [...report.outcomes, ...report.skipped];
  if (rows.some(row => !row || typeof row.id !== 'string')) return false;
  const actual = rows.map(runKey).sort();
  const expected = group.runs.map(runKey).sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function completeQuality(report: any, models: readonly string[], name: string, backend: QualityBackend): boolean {
  if (!Array.isArray(report?.models) || report.meta?.name !== name || report.meta.zorzaBackend !== backend) return false;
  const actual: string[] = report.models.map((m: { name: string } | null) => m?.name ?? '').sort();
  const expected = [...models].sort();
  return actual.length === expected.length && actual.every((name, i) => name === expected[i]);
}

function qualityRun(id: string, backend: string, chunk: number): string {
  return `q072-${id}-${backend}-${chunk}`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    steps: { type: 'string', default: 'build,gpu,quality,node' },
    frames: { type: 'string', default: '300' },
    out: { type: 'string', default: join(ROOT, '.shots', 'qualify-072') },
    hold: { type: 'string', default: '300' },
    'yield': { type: 'string', default: '30' },
    'quality-chunk': { type: 'string', default: '4' },
    'node-chunks': { type: 'string', default: '10' },
    resume: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
  } });
  const steps = new Set(values.steps.split(','));
  for (const s of steps) if (!['build', 'gpu', 'quality', 'node'].includes(s)) throw new Error(`qualify-072: unknown step ${s}`);
  for (const [key, number] of Object.entries({
    frames: Number(values.frames), hold: Number(values.hold), yield: Number(values.yield),
    'quality-chunk': Number(values['quality-chunk']), 'node-chunks': Number(values['node-chunks']),
  })) if (!Number.isSafeInteger(number) || number < 1) throw new Error(`qualify-072: --${key} must be a positive integer`);
  const yieldMs = Math.max(20, Number(values.yield)) * 1000, holdMs = Math.min(420, Number(values.hold)) * 1000;
  const out = resolve(values.out);
  const groups = gpuGroups();
  const { MODELS } = await import(pathToFileURL(join(ROOT, 'bench', 'quality', 'models.ts')).href) as { MODELS: readonly { name: string; calibration?: boolean }[] };
  // Small runs, each judged with the tolerance of the archived full run (TOLERANCE_RUN); the summary also derives the
  // tolerance this pass's twelve calibration models give, as one full run would.
  const qualityChunks = chunk(MODELS.map(m => m.name), Math.ceil(MODELS.length / Number(values['quality-chunk'])));
  const testFiles = globSync('test/**/*.test.ts', { cwd: ROOT }).sort();
  const nodeChunks = chunk(testFiles, Number(values['node-chunks']));
  if (values['dry-run']) {
    console.log(`GPU: ${groups.reduce((n, g) => n + g.runs.length, 0)} runs of ${GPU_CASES.length} cases in ${groups.length} groups`);
    for (const g of groups) console.log(`  ${g.name}: --only ${g.ids.join(',')} --backend ${g.backend} (${g.runs.length})`);
    console.log(`Quality: ${MODELS.length} models per backend in ${qualityChunks.length} runs: ${qualityChunks.map(c => c.length).join(', ')}`);
    console.log(`Node: ${testFiles.length} files in ${nodeChunks.length} groups`);
    return;
  }
  mkdirSync(out, { recursive: true });
  const git = (...args: string[]): string => {
    const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr.trim());
    return result.stdout.trim();
  };
  const commit = git('rev-parse', 'HEAD');
  const dirty = git('status', '--porcelain', '--untracked-files=no');
  const chrome = await import(pathToFileURL(join(ROOT, 'tools', 'chrome.ts')).href) as { CHROME: string };
  const chromeVersion = spawnSync(chrome.CHROME, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? '?';
  const measuredPaths = ['src', 'shaders', 'examples', 'bench', 'tools', 'test', 'package.json', 'package-lock.json'];
  if (git('status', '--porcelain', '--', ...measuredPaths, ':(exclude)*.md', ':(exclude)bench/results')) {
    throw new Error('qualify-072: commit the engine, fixture, test and harness inputs before measuring');
  }
  const inputs: RunInputs = {
    commit, frames: values.frames, chrome: chromeVersion, gpu: groups.flatMap(group => group.runs.map(runKey)),
    models: qualityChunks, tests: nodeChunks,
  };
  const path = join(out, 'steps.json');
  const checkpoint = values.resume ? resumeState(readJson(path), inputs) : {
    version: 1 as const, id: randomUUID().replaceAll('-', '').slice(0, 12), inputs, steps: [],
    lock: { heldMs: 0, waitedMs: 0, holds: 0 },
  };
  const stepLog: Step[] = checkpoint.steps;
  if (!values.resume) {
    // GPU and Node artifacts are private to the output directory. Quality invocations have run-specific names.
    for (const dir of ['gpu', 'node', 'quality']) {
      if (steps.has(dir)) rmSync(join(out, dir), { recursive: true, force: true });
    }
    for (const file of ['summary.json', 'summary.md']) rmSync(join(out, file), { force: true });
  }
  lock.heldMs = checkpoint.lock.heldMs;
  lock.waitedMs = checkpoint.lock.waitedMs;
  lock.holds = checkpoint.lock.holds;
  const writeCheckpoint = (): void => {
    checkpoint.lock = { heldMs: lock.heldMs + lock.elapsed(), waitedMs: lock.waitedMs, holds: lock.holds };
    const pending = `${path}.tmp-${process.pid}`;
    writeFileSync(pending, JSON.stringify(checkpoint, null, 1));
    renameSync(pending, path);
  };
  writeCheckpoint();

  /**
   * Runs one group under the lock. The current hold continues only if the group is expected to end within holdMs of
   * taking the lock; otherwise the lock goes back first, and it is asked for again yieldMs after it went back.
   */
  let released = 0;
  const group = async (name: string, estimateMs: number, body: () => Promise<number | null>): Promise<number> => {
    if (lock.held && lock.elapsed() + estimateMs > holdMs) {
      lock.release();
      released = Date.now();
    }
    if (!lock.held) {
      const wait = released + yieldMs - Date.now();
      if (wait > 0) await sleep(wait);
    }
    await lock.acquire(name);
    const t0 = Date.now(), load = loadavg().map(v => Math.round(v * 100) / 100), started = new Date().toISOString();
    let code: number | null = null;
    try {
      code = await body();
    } finally {
      const ms = Date.now() - t0, held = lock.elapsed();
      stepLog.push({ name, started, load, ms, code });
      console.log(`qualify-072: ${name}: exit ${code}, ${Math.round(ms / 1000)} s; lock held ${Math.round(held / 1000)} s in this hold${held > 480000 ? ' (over 8 minutes)' : ''}; load ${load.join(' ')}`);
      writeCheckpoint();
    }
    return Date.now() - t0;
  };
  // The longest time seen per page run, reference model and Node group: a group's estimate.
  let pageMs = 30000, modelMs = 60000, nodeMs = 180000;
  try {
    if (steps.has('build') || steps.has('gpu')) {
      await group('build (node tools/build.ts)', 60000, async () => (await run(process.execPath, ['tools/build.ts'], join(out, 'build.log'))).code);
      if (stepLog.at(-1)?.code !== 0) throw new Error('qualify-072: the build failed, see build.log');
    }

    if (steps.has('gpu')) {
      for (const g of groups) {
        const dir = join(out, 'gpu', g.name);
        const name = `GPU ${g.name}, ${g.runs.length} runs at ${values.frames} frames`;
        const saved = readJson(join(dir, 'summary.json'));
        if (finished(stepLog, name) && saved?.commit === commit && completeGpuGroup(saved, g)) continue;
        rmSync(join(dir, 'summary.json'), { force: true });
        const ms = await group(name, g.runs.length * pageMs, async () =>
          (await run(process.execPath, ['tools/gpu-pass.ts', '--only', g.ids.join(','), '--backend', g.backend, '--frames', values.frames, '--out', dir], join(dir, 'gpu-pass.log'))).code);
        pageMs = Math.max(pageMs, ms / g.runs.length);
      }
    }

    if (steps.has('quality')) {
      // Build once before this invocation's first pending group. The shared build directory may have changed.
      let built = false;
      for (const backend of ['webgpu', 'webgl2'] as const) {
        for (const [k, models] of qualityChunks.entries()) {
          const name = qualityRun(checkpoint.id, backend, k);
          const title = `reference suite ${name}, ${models.length} models`;
          const report = join(ROOT, 'bench', '.runs', name, 'quality', 'report.json');
          if (finished(stepLog, title) && completeQuality(readJson(report), models, name, backend)) continue;
          if (!built) {
            await group('reference suite build (tools/bench.ts --build-only)', 180000, async () =>
              (await run(process.execPath, ['tools/bench.ts', '--suite', 'quality', '--build-only'], join(out, 'quality', 'build.log'))).code);
            if (stepLog.at(-1)?.code !== 0) throw new Error('qualify-072: the reference build failed, see quality/build.log');
            built = true;
          }
          rmSync(report, { force: true });
          const ms = await group(title, models.length * modelMs, async () => (await run(process.execPath, ['tools/bench.ts',
            '--suite', 'quality', '--zorza-backend', backend, '--models', models.join(','), '--out', name,
            '--tolerance-from', TOLERANCE_RUN, '--skip-build'], join(out, 'quality', `${name}.log`))).code);
          modelMs = Math.max(modelMs, ms / models.length);
        }
      }
    }

    if (steps.has('node')) {
      const pack = join(ROOT, 'bench', '.data', 'quality', 'Fox.bin');
      if (!existsSync(pack)) throw new Error(`qualify-072: ${pack} is missing; run the quality step first`);
      for (const [k, files] of nodeChunks.entries()) {
        const tap = join(out, 'node', `group-${k}.tap`);
        const title = `Node suite group ${k + 1}/${nodeChunks.length}, ${files.length} files`;
        if (finished(stepLog, title) && existsSync(tap) && completeTap(readFileSync(tap, 'utf8'))) continue;
        nodeMs = Math.max(nodeMs, await group(title, nodeMs, async () =>
          (await run(process.execPath, ['--test', '--test-concurrency=3', '--test-reporter=tap', ...files], tap, { ...process.env, ZORZA_TEST_PACK: pack })).code));
      }
    }
  } finally {
    lock.release();
  }

  writeCheckpoint();
  const result = writeSummary({ id: checkpoint.id, out, commit, dirty, frames: values.frames, chromeVersion,
    groups, qualityChunks, nodeChunks, steps: stepLog, selected: steps });
  console.log(`qualify-072: selected steps ${result.status}, wrote ${join(out, 'summary.md')}`);
  process.exitCode = result.exitCode;
}

// ---- the summary ----

interface SummaryInput {
  id: string; out: string; commit: string; dirty: string; frames: string; chromeVersion: string;
  groups: GpuGroup[]; qualityChunks: string[][]; nodeChunks: string[][]; steps: Step[]; selected: ReadonlySet<string>;
}

const readJson = (file: string): any => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

function stage(selected: boolean) {
  return { selected, failures: [] as string[], incomplete: [] as string[], notes: [] as string[] };
}
type Stage = ReturnType<typeof stage>;

function status(stage: Stage) {
  return !stage.selected ? 'not-selected' : stage.failures.length ? 'failed' : stage.incomplete.length ? 'incomplete' : 'complete';
}

// The suite stores RGB hashes, while the 0.7.1 digest covers the encoded PNG files.
// Validate this run's pictures independently of the hardware-specific historical digest.
function matchesPicture(file: string, hash: string): boolean {
  try {
    const png = readFileSync(file);
    if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || png.subarray(-12).toString('hex') !== '0000000049454e44ae426082'
        || png.readUInt32BE(16) !== 1280 || png.readUInt32BE(20) !== 960) return false;
    return createHash('sha256').update(decodePng(png).rgb).digest('hex') === hash;
  } catch { return false; }
}

export function writeSummary(s: SummaryInput, root = ROOT) {
  const stages = { build: stage(s.selected.has('build')), gpu: stage(s.selected.has('gpu')),
    quality: stage(s.selected.has('quality')), node: stage(s.selected.has('node')) };
  const latest = new Map(s.steps.map(step => [step.name, step]));
  const recorded = (stage: Stage, name: string): boolean => {
    const step = latest.get(name);
    if (step?.code === null) stage.failures.push(`${name} interrupted`);
    else if (!Number.isInteger(step?.code)) stage.incomplete.push(`Missing exit status for ${name}`);
    else if (step?.code !== 0) stage.failures.push(`${name} exited with ${step?.code}`);
    return Number.isInteger(step?.code);
  };
  if (stages.build.selected || stages.gpu.selected) {
    recorded(stages.build.selected ? stages.build : stages.gpu, 'build (node tools/build.ts)');
  }
  if (stages.quality.selected) recorded(stages.quality, 'reference suite build (tools/bench.ts --build-only)');
  // GPU: every completed outcome, and what the pass itself does not judge.
  const outcomes: any[] = [], notes: any[] = [];
  const missingGroups: string[] = [], skipped: PlannedRun[] = [];
  for (const g of s.groups) {
    const dir = join(s.out, 'gpu', g.name);
    const summary = readJson(join(dir, 'summary.json'));
    if (!recorded(stages.gpu, `GPU ${g.name}, ${g.runs.length} runs at ${s.frames} frames`) || summary?.commit !== s.commit ||
        !completeGpuGroup(summary, g)) { missingGroups.push(g.name); continue; }
    skipped.push(...summary.skipped);
    for (const o of summary.outcomes) {
      const id = `${o.id}-${o.backend}`;
      const report = readJson(join(dir, id + '.json')) ?? {};
      const failed = report.stats?.failed;
      const failure = o.ok === false || report.ok === false || report.gpuErrors?.count > 0 || (Array.isArray(failed) ? failed.length : failed) > 0;
      if (failure) stages.gpu.failures.push(id);
      else if (o.ok !== true || report.ok !== true || report.page !== o.page || report.frames !== Number(s.frames) ||
          report.frameIntervalMs?.count !== Number(s.frames) || report.gpuErrors?.count !== 0) {
        stages.gpu.incomplete.push(`Missing or invalid shot for ${id}`);
        continue;
      }
      // The shot's adapter probe describes WebGPU even on WebGL pages.
      if (report.adapter?.fallback === true && (o.started ?? o.backend) === 'webgpu') {
        stages.gpu.incomplete.push(`Software WebGPU adapter on ${id}`);
      }
      const late = findNonZero(report.stats, 'lateCompiles');
      const pending = [...findNonZero(report.stats, 'pending'), ...findNonZero(report.stats, 'skipped')];
      outcomes.push({
        id: o.id, backend: o.backend, ok: !failure,
        checks: o.checks, error: o.error || report.error || '', group: g.name, commit: summary.commit,
        heapGrowth: report.heap?.growthBytes ?? null, backingGrowth: report.heap?.backingStoreGrowthBytes ?? null,
        gpuErrors: report.gpuErrors?.count ?? null, consoleWarnings: report.console?.warnings?.length ?? null,
        lateCompiles: late, pending, frames: report.pageFrames ?? null, p99: report.frameIntervalMs?.p99 ?? null,
        load: report.machine?.loadavg ?? null,
      });
      if (late.length || pending.length) notes.push({ id: o.id, backend: o.backend, late, pending });
    }
  }
  const gpu: Record<string, { passed: number; total: number }> = {};
  for (const o of outcomes) {
    gpu[o.backend] ??= { passed: 0, total: 0 };
    gpu[o.backend].total++;
    if (o.ok) gpu[o.backend].passed++;
  }
  const planned = s.groups.reduce((n, g) => n + g.runs.length, 0);
  if (missingGroups.length) stages.gpu.incomplete.push(`${missingGroups.length} missing or invalid groups`);
  if (skipped.length) stages.gpu.incomplete.push(`${skipped.length} hardware preflight skips`);
  if (!planned || outcomes.length !== planned) stages.gpu.incomplete.push(`${outcomes.length}/${planned} GPU runs recorded`);

  // Reference suite: digests over the union of the runs of each backend.
  const quality: Record<string, unknown> = {};
  const hashes = new Set<string>();
  const engines = ['zorza', 'three-webgpu', 'babylon-webgpu'];
  for (const backend of ['webgpu', 'webgl2'] as QualityBackend[]) {
    const files = new Map<string, string>();
    const models: Record<string, { verdict: string; hash: string | null; pack: boolean }> = {};
    let engineHash: string | null = null, used: unknown = null;
    // The tolerance one full run would derive: the largest reference-to-reference distance on the calibration models.
    const derived = { mean: 0, local: 0, models: 0 };
    for (const k of s.qualityChunks.keys()) {
      const name = qualityRun(s.id, backend, k);
      if (!recorded(stages.quality, `reference suite ${name}, ${s.qualityChunks[k].length} models`)) continue;
      const dir = join(root, 'bench', '.runs', name, 'quality');
      const report = readJson(join(dir, 'report.json'));
      if (!completeQuality(report, s.qualityChunks[k], name, backend)) {
        stages.quality.incomplete.push(`Missing or invalid model report for ${name}`);
        continue;
      }
      const meta = report.meta;
      if (typeof meta.engineHash !== 'string' || !meta.engineHash.trim() ||
          meta.size?.width !== 1280 || meta.size?.height !== 960 ||
          !Array.isArray(meta.engines) || meta.engines.join() !== engines.join()) {
        stages.quality.incomplete.push(`Invalid engine, size or references for ${name}`);
      } else {
        hashes.add(meta.engineHash);
        engineHash ??= meta.engineHash;
      }
      used ??= report.tolerance ? { mean: report.tolerance.mean, local: report.tolerance.local, source: report.tolerance.source } : null;
      // Only the pictures this run's reports took: a model without one leaves the digest incomplete.
      for (const m of report.models ?? []) {
        const z = m.engines?.zorza;
        const refs = m.calibration ? m.comparisons?.['three-webgpu~babylon-webgpu'] : undefined;
        if (refs && typeof refs.coveredMad === 'number') {
          derived.mean = Math.max(derived.mean, refs.coveredMad);
          derived.local = Math.max(derived.local, refs.worstTile);
          derived.models++;
        }
        models[m.name] = { verdict: m.verdict?.overall ?? '?', hash: z?.hash ?? null, pack: m.pack?.ok === true };
        const label = `${m.name} on ${backend}`;
        if (m.pack?.ok === false) stages.quality.failures.push(`Pack failed for ${label}`);
        else if (m.pack?.ok !== true || !m.verdict?.overall) stages.quality.incomplete.push(`Incomplete comparison for ${label}`);
        for (const engine of engines) {
          const rendered = m.engines?.[engine];
          const image = join(dir, 'shots', m.name, engine + '.png');
          if (rendered?.ok === false) stages.quality.failures.push(`${engine} failed for ${label}`);
          else if (rendered?.ok !== true || typeof rendered.shot !== 'string' ||
              join(root, rendered.shot) !== image || !matchesPicture(image, rendered.hash)) {
            stages.quality.incomplete.push(`Missing or corrupt ${engine} picture for ${label}`);
          } else if (engine === 'zorza') files.set(`${m.name}/zorza.png`, image);
        }
      }
    }
    const expected = s.qualityChunks.flat().length;
    const digest = files.size ? pictureDigest(files) : null;
    if (!expected || files.size !== expected) stages.quality.incomplete.push(`${backend}: ${files.size}/${expected} pictures`);
    else if (digest !== DIGESTS_071[backend]) stages.quality.notes.push(`${backend} differs from the 0.7.1 Apple digest. Review on matching hardware.`);
    quality[backend] = {
      pictures: files.size, expected, complete: files.size === expected, digest, digest071: DIGESTS_071[backend],
      same: files.size === expected && digest === DIGESTS_071[backend], engineHash, tolerance: { used, derived }, models,
    };
  }
  if (hashes.size > 1) stages.quality.incomplete.push('Engine hashes differ between reference groups');
  // tools/bench.ts labels --skip-build reports with the tree hash and an explicit reuse warning.
  if ([...hashes].some(h => h.startsWith('unknown'))) stages.quality.notes.push('The reference suite reused a browser build. Review its build log.');

  // Node suite.
  const node = { files: s.nodeChunks.flat().length, groups: [] as (TapTotals & { group: number })[], total: { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 } };
  for (const k of s.nodeChunks.keys()) {
    const tap = join(s.out, 'node', `group-${k}.tap`);
    const title = `Node suite group ${k + 1}/${s.nodeChunks.length}, ${s.nodeChunks[k].length} files`;
    if (!recorded(stages.node, title) || !existsSync(tap)) continue;
    const raw = readFileSync(tap, 'utf8');
    if (!completeTap(raw)) continue;
    const t = tapTotals(raw);
    if (t.fail || t.cancelled) stages.node.failures.push(`${title} reported ${t.fail} failed and ${t.cancelled} cancelled`);
    node.groups.push({ group: k, ...t });
    for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'] as const) node.total[key] += t[key];
  }
  if (!s.nodeChunks.length || node.groups.length !== s.nodeChunks.length) {
    stages.node.incomplete.push(`${node.groups.length}/${s.nodeChunks.length} complete TAP reports`);
  }
  if (node.total.skipped || node.total.todo) stages.node.notes.push(`${node.total.skipped} skipped tests, ${node.total.todo} todo`);

  const results = Object.entries(stages).map(([name, entry]) => ({
    name, status: status(entry), ...(entry.selected ? entry : stage(false)),
  }));
  const exitCode = results.some(r => r.status === 'failed') ? 1 : results.some(r => r.status === 'incomplete') ? 2 : 0;
  const result = { exitCode, status: exitCode === 1 ? 'failed' : exitCode === 2 ? 'incomplete' : 'complete', stages: results };
  const heldMs = s.steps.reduce((n, step) => n + step.ms, 0);
  const loads = s.steps.map(step => step.load[0]);
  const summary = {
    commit: s.commit, dirty: s.dirty || null, chrome: s.chromeVersion, cpu: cpus()[0]?.model, memory: totalmem(), nodeVersion: process.version,
    finished: new Date().toISOString(),
    load: loads.length ? { min: Math.min(...loads), max: Math.max(...loads), mean: Math.round(loads.reduce((a, b) => a + b, 0) / loads.length * 10) / 10 } : null,
    lock: { heldMs: lock.heldMs, waitedMs: lock.waitedMs, holds: lock.holds, groupMs: heldMs },
    gpu: { planned, cases: GPU_CASES.length, ran: outcomes.length, byBackend: gpu, missingGroups, skipped, failures: outcomes.filter(o => !o.ok), notes, outcomes },
    quality, node, steps: s.steps, result,
  };
  writeFileSync(join(s.out, 'summary.json'), JSON.stringify(summary, null, 1));

  const q = quality as Record<QualityBackend, { pictures: number; expected: number; digest: string | null; same: boolean; models: Record<string, { verdict: string }> }>;
  // Not judged by any rule here: the largest heap and backing store growth over the run, for a leak to be rerun at fewer frames.
  const heapTop = outcomes.filter(o => typeof o.heapGrowth === 'number').sort((a, b) => b.heapGrowth - a.heapGrowth).slice(0, 10);
  const md = [
    `# 0.7.2 qualification, first pass`, '',
    `**Selected steps: ${result.status} (exit ${exitCode}).** Details below include earlier steps from this checkpoint.`, '',
    ...results.map(r => {
      const details = [...r.failures, ...r.incomplete, ...r.notes];
      if (details.length > 4) details.splice(3, details.length, `${details.length - 3} more in summary.json`);
      return `- **${r.name}** ${r.status}. ${details.join('. ')}`.trimEnd();
    }), '',
    `Commit \`${s.commit}\`${s.dirty ? ' with uncommitted changes' : ''}. ${s.chromeVersion}, ${summary.cpu}, Node ${process.version}. Finished ${summary.finished}.`,
    `Load average (1 min) at the start of each group: ${summary.load ? `${summary.load.min} to ${summary.load.max}, mean ${summary.load.mean}` : 'n/a'}. Lock held ${Math.round(lock.heldMs / 60000)} min in ${lock.holds} holds; waited ${Math.round(lock.waitedMs / 60000)} min.`, '',
    `## GPU manifest`, '',
    `${planned} planned runs of ${GPU_CASES.length} cases; ${outcomes.length} ran.${missingGroups.length && stages.gpu.selected ? ` Missing groups: ${missingGroups.join(', ')}.` : ''}`, '',
    ...(skipped.length ? [...skipped.map(r => `- Hardware preflight skipped \`${r.id}\` on ${r.backend}.`), ''] : []),
    '| Backend | Passed |', '| --- | ---: |',
    ...Object.entries(gpu).map(([b, r]) => `| ${b} | ${r.passed}/${r.total} |`), '',
    ...(summary.gpu.failures.length ? ['Failures:', '', ...summary.gpu.failures.map((o: any) => `- \`${o.id}\` ${o.backend}: ${o.error}`), ''] : []),
    ...(notes.length ? ['Late compiles, pending or skipped checks reported in `stats`:', '', ...notes.map((n: any) => `- \`${n.id}\` ${n.backend}: ${[...n.late, ...n.pending].map((x: any) => `${x.path} = ${JSON.stringify(x.value).slice(0, 120)}`).join('; ')}`), ''] : []),
    'Largest heap growth over the run (JS heap plus backing stores, between forced collections; not judged):', '',
    ...heapTop.map((o: any) => `- \`${o.id}\` ${o.backend}: ${o.heapGrowth} B (backing stores ${o.backingGrowth} B)`), '',
    `## Reference suite`, '',
    '| Backend | Pictures | Digest | 0.7.1 digest | Same |', '| --- | ---: | --- | --- | --- |',
    ...(['webgpu', 'webgl2'] as const).map(b => `| ${b} | ${q[b].pictures}/${q[b].expected} | \`${q[b].digest ?? '–'}\` | \`${DIGESTS_071[b]}\` | ${q[b].same ? 'yes' : 'no'} |`), '',
    ...(['webgpu', 'webgl2'] as const).map(b => `Verdicts on ${b}: ${Object.entries(Object.values(q[b].models).reduce((acc: Record<string, number>, m) => ({ ...acc, [m.verdict]: (acc[m.verdict] ?? 0) + 1 }), {})).map(([v, n]) => `${n} ${v}`).join(', ') || 'none'}.`), '',
    `## Node suite`, '',
    `${node.files} files in ${node.groups.length}/${s.nodeChunks.length} groups: ${node.total.tests} tests, ${node.total.pass} passed, ${node.total.fail} failed, ${node.total.cancelled} cancelled, ${node.total.skipped} skipped, ${node.total.todo} todo.`,
    ...node.groups.flatMap(g => [...g.failures.map(f => `- failed: ${f}`), ...g.skips.map(f => `- skipped: ${f}`)]), '',
    `## Groups under the lock`, '',
    '| Group | Started | Load (1, 5, 15 min) | Seconds | Exit |', '| --- | --- | --- | ---: | ---: |',
    ...s.steps.map(step => `| ${step.name} | ${step.started} | ${step.load.join(', ')} | ${Math.round(step.ms / 1000)} | ${step.code ?? '–'} |`), '',
  ].join('\n');
  writeFileSync(join(s.out, 'summary.md'), md);
  return result;
}

if (import.meta.main) await main();
