// Runs the 0.7.2 release evidence that needs no quiet machine and writes one summary:
//   1. the full GPU case manifest (tools/gpu-pass-cases.ts) at 300 frame intervals on both backends;
//   2. the 51-model reference suite per backend (tools/bench.ts --suite quality) and the two Zorza digests,
//      against the 0.7.1 digests in docs/development/status-0.7.1.md;
//   3. the Node suite with the skinned Fox pack the reference suite writes.
// Every step runs in groups, and each group takes the machine's shared heavy lock (/tmp/zorza-heavy.lock.d), so
// the lock is held for a few minutes at a time and released between groups, also when a command fails.
//
//   node tools/qualify-072.ts [--steps build,gpu,quality,node] [--frames 300] [--out .shots/qualify-072]
//     [--budget 540] [--resume] [--dry-run]
//
// Nothing here is timed: cold load, heap windows and the render workloads need a quiet machine and are not run.
// The summary is <out>/summary.json and <out>/summary.md. The GPU groups write under <out>/gpu/<group>/, the
// reference runs under bench/.runs/q072-<backend>-<k>/quality/, and the Node groups under <out>/node/.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, globSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { GPU_CASES, planGpuPass, type Backend, type PlannedRun } from './gpu-pass-cases.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The 0.7.1 digests of the 51 Zorza pictures per backend (docs/development/status-0.7.1.md). */
export const DIGESTS_071 = {
  webgpu: '0a91d251d1eada08a709277bcede645a3fcdd98fe95e3fc36055fefb4f02256a',
  webgl2: '8297c7cbdeb9cdee6e06ad632a0770f2b748a1da065781ee9da362b33a43b9e7',
} as const;
type QualityBackend = keyof typeof DIGESTS_071;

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

  async acquire(what: string): Promise<void> {
    if (this.held) return;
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
    const key = entry.gi ? 'gi' : entry.page.replace(/^examples\//, '').replace(/\/index\.html$/, '');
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

function stopChild(): void {
  if (child?.pid) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    stopChild();
    lock.release();
    process.exit(130);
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
    p.on('close', (code) => { child = null; out.end(); done({ code, output }); });
  });
}

