import { readH3ReleaseHost, releaseHostMatches, RELEASE_PROFILE_ENV, type H3ReleaseHost } from './bench/release-070-host.ts';
import { measureQuietMachine, QUIET_LIMITS } from './bench/machine.ts';
import { acquireTimingLock } from './bench/timing-lock.ts';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, writeSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { cpus, platform, release, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { judgeFeatureReport, judgeGateReport, judgeStockReport } from './bench/verdict-070.ts';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from './chrome.ts';
import { DEFAULT_QUIET_WAIT, parseQuietWait } from './bench/browser-gate-health.ts';
import { changedTrees, measuredInputs, type MeasuredInputs } from './bench/measured-inputs.ts';
import { verifyReleaseVendors } from './bench/release-070-vendors.ts';
import {
  describeSelection, estimateLaunches, parseRowSelection, qualificationLaunchArgs, qualificationPrerequisites, qualificationRows,
  selectQualificationRows, SHIP_SET, type QualificationRow, type RowSelection,
} from './bench/release-070-plan.ts';

import { checkStockLaunchEvidence, compareStock, STOCK_BASELINE_REVISION, stockLaunchOrder, stockModes, type StockLaunchEvidence } from './bench/stock-2d.ts';

const root = fileURLToPath(new URL('../', import.meta.url));

function command(file: string, args: string[], cwd = root): string {
  const result = spawnSync(file, args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr.trim());
  return result.stdout.trim();
}

interface Evidence {
  collection: 'complete' | 'quality-blocked';
  eligibility: 'eligible' | 'not-validated' | 'not-applicable';
  verdict: 'pass' | 'hold' | 'undecided' | 'review';
}
/** `revision` is the HEAD a row ran at, for information: progress follows the measured trees, not HEAD. */
type Completed = Evidence & { files: Record<string, string>; revision?: string };
interface ForeignProcess { command: string; cores: number }
/** A row --keep-going passed over for want of clean launches. It is never evidence, and the next run retries it. */
type Blocked = { reason: string; top: ForeignProcess[]; at: string; log?: string; revision?: string };
/**
 * A row --keep-going passed over because its runner crashed, failed a check or left no usable report. `code` is the
 * runner's exit status, or null when it could not be launched. It is never evidence, and the next run retries it.
 */
type Errored = { code: number | null; message: string; tail: string[]; at: string; log: string; revision?: string };
type Progress = {
  pins: Record<string, unknown>; revisions?: string[]; completed: Record<string, Completed>;
  blocked?: Record<string, Blocked>; errored?: Record<string, Errored>;
};
/** Rows a finished queue still lacks evidence for, by id. A nonempty list makes the queue exit with status 2. */
export interface QueueGaps { errored: string[]; blocked: string[] }
/** Lines of a row log kept with an errored row. */
const LOG_TAIL = 20;
const sha = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');
const complete = (eligibility: Evidence['eligibility'], verdict: Evidence['verdict']): Evidence =>
  ({ collection: 'complete', eligibility, verdict });
const judgedEvidence = (result: ReturnType<typeof judgeFeatureReport>): Evidence =>
  complete(result.timing === 'undecided' ? 'not-validated' : 'eligible', result.verdict === 'after the release' ? 'review' : result.verdict);


/** What differs between the pins a queue started with and the current ones, named for the refusal message. */
export function pinChanges(saved: Readonly<Record<string, unknown>> | undefined, current: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  const same = (key: string): boolean => JSON.stringify(saved?.[key]) === JSON.stringify(current[key]);
  for (const key of new Set([...Object.keys(saved ?? {}), ...Object.keys(current)])) {
    const before = saved?.[key], after = current[key];
    // The selection decides the planned rows: name it once.
    if (same(key) || (key === 'rows' && !same('selection'))) continue;
    const trees = key === 'inputs' && before && typeof before === 'object' && after && typeof after === 'object'
      ? changedTrees(before as Record<string, unknown>, after as MeasuredInputs) : [];
    if (trees.length) out.push(...trees.map(tree => `the ${tree} changed`));
    else if (key === 'revision' && after === undefined) out.push('this progress pins a checkout revision from an earlier queue version');
    else if (key === 'selection') {
      out.push(`the row selection (started with ${describeSelection(before as RowSelection)}, now ${describeSelection(after as RowSelection)})`);
    } else if (key === 'rows') out.push('the planned row arguments');
    else out.push(key);
  }
  return out;
}

/**
 * Terminal messages of a runner that used up its dirty-launch retries or its quiet wait: the 3D runner's `bench:`
 * line, an uncaught `Error:`, the feature runner's `Stopped <case>/<backend>:` line or the volume runner's bare message.
 */
const QUIET_FAILURE = /^(?:bench: |Error: |Stopped [^:\s]+: )?((?:--strict: )?(?:Timing launch stayed dirty: |the machine did not become quiet within |quiet reference was dirty: |\S.* stayed dirty in \d+ launches: ).*)$/i;

/** The busiest foreign processes a quiet or launch check named, as in "… 0.62 CPU cores (WindowServer 0.31, Code Helper (Renderer) 0.2)". */
export function foreignProcesses(reason: string): ForeignProcess[] {
  for (const part of reason.split('; ')) {
    const at = part.search(/(?:other processes used?|foreign CPU) [\d.]+ (?:CPU )?cores \(/);
    if (at === -1) continue;
    const list = part.slice(part.indexOf('(', at) + 1, part.lastIndexOf(')'));
    return list.split(', ').map(item => /^(.+) (\d+(?:\.\d+)?)$/.exec(item)).filter(match => match !== null)
      .map(([, command, cores]) => ({ command, cores: Number(cores) }));
  }
  return [];
}

/**
 * A runner's terminal message: the partial report's `stopped`, or else the log's last line that is not blank, indented
 * (source excerpts, stack frames and pretty-printed report fields), JSON (the queue's launch header and the edges of a
 * printed report) or Node's version footer.
 */
export function terminalMessage(log: string, report?: { stopped?: unknown }): string | undefined {
  return typeof report?.stopped === 'string' ? report.stopped
    : log.split('\n').map(line => line.trimEnd())
      .filter(line => line && !/^\s/.test(line) && !/^[[\]{}]/.test(line) && !/^Node\.js v\d/.test(line)).at(-1);
}

/**
 * Why a row ran out of clean launches or quiet waiting, or null for any other stop. Only the terminal message counts:
 * earlier lines can name a dirty launch the runner then recovered from.
 */
export function qualificationBlock(log: string, report?: { stopped?: unknown }): { reason: string; top: ForeignProcess[] } | null {
  const message = terminalMessage(log, report);
  const reason = message === undefined ? undefined : QUIET_FAILURE.exec(message)?.[1];
  return reason ? { reason, top: foreignProcesses(reason) } : null;
}

/** A report that is missing, cut short by a crash or not JSON reads as absent, with the reason it could not be read. */
async function readReport(path: string): Promise<{ report?: any; problem?: string }> {
  if (!existsSync(path)) return {};
  try {
    return { report: JSON.parse(await readFile(path, 'utf8')) };
  } catch (error) {
    return { problem: `unreadable report ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function qualificationDisposition(row: QualificationRow, code: number, report: any, queuePins?: Readonly<Record<string, unknown>>): Evidence | null {
  if (!report || report.stopped) {
    return row.kind === 'volume' && report?.strict && report.releaseMachine
      && /^No tested stack matched|^No godrays settings matched/.test(report.stopped ?? '')
      ? { collection: 'quality-blocked', eligibility: 'not-validated', verdict: 'hold' } : null;
  }
  const releaseHost = queuePins?.releaseHost as H3ReleaseHost | undefined;
  if (SHIP_SET.includes(row.id) && JSON.stringify(releaseHost) !== JSON.stringify(report.releaseHost)) return null;
  if (releaseHost && SHIP_SET.includes(row.id)) {
    const version = typeof queuePins?.chromeVersion === 'string' ? queuePins.chromeVersion.match(/\d+(?:\.\d+){3}/)?.[0] : undefined;
    const chrome = typeof report.chrome === 'string' ? report.chrome : report.chrome?.version;
    if (!version || chrome !== `Chrome/${version}`) return null;
  }
  switch (row.kind) {
    case 'calibration':
      return code === 0 && report.meta?.performanceGate?.status === 'pass' ? complete('eligible', 'review') : null;
    case 'release': {
      const status = report.meta?.performanceGate?.status;
      return status === 'fail' ? complete('eligible', 'hold') : status === 'pass' && code === 0 ? complete('eligible', 'pass') : null;
    }
    case 'capture':
      return code === 0 ? complete('not-applicable', 'review') : null;
    case 'volume':
      if (!report.strict || !report.releaseMachine || report.shots?.a?.length !== 9) return null;
      if (report.qualificationScope === 'quality-blocked') {
        return { collection: 'quality-blocked', eligibility: 'not-validated', verdict: 'hold' };
      }
      if (report.qualificationScope === 'cost-only') return complete('not-applicable', 'review');
      if (report.qualificationScope !== 'gate') return null;
      return complete(report.qualified ? 'eligible' : 'not-validated', report.qualified && report.releaseGate ? 'pass' : 'hold');
    case 'stepper':
    case 'safe-area': {
      if (report.smoke || !report.machineQuiet || report.aaProtocol !== 'independent-cd') return null;
      // A runner can report its legacy non-regression failure after collecting all its samples.
      if ((code !== 0 && code !== 1) || (row.kind === 'stepper' ? !report.rows : !Array.isArray(report.result))) return null;
      return judgedEvidence(judgeGateReport(row.id, report));
    }
    case 'stock': {
      if (code !== 0 || !report.strict || !report.releaseMachine || report.aaProtocol !== 'independent-cd') return null;
      if (!row.args.includes('--baseline-root')) {
        return complete(report.scenes.every((scene: any) => scene.cpuCalibration.margin !== null) ? 'eligible' : 'not-validated', 'review');
      }
      const pins = report.pairedBuild;
      const scene = report.scenes?.[0];
      if (!pins || !queuePins || report.reps !== 9 || report.dirty !== false || report.harnessDirty !== false ||
        !releaseHostMatches(report.platform, report.cpu, releaseHost) ||
        pins.revision !== queuePins.revision || report.revision !== queuePins.revision ||
        report.harnessRevision !== queuePins.revision || !/^[0-9a-f]{40}$/.test(pins.revision) ||
        pins.revision === pins.baselineRevision || pins.baselineRevision !== STOCK_BASELINE_REVISION ||
        pins.baselineRevision !== queuePins.baselineRevision ||
        [pins.candidateSha256, pins.tagSha256, pins.harnessSha256].some(hash => !/^[0-9a-f]{64}$/.test(hash)) ||
        report.scenes?.length !== 1 || scene.scene !== row.args[row.args.indexOf('--cases') + 1] ||
        scene.backend !== row.args[row.args.indexOf('--backends') + 1]) return null;
      const withPixi = !row.args.includes('--no-pixi');
      const modes = stockModes(scene.scene, withPixi, true);
      const expectedGpu = row.args.includes('--timestamps') && scene.backend === 'webgpu'
        ? modes.filter(mode => mode === 'zorza-a' || mode === 'tag' || mode === 'region') : [];
      const expectedProfile = row.args.includes('--profile-upload') && (scene.scene.startsWith('surface') || scene.scene === 'patch896')
        ? modes.filter(mode => ['canvas2d', 'zorza-a', 'region', 'pixi', 'tag'].includes(mode)) : [];
      const hasModes = (entries: any, expected: readonly string[]) => Array.isArray(entries)
        && JSON.stringify(entries.map(entry => entry?.mode)) === JSON.stringify(expected);
      if (!hasModes(scene.rows, modes) || !hasModes(scene.gpu, expectedGpu) || !hasModes(scene.uploadProfile, expectedProfile) ||
        !Array.isArray(scene.launchGroups) || scene.launchGroups.length !== 9 ||
        scene.launchGroups.some((order: unknown, rep: number) => JSON.stringify(order) !== JSON.stringify(stockLaunchOrder(modes, rep)))) return null;
      const samples = new Map<string, StockLaunchEvidence[]>(scene.rows.map((row: any) => [row.mode, row.runs]));
      const version = typeof queuePins.chromeVersion === 'string' ? queuePins.chromeVersion.match(/\d+(?:\.\d+){3}/)?.[0] : undefined;
      const browserVersion: string = report.chrome;
      if (!version || ![`Chrome/${version}`, `HeadlessChrome/${version}`].includes(browserVersion) || !Array.isArray(queuePins.chromeFlags) || typeof queuePins.chromeHeadless !== 'boolean' ||
        !checkStockLaunchEvidence(samples, scene.scene, scene.backend, scene.pixelHash, browserVersion, queuePins.chromeFlags, queuePins.chromeHeadless, releaseHost)) return null;
      const comparison = compareStock(samples, report.reps, true);
      if (comparison.status !== scene.stockComparison?.status) return null;
      return judgedEvidence(judgeStockReport(row.id, report, { ...queuePins, pixi: withPixi }));
    }
    case 'feature':
      if (report.clockProtocol !== queuePins?.clockProtocol) return null;
      return code === 0 && report.strict && report.aaProtocol === 'independent-cd'
        ? judgedEvidence(judgeFeatureReport(row.id, report)) : null;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    name: { type: 'string' }, profile: { type: 'string' }, preflight: { type: 'boolean' }, 'baseline-root': { type: 'string' },
    'isolated-clock': { type: 'boolean' }, plan: { type: 'boolean' }, 'stop-file': { type: 'string' }, 'quiet-wait': { type: 'string' }, limit: { type: 'string', default: 'Infinity' },
    rows: { type: 'string' }, kinds: { type: 'string' }, 'ship-set': { type: 'boolean' }, 'keep-going': { type: 'boolean' },
  } });
  if (values.profile !== undefined && values.profile !== 'h3') throw new Error('--profile expects h3.');
  const h3 = values.profile === 'h3';
  const name = values.name ?? (h3 ? 'h3-070' : 'm5-070');
  if (values.preflight && !h3) throw new Error('--preflight expects --profile h3.');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) throw new Error('Use an alphanumeric run name with hyphens or underscores.');
  const baseline = resolve(values['baseline-root'] ?? 'zorza-0.6.0');
  const directory = join(root, 'bench/.runs', name, 'qualification');
  // Filters apply before --limit, and the queue pins the selection with its progress.
  const all = qualificationRows(root, name, baseline);
  const selection = parseRowSelection(all, { rows: values.rows, kinds: values.kinds, shipSet: h3 || values['ship-set'] });
  const selected = selectQualificationRows(all, selection);
  const clockProtocol = values['isolated-clock'] ? 'isolated-v1' : undefined;
  if (clockProtocol && selected.some(row => row.kind !== 'feature' || !row.id.includes('-blend-'))) {
    throw new Error('--isolated-clock requires a selection containing only blend feature rows');
  }
  const rows = clockProtocol ? selected.map(row => ({ ...row, args: [...row.args, '--isolated-clock'] })) : selected;
  const quietWait = parseQuietWait(values['quiet-wait']);
  const limit = Number(values.limit);
  if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('--limit must be a positive number of rows.');
  if (values.plan) {
    const planned = rows.map(row => ({ ...row, args: qualificationLaunchArgs(row, quietWait), launches: estimateLaunches(row) }));
    console.log(JSON.stringify(planned, null, 2));
    const launches = planned.reduce((sum, row) => sum + row.launches, 0);
    console.error(`${planned.length} rows (${describeSelection(selection)}), about ${launches} Chrome launches before dirty retries`);
    return;
  }
  if (!values['baseline-root']) throw new Error('Provide --baseline-root pointing to a clean v0.6.0 checkout.');
  if (h3) process.env[RELEASE_PROFILE_ENV] = 'h3';
  else delete process.env[RELEASE_PROFILE_ENV];
  const releaseHost = readH3ReleaseHost();
  if (!releaseHostMatches(platform(), cpus()[0]?.model, releaseHost)) throw new Error('Run release timing on h3 with --profile h3.');
  if (!h3 && rows.some(row => SHIP_SET.includes(row.id))) throw new Error('The ship set requires --profile h3.');
  function checkout(cwd: string): string {
    if (command('git', ['status', '--porcelain', '--', 'src', 'shaders', 'bench', 'tools', 'test', 'examples', 'package.json',
      'package-lock.json', ':(exclude)bench/.models', ':(exclude)bench/.vendor', ':(exclude)bench/.runs', ':(exclude)bench/.out'], cwd)) {
      throw new Error(`Qualification requires clean benchmark and source inputs: ${cwd}`);
    }
    return command('git', ['rev-parse', 'HEAD'], cwd);
  }
  // The candidate is pinned by the content of its measured trees, so commits outside them keep recorded progress.
  acquireTimingLock();
  const inputs = measuredInputs(root), baselineRevision = checkout(baseline);
  if (baselineRevision !== command('git', ['rev-parse', 'v0.6.0^{commit}'])) throw new Error('--baseline-root does not contain v0.6.0.');
  const vendor = join(root, 'bench/.vendor');
  verifyReleaseVendors(vendor);
  const vendorLock = join(vendor, 'package-lock.json'), vendorVersions = join(vendor, 'versions.json');
  const ktx = process.env.KTX ?? 'ktx';
  const pins = {
    ...(clockProtocol ? { clockProtocol } : {}), inputs, baselineRevision, node: process.version, arch: process.arch, os: release(), host: hostname(),
    chrome: CHROME, chromeVersion: command(CHROME, ['--version']), chromeFlags: CHROME_FLAGS, chromeHeadless: CHROME_HEADLESS,
    vendorLock: sha(vendorLock), vendors: sha(vendorVersions),
    ...(releaseHost ? { releaseHost, vulkanDriver: process.env.VK_DRIVER_FILES ?? null } : { ktx, ktxVersion: command(ktx, ['--version']) }), selection, rows,
  };
  if (values.preflight) {
    const quiet = await measureQuietMachine(3, QUIET_LIMITS, releaseHost?.cards.map(card => card.index));
    if (!quiet.quiet) throw new Error(`Qualification preflight: ${quiet.reasons.join('; ')}`);
    console.log(JSON.stringify({ releaseHost, chrome: pins.chromeVersion, baselineRevision, quiet, rows: rows.length }, null, 2));
    return;
  }
  const gaps = await runQualification(rows, directory, pins, limit, () => {
    const changed = changedTrees(inputs, measuredInputs(root));
    if (changed.length) throw new Error(`The ${changed.join(' and the ')} changed during qualification.`);
    if (checkout(baseline) !== baselineRevision) throw new Error('The v0.6.0 checkout changed during qualification.');
    if (sha(vendorLock) !== pins.vendorLock || sha(vendorVersions) !== pins.vendors) throw new Error('Vendor pins changed during qualification.');
    verifyReleaseVendors(vendor);
    return command('git', ['rev-parse', 'HEAD']);
  }, async (argv, log) => {
    const fd = openSync(log, 'w');
    try {
      writeSync(fd, JSON.stringify({ executable: process.execPath, args: argv }) + '\n');
      return await new Promise<number>((resolveCode, reject) => {
        const child = spawn(process.execPath, argv, { cwd: root, stdio: ['ignore', fd, fd] });
        child.once('error', reject);
        child.once('close', (status) => resolveCode(status ?? 1));
      });
    } finally { closeSync(fd); }
  }, join(root, 'bench/.runs/qualification.active.lock'), quietWait, values['stop-file'] ? resolve(values['stop-file']) : undefined,
  { keepGoing: values['keep-going'] });
  // A stop throws and exits 1. A queue that reached its end without every row exits 2, like a strict bench run with gaps.
  if (gaps.errored.length || gaps.blocked.length) process.exitCode = 2;
}

/**
 * `verify` checks the pinned inputs before each row and returns the checkout's HEAD, which is recorded with the row
 * and checked against a paired stock report, but never pinned. With `keepGoing`, a row that stays dirty or never
 * sees a quiet machine, or whose merge inputs are missing, is recorded as blocked, and a row whose runner crashed,
 * failed a check, left no usable report or could not be launched is recorded as errored. The queue then moves on.
 * Neither record is evidence, and the next run retries both. A pause, a changed input or a failed `verify` still
 * stops the queue. The result names the selected rows still errored or blocked when the queue reached its end.
 */
export async function runQualification(
  rows: QualificationRow[], directory: string, pins: Record<string, unknown>, limit: number,
  verify: () => string | void, launch: (args: string[], log: string) => Promise<number>,
  lock = join(directory, 'active.lock'), quietWait = DEFAULT_QUIET_WAIT, stopFile?: string,
  options: { keepGoing?: boolean } = {},
): Promise<QueueGaps> {
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(lock, `${process.pid}\n`, { flag: 'wx' });
  } catch {
    throw new Error(`Queue is locked at ${lock}. Remove a stale lock only after its process and browser have exited.`);
  }
  try {
    const stateFile = join(directory, 'progress.json');
    const progress: Progress = existsSync(stateFile) ? JSON.parse(await readFile(stateFile, 'utf8')) : { pins, revisions: [], completed: {} };
    const changes = pinChanges(progress.pins, pins);
    if (changes.length) throw new Error(`Queue inputs changed since this run started: ${changes.join('; ')}. Restore them or use a new --name.`);
    for (const row of rows) {
      const completed = progress.completed[row.id];
      if (completed && Object.entries(completed.files).some(([file, hash]) => !existsSync(file) || sha(file) !== hash)) {
        throw new Error(`Recorded evidence changed for ${row.id}.`);
      }
    }
    async function save(): Promise<void> {
      const next = join(directory, 'progress.next.json');
      await writeFile(next, JSON.stringify(progress, null, 2) + '\n');
      await rename(next, stateFile);
    }
    await save();
    const queuePin = createHash('sha256').update(JSON.stringify(pins)).digest('hex');
    async function block(row: QualificationRow, reason: string, top: ForeignProcess[], revision?: string, log?: string): Promise<void> {
      if (progress.errored) delete progress.errored[row.id];
      (progress.blocked ??= {})[row.id] = { reason, top, at: new Date().toISOString(), ...(log ? { log } : {}), ...(revision ? { revision } : {}) };
      await save();
      console.log(`${row.id}: blocked, ${reason}`);
    }
    async function error(row: QualificationRow, code: number | null, message: string, text: string, log: string, revision?: string): Promise<void> {
      if (progress.blocked) delete progress.blocked[row.id];
      const tail = text.split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-LOG_TAIL);
      (progress.errored ??= {})[row.id] = { code, message, tail, at: new Date().toISOString(), log, ...(revision ? { revision } : {}) };
      await save();
      console.log(`${row.id}: errored, ${code === null ? 'not launched' : `exit ${code}`}, ${message}`);
    }
    let remaining = limit;
    for (const row of rows) {
      if (progress.completed[row.id]) continue;
      if (remaining === 0) break;
      // Checked against the full plan's ids, so a row selection cannot satisfy a merge vacuously.
      const unmet = qualificationPrerequisites(row).filter(id => progress.completed[id]?.collection !== 'complete');
      const prerequisite = row.id === 'r1' ? 'The 3D calibration requires every R1 part.' : `${row.id} requires complete rows: ${unmet.join(', ')}.`;
      if (unmet.length && options.keepGoing) {
        await block(row, prerequisite, []);
        continue;
      }
      remaining--;
      if (stopFile && existsSync(stopFile)) throw new Error(`Queue paused by ${stopFile}. Remove it to resume.`);
      const revision = verify() || undefined;
      if (revision && !(progress.revisions ??= []).includes(revision)) progress.revisions.push(revision);
      if (unmet.length) throw new Error(prerequisite);
      const attempt = `${new Date().toISOString().replaceAll(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
      const log = join(directory, `${row.id}-${attempt}.log`);
      const nested = row.args[0] === 'tools/bench.ts';
      const checkpoint = nested && row.args.includes('--strict') && row.args.includes('--macos-release') &&
        row.args.includes('--scenes') && !row.args.includes('bundle') && !row.args.includes('--merge')
        ? join(directory, `${row.id}.checkpoint.json`) : null;
      const previous = nested ? dirname(row.report) : row.report;
      let resume: string[] = [];
      if (existsSync(previous)) {
        const archive = `${previous}-${attempt}`;
        if (!nested && row.kind === 'feature') {
          // A report cut short by a crash cannot be resumed. It is archived like any other.
          const earlier = (await readReport(previous)).report;
          if (earlier?.aaProtocol === 'independent-cd' && /Timing launch stayed dirty|machine did not become quiet/.test(earlier.stopped ?? '')) {
            // The feature runner resumes only at the HEAD that collected the samples. After a later commit the row starts afresh.
            if (!revision || (earlier.revision === revision && earlier.harnessRevision === revision)) resume = ['--resume', archive];
            else console.log(`${row.id}: starting afresh, its partial samples were collected at ${earlier.harnessRevision}`);
          }
        }
        await rename(previous, archive);
        if (checkpoint && existsSync(checkpoint) && existsSync(join(archive, 'shots'))) {
          // Reused raw cells refer to the current row's shot paths. Keep the archived originals too.
          await cp(join(archive, 'shots'), join(previous, 'shots'), { recursive: true });
        }
      }
      const checkpointArgs = checkpoint ? ['--checkpoint', checkpoint, '--checkpoint-queue-pin', queuePin,
        ...(stopFile ? ['--stop-file', stopFile] : [])] : [];
      console.log(`Starting ${row.id} · ${log}`);
      let code: number | null = null, failure: string | undefined;
      try {
        code = await launch([...qualificationLaunchArgs(row, quietWait), ...checkpointArgs, ...resume], log);
      } catch (launchError) {
        // The runner never started, so there is no exit status.
        if (!options.keepGoing) throw launchError;
        failure = `could not launch the runner: ${launchError instanceof Error ? launchError.message : String(launchError)}`;
      }
      if (row.kind === 'stock' && row.args.includes('--baseline-root')) verify();
      const { report, problem } = await readReport(row.report);
      // A paired stock report must come from the HEAD this row ran at.
      let evidence = code === null ? null : qualificationDisposition(row, code, report, revision ? { ...pins, revision } : pins);
      const files = [row.report];
      if (evidence && row.kind === 'calibration') {
        const path = join(dirname(row.report), 'gate-margins.json');
        const margins = (await readReport(path)).report;
        files.push(path);
        if (margins?.aaProtocol !== 'independent-cd' || !margins.validated) {
          if (!options.keepGoing) throw new Error('R1 did not validate independent A/A margins.');
          evidence = null;
          failure = 'R1 did not validate independent A/A margins.';
        }
      }
      if (!evidence) {
        // A pause stops the queue at once and records nothing, since the runner may have stopped for it.
        const paused = stopFile !== undefined && existsSync(stopFile);
        if (!options.keepGoing || paused) {
          throw new Error(`${row.id} stopped before a complete result. See ${log} and rerun the same command to continue.`);
        }
        const text = await readFile(log, 'utf8').catch(() => '');
        const blocked = failure ? null : qualificationBlock(text, report);
        if (blocked) await block(row, blocked.reason, blocked.top, revision, log);
        else {
          const message = failure ?? terminalMessage(text, report) ?? problem ??
            (report ? 'the report is not complete release evidence' : 'the runner wrote no report');
          await error(row, code, message, text, log, revision);
        }
        continue;
      }
      if (progress.blocked) delete progress.blocked[row.id];
      if (progress.errored) delete progress.errored[row.id];
      if (nested && !row.args.includes('--merge')) files.push(join(dirname(row.report), 'raw/runs.json'));
      if (checkpoint) files.push(checkpoint);
      progress.completed[row.id] = { ...evidence, files: Object.fromEntries(files.map(file => [file, sha(file)])), ...(revision ? { revision } : {}) };
      await save();
      console.log(`${row.id}: ${evidence.collection}, ${evidence.eligibility}, ${evidence.verdict}`);
    }
    const completed = Object.values(progress.completed);
    const count = (verdict: Evidence['verdict']) => completed.filter(row => row.verdict === verdict).length;
    const open = (records: Record<string, unknown> | undefined): string[] =>
      rows.map(row => row.id).filter(id => records?.[id] && !progress.completed[id]);
    const gaps: QueueGaps = { errored: open(progress.errored), blocked: open(progress.blocked) };
    console.log(`${completed.length}/${rows.length} rows recorded, ${count('pass')} passed, ${count('hold')} held, ${count('review')} for review, ` +
      `${gaps.blocked.length} blocked, ${gaps.errored.length} errored` + (count('undecided') ? `, ${count('undecided')} undecided` : ''));
    for (const id of gaps.errored) {
      const { code, message, log } = progress.errored![id];
      console.log(`errored ${id}: ${code === null ? 'not launched' : `exit ${code}`}, ${message} · ${log}`);
    }
    for (const id of gaps.blocked) console.log(`blocked ${id}: ${progress.blocked![id].reason}`);
    return gaps;
  } finally {
    await rm(lock);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