interface Step { name: string; started: string; load: number[]; ms: number; code: number | null }

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    steps: { type: 'string', default: 'build,gpu,quality,node' },
    frames: { type: 'string', default: '300' },
    out: { type: 'string', default: join(ROOT, '.shots', 'qualify-072') },
    budget: { type: 'string', default: '540' },
    'yield': { type: 'string', default: '20' },
    'quality-chunk': { type: 'string', default: '7' },
    'node-chunks': { type: 'string', default: '6' },
    resume: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
  } });
  const steps = new Set(values.steps.split(','));
  for (const s of steps) if (!['build', 'gpu', 'quality', 'node'].includes(s)) throw new Error(`qualify-072: unknown step ${s}`);
  const budgetMs = Number(values.budget) * 1000, yieldMs = Number(values.yield) * 1000;
  const out = resolve(values.out);
  const groups = gpuGroups();
  const { MODELS } = await import(pathToFileURL(join(ROOT, 'bench', 'quality', 'models.ts')).href) as { MODELS: readonly { name: string; calibration?: boolean }[] };
  // The twelve calibration models run together, so their run derives the tolerance a full run would; the rest reuse it.
  const calibration = MODELS.filter(m => m.calibration).map(m => m.name);
  const qualityChunks = [calibration, ...chunk(MODELS.filter(m => !m.calibration).map(m => m.name), Math.ceil((MODELS.length - calibration.length) / Number(values['quality-chunk'])))];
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
  const git = (...args: string[]): string => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const commit = git('rev-parse', 'HEAD');
  const dirty = git('status', '--porcelain', '--untracked-files=no');
  const chrome = await import(pathToFileURL(join(ROOT, 'tools', 'chrome.ts')).href) as { CHROME: string };
  const chromeVersion = spawnSync(chrome.CHROME, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? '?';
  const stepLog: Step[] = [];

  /** Runs one group under the lock: keeps the lock while the group fits the budget, else yields it first. */
  const group = async (name: string, estimateMs: number, body: () => Promise<number | null>): Promise<number | null> => {
    if (lock.held && lock.elapsed() + estimateMs > budgetMs) {
      lock.release();
      await sleep(yieldMs);
    }
    await lock.acquire(name);
    const t0 = Date.now(), load = loadavg().map(v => Math.round(v * 100) / 100), started = new Date().toISOString();
    let code: number | null = null;
    try {
      code = await body();
    } finally {
      stepLog.push({ name, started, load, ms: Date.now() - t0, code });
      console.log(`qualify-072: ${name}: exit ${code}, ${Math.round((Date.now() - t0) / 1000)} s of work, lock held ${Math.round(lock.elapsed() / 1000)} s so far in this hold, load ${load.join(' ')}`);
      writeFileSync(join(out, 'steps.json'), JSON.stringify({ commit, steps: stepLog, lock: { heldMs: lock.heldMs + lock.elapsed(), waitedMs: lock.waitedMs, holds: lock.holds } }, null, 1));
    }
    return code;
  };
  // Per-run time estimates, refined as runs finish.
  let gpuRunMs = 30000, modelMs = 45000;

  try {
    if (steps.has('build')) await group('build (node tools/build.ts)', 60000, async () => (await run(process.execPath, ['tools/build.ts'], join(out, 'build.log'))).code);

    if (steps.has('gpu')) {
      for (const g of groups) {
        const dir = join(out, 'gpu', g.name);
        if (values.resume && existsSync(join(dir, 'summary.json'))) continue;
        await group(`GPU ${g.name}, ${g.runs.length} runs at ${values.frames} frames`, g.runs.length * gpuRunMs, async () => {
          const t0 = Date.now();
          const r = await run(process.execPath, ['tools/gpu-pass.ts', '--only', g.ids.join(','), '--backend', g.backend, '--frames', values.frames, '--out', dir], join(dir, 'gpu-pass.log'));
          gpuRunMs = Math.max(10000, (gpuRunMs + (Date.now() - t0) / g.runs.length) / 2);
          return r.code;
        });
      }
    }

    if (steps.has('quality')) {
      for (const backend of ['webgpu', 'webgl2'] as const) {
        for (const [k, models] of qualityChunks.entries()) {
          const name = `q072-${backend}-${k}`;
          if (values.resume && existsSync(join(ROOT, 'bench', '.runs', name, 'quality', 'report.json'))) continue;
          await group(`reference suite ${name}, ${models.length} models`, models.length * modelMs, async () => {
            const t0 = Date.now();
            const args = ['tools/bench.ts', '--suite', 'quality', '--zorza-backend', backend, '--models', models.join(','), '--out', name];
            if (k > 0) args.push('--tolerance-from', `q072-${backend}-0`);
            // One build serves every run: the backend is a page parameter.
            if (backend !== 'webgpu' || k > 0) args.push('--skip-build');
            const r = await run(process.execPath, args, join(out, 'quality', `${name}.log`));
            modelMs = Math.max(15000, (modelMs + (Date.now() - t0) / models.length) / 2);
            return r.code;
          });
        }
      }
    }

    if (steps.has('node')) {
      const pack = join(ROOT, 'bench', '.data', 'quality', 'Fox.bin');
      if (!existsSync(pack)) throw new Error(`qualify-072: ${pack} is missing; run the quality step first`);
      for (const [k, files] of nodeChunks.entries()) {
        const tap = join(out, 'node', `group-${k}.tap`);
        if (values.resume && existsSync(tap) && tapTotals(readFileSync(tap, 'utf8')).tests > 0) continue;
        await group(`Node suite group ${k + 1}/${nodeChunks.length}, ${files.length} files`, 120000, async () =>
          (await run(process.execPath, ['--test', '--test-concurrency=3', '--test-reporter=tap', ...files], tap, { ...process.env, ZORZA_TEST_PACK: pack })).code);
      }
    }
  } finally {
    lock.release();
  }

  writeSummary({ out, commit, dirty, chromeVersion, groups, qualityChunks, nodeChunks, steps: stepLog });
}

// ---- the summary ----

interface SummaryInput {
  out: string; commit: string; dirty: string; chromeVersion: string;
  groups: GpuGroup[]; qualityChunks: string[][]; nodeChunks: string[][]; steps: Step[];
}

const readJson = (file: string): any => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

function writeSummary(s: SummaryInput): void {
  // GPU: every outcome, and what the pass itself does not judge.
  const outcomes: any[] = [], notes: any[] = [];
  const missingGroups: string[] = [];
  for (const g of s.groups) {
    const summary = readJson(join(s.out, 'gpu', g.name, 'summary.json'));
    if (!summary) { missingGroups.push(g.name); continue; }
    for (const o of summary.outcomes) {
      const report = readJson(o.report) ?? {};
      const late = findNonZero(report.stats, 'lateCompiles');
      const pending = [...findNonZero(report.stats, 'pending'), ...findNonZero(report.stats, 'skipped')];
      outcomes.push({
        id: o.id, backend: o.backend, ok: o.ok, checks: o.checks, error: o.error, group: g.name, commit: summary.commit,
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

  // Reference suite: digests over the union of the runs of each backend.
  const quality: Record<string, unknown> = {};
  for (const backend of ['webgpu', 'webgl2'] as QualityBackend[]) {
    const files = new Map<string, string>();
    const models: Record<string, { verdict: string; hash: string | null; pack: boolean }> = {};
    let engineHash: string | null = null, toleranceSource: string | null = null;
    for (const k of s.qualityChunks.keys()) {
      const dir = join(ROOT, 'bench', '.runs', `q072-${backend}-${k}`, 'quality');
      const report = readJson(join(dir, 'report.json'));
      if (!report) continue;
      engineHash ??= report.meta?.engineHash ?? null;
      if (k === 0) toleranceSource = JSON.stringify(report.tolerance ? { mean: report.tolerance.mean, local: report.tolerance.local } : null);
      for (const m of report.models ?? []) models[m.name] = { verdict: m.verdict?.overall ?? '?', hash: m.engines?.zorza?.hash ?? null, pack: m.pack?.ok === true };
      const shots = join(dir, 'shots');
      for (const name of existsSync(shots) ? readdirSync(shots) : []) {
        const png = join(shots, name, 'zorza.png');
        if (existsSync(png)) files.set(`${name}/zorza.png`, png);
      }
    }
    const digest = files.size ? pictureDigest(files) : null;
    quality[backend] = { pictures: files.size, digest, digest071: DIGESTS_071[backend], same: digest === DIGESTS_071[backend], engineHash, tolerance: toleranceSource, models };
  }

  // Node suite.
  const node = { files: s.nodeChunks.flat().length, groups: [] as (TapTotals & { group: number })[], total: { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 } };
  for (const k of s.nodeChunks.keys()) {
    const tap = join(s.out, 'node', `group-${k}.tap`);
    if (!existsSync(tap)) continue;
    const t = tapTotals(readFileSync(tap, 'utf8'));
    node.groups.push({ group: k, ...t });
    for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'] as const) node.total[key] += t[key];
  }

  const heldMs = s.steps.reduce((n, step) => n + step.ms, 0);
  const loads = s.steps.map(step => step.load[0]);
  const summary = {
    commit: s.commit, dirty: s.dirty || null, chrome: s.chromeVersion, cpu: cpus()[0]?.model, memory: totalmem(), nodeVersion: process.version,
    finished: new Date().toISOString(),
    load: loads.length ? { min: Math.min(...loads), max: Math.max(...loads), mean: Math.round(loads.reduce((a, b) => a + b, 0) / loads.length * 10) / 10 } : null,
    lock: { heldMs: lock.heldMs, waitedMs: lock.waitedMs, holds: lock.holds, groupMs: heldMs },
    gpu: { planned, cases: GPU_CASES.length, ran: outcomes.length, byBackend: gpu, missingGroups, failures: outcomes.filter(o => !o.ok), notes, outcomes },
    quality, node, steps: s.steps,
  };
  writeFileSync(join(s.out, 'summary.json'), JSON.stringify(summary, null, 1));

  const q = quality as Record<QualityBackend, { pictures: number; digest: string | null; same: boolean; models: Record<string, { verdict: string }> }>;
  const md = [
    `# 0.7.2 qualification, first pass`, '',
    `Commit \`${s.commit}\`${s.dirty ? ' with uncommitted changes' : ''}. ${s.chromeVersion}, ${summary.cpu}, Node ${process.version}. Finished ${summary.finished}.`,
    `Load average (1 min) at the start of each group: ${summary.load ? `${summary.load.min} to ${summary.load.max}, mean ${summary.load.mean}` : 'n/a'}. Lock held ${Math.round(lock.heldMs / 60000)} min in ${lock.holds} holds; waited ${Math.round(lock.waitedMs / 60000)} min.`, '',
    `## GPU manifest`, '',
    `${planned} planned runs of ${GPU_CASES.length} cases; ${outcomes.length} ran.${missingGroups.length ? ` Missing groups: ${missingGroups.join(', ')}.` : ''}`, '',
    '| Backend | Passed |', '| --- | ---: |',
    ...Object.entries(gpu).map(([b, r]) => `| ${b} | ${r.passed}/${r.total} |`), '',
    ...(summary.gpu.failures.length ? ['Failures:', '', ...summary.gpu.failures.map((o: any) => `- \`${o.id}\` ${o.backend}: ${o.error}`), ''] : []),
    ...(notes.length ? ['Late compiles, pending or skipped checks reported in `stats`:', '', ...notes.map((n: any) => `- \`${n.id}\` ${n.backend}: ${[...n.late, ...n.pending].map((x: any) => `${x.path} = ${JSON.stringify(x.value).slice(0, 120)}`).join('; ')}`), ''] : []),
    `## Reference suite`, '',
    '| Backend | Pictures | Digest | 0.7.1 digest | Same |', '| --- | ---: | --- | --- | --- |',
    ...(['webgpu', 'webgl2'] as const).map(b => `| ${b} | ${q[b].pictures} | \`${q[b].digest ?? '–'}\` | \`${DIGESTS_071[b]}\` | ${q[b].same ? 'yes' : 'no'} |`), '',
    ...(['webgpu', 'webgl2'] as const).map(b => `Verdicts on ${b}: ${Object.entries(Object.values(q[b].models).reduce((acc: Record<string, number>, m) => ({ ...acc, [m.verdict]: (acc[m.verdict] ?? 0) + 1 }), {})).map(([v, n]) => `${n} ${v}`).join(', ') || 'none'}.`), '',
    `## Node suite`, '',
    `${node.files} files in ${node.groups.length}/${s.nodeChunks.length} groups: ${node.total.tests} tests, ${node.total.pass} passed, ${node.total.fail} failed, ${node.total.cancelled} cancelled, ${node.total.skipped} skipped, ${node.total.todo} todo.`,
    ...node.groups.flatMap(g => [...g.failures.map(f => `- failed: ${f}`), ...g.skips.map(f => `- skipped: ${f}`)]), '',
    `## Groups under the lock`, '',
    '| Group | Started | Load (1, 5, 15 min) | Seconds | Exit |', '| --- | --- | --- | ---: | ---: |',
    ...s.steps.map(step => `| ${step.name} | ${step.started} | ${step.load.join(', ')} | ${Math.round(step.ms / 1000)} | ${step.code ?? '–'} |`), '',
  ].join('\n');
  writeFileSync(join(s.out, 'summary.md'), md);
  console.log(`qualify-072: wrote ${join(s.out, 'summary.md')}`);
}

if (import.meta.main) await main();
