// What the regression dashboard knows: the run artifacts of `zorzajs bench` and `perf` (report.json with its raw runs,
// ab-experiment.ts), trace files (zorzajs.trace, of `zorzajs profile` or a game) and captures (zorzajs.replay), turned
// into rows. A row keeps the status its artifact earned or a worse one, a value that was not measured stays null, and
// a file that cannot be read is a row or a note, never a silent gap.
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { readTrace, TRACE_FORMAT, type TraceFile } from '../../src/devtools/export.ts';
import { readReplay, REPLAY_FORMAT } from '../../src/devtools/replay.ts';
import { frameCost, summarize } from '../../src/devtools/statistics.ts';
import { median } from '../bench/ab-stats.ts';
import { MIN_FRAMES, runMetric, type MetricName, type RunSample } from '../bench/ab-verdict.ts';
import type { Report, Revision, Settings } from '../bench/ab-experiment.ts';
import type { ProfileRecord } from '../bench/profile.ts';

/** The timed series of a row. */
export const SERIES = ['interval', 'cpu', 'gpu'] as const;
/** One of `SERIES`. */
export type Series = typeof SERIES[number];
/** The percentiles of every series. */
export const PERCENTILES = [50, 95, 99] as const;
/** The startup times of a row, in this order. */
export const STARTUP = ['initMs', 'buildMs', 'firstFrameMs'] as const;

/** `pass` is a paired verdict; `recorded` is a measurement nobody judged. Neither is made from a worse one. */
export type Status = 'pass' | 'recorded' | 'inconclusive' | 'incomplete' | 'fail' | 'failed' | 'unreadable';

/** A slow frame of a trace or raw run. */
export interface Outlier { frame: number; ms: number }

/** One measurement of one revision. */
export interface Row {
  /** Path of the artifact. */
  source: string;
  kind: 'bench' | 'perf' | 'trace';
  side: 'candidate' | 'baseline' | 'run';
  /** Commit hash, or null when the artifact does not say which code ran. */
  commit: string | null;
  workingTree: boolean;
  /** Rows are compared only with rows of the same profile. */
  profile: string;
  status: Status;
  noisy: boolean;
  reasons: string[];
  /** ms per series and percentile; null: not measured. */
  timings: Record<Series, (number | null)[]>;
  startup: (number | null)[];
  peakMiB: number | null;
  runs: number;
  /** Trace files with the worst frames of the row, absolute paths. */
  traces: { file: string; outliers: Outlier[] }[];
  /** Captures of the same scene and commit, absolute paths. */
  captures: string[];
}

/** Everything read from the given paths. */
export interface Dashboard {
  rows: Row[];
  /** Files looked at and not read as a row, with the reason. `broken` ones claim a known format. */
  notes: { file: string; reason: string; broken: boolean }[];
  /** Captures no row of their scene and commit accounts for. */
  otherCaptures: string[];
}

const COMMIT = /^[0-9a-f]{40}$/;
const VERDICTS = ['pass', 'fail', 'inconclusive', 'incomplete'];
/** A spread of a row's own runs, as a share of their median, above which it is marked noisy. */
export const NOISY_SPREAD = 0.2;

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const numberOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const emptyTimings = (): Row['timings'] => ({ interval: [null, null, null], cpu: [null, null, null], gpu: [null, null, null] });
const METRIC: Record<Series, string> = { interval: 'frameInterval', cpu: 'cpu', gpu: 'gpuSpan' };

function profileOf(kind: string, s: Settings, browser: string | null, adapter: string | null): string {
  return [kind, s.scene, s.backend, `${s.width}x${s.height}`, s.quality, `warmup ${s.warmupFrames}`, `frames ${s.cpuFrames}/${s.gpuFrames}`,
    s.uncapped ? 'uncapped' : 'vsync', browser ?? 'no browser', adapter ?? 'no adapter'].join(' | ');
}

function blank(source: string, kind: Row['kind'], side: Row['side']): Row {
  return {
    source, kind, side, commit: null, workingTree: false, profile: `unmatched | ${source}`, status: 'unreadable', noisy: false,
    reasons: [], timings: emptyTimings(), startup: [null, null, null], peakMiB: null, runs: 0, traces: [], captures: [],
  };
}

function revisionOf(row: Row, revision: Revision): void {
  row.commit = COMMIT.test(revision.commit) ? revision.commit : null;
  row.workingTree = revision.workingTree === true;
  if (row.commit === null) {
    row.reasons.push(`the revision '${String(revision.commit)}' is not a commit hash`);
    row.status = worse(row.status, 'incomplete');
  }
}

const RANK: readonly Status[] = ['pass', 'recorded', 'inconclusive', 'incomplete', 'fail', 'failed', 'unreadable'];
const worse = (a: Status, b: Status): Status => (RANK.indexOf(a) >= RANK.indexOf(b) ? a : b);

function checkReport(value: Record<string, unknown>): Report {
  const r = value as unknown as Report;
  const s = r.settings;
  const bad = (what: string): never => { throw new Error(`not a bench or perf report: ${what}`); };
  if (r.command !== 'bench' && r.command !== 'perf') bad('command');
  if (!VERDICTS.includes(r.verdict)) bad('verdict');
  if (!object(s) || typeof s.scene !== 'string' || typeof s.backend !== 'string' || !(s.width > 0) || !(s.height > 0)) bad('settings');
  if (!object(r.candidate) || typeof r.candidate.commit !== 'string') bad('candidate');
  if (!Array.isArray(r.runs) || !r.runs.every(run => object(run) && typeof run.file === 'string')) bad('runs');
  if (!Array.isArray(r.reasons)) bad('reasons');
  return r;
}

/**
 * Refuses a raw run whose numbers the rows and the page could not read: a wrong type there would stop the whole
 * dashboard, and every healthy report with it.
 */
function checkRun(value: unknown, side: string): RunSample {
  const bad = (what: string): never => { throw new Error(what); };
  const numbers = (at: unknown, what: string, keys: readonly string[]): void => {
    if (at === undefined) return;
    if (!object(at)) bad(`${what} must be an object`);
    for (const key of keys) if (!Number.isFinite((at as Record<string, unknown>)[key])) bad(`${what}.${key} must be a number`);
  };
  if (!object(value) || typeof value.ok !== 'boolean' || value.side !== side) bad('not a run of this side');
  const run = value as Record<string, unknown>;
  // A failed run may hold anything else; only its reason is shown.
  if (run.ok === false) return value as unknown as RunSample;
  numbers(run.startup, 'startup', ['initMs', 'buildMs', 'firstFrameMs']);
  numbers(run.requested, 'requested', ['cpu', 'gpu']);
  numbers(run.counts, 'counts', ['drawCalls', 'trackedGpuMiB', 'lateCompiles', 'gpuErrors']);
  if (run.frames !== undefined) {
    if (!object(run.frames)) bad('frames must be an object');
    const frames = run.frames as Record<string, unknown>;
    for (const key of ['cpu', 'interval', 'gpu']) {
      const series = frames[key];
      if (key === 'gpu' && (series === null || series === undefined)) continue;
      if (!Array.isArray(series) || !series.every(Number.isFinite)) bad(`frames.${key} must be an array of numbers`);
    }
  }
  return value as unknown as RunSample;
}

/** The raw runs of one side, read from the report's own raw/ folder, so that a moved folder still reads. */
async function rawRuns(report: Report, file: string, summary: boolean, side: 'base' | 'candidate', row: Row): Promise<{ run: RunSample; file: string }[]> {
  const phase = report.runs.some(r => r.phase === 'ab') ? 'ab' : 'aa';
  const out: { run: RunSample; file: string }[] = [];
  for (const listed of report.runs) {
    if (listed.phase !== phase || listed.side !== side) continue;
    // A summary of several profiles has each one's raw runs in that profile's folder.
    const folder = summary ? join(dirname(file), basename(dirname(dirname(listed.file)))) : dirname(file);
    const path = join(folder, 'raw', basename(listed.file));
    try {
      const run = checkRun(JSON.parse(await readFile(path, 'utf8')), side);
      out.push({ run, file: path });
    } catch (error) {
      row.reasons.push(`raw run ${basename(listed.file)} could not be read: ${(error as Error).message}`);
      row.status = worse(row.status, 'incomplete');
    }
  }
  return out;
}

/** The settings one side of a report ran with. A knob report runs one commit twice, with value `a` and value `b`. */
function sideSettings(s: Settings, side: 'base' | 'candidate'): { settings: Settings; knob: string | null } {
  if (!s.knob) return { settings: s, knob: null };
  const value = side === 'base' ? s.knob.a : s.knob.b;
  if (s.knob.name === 'backend') return { settings: { ...s, backend: value as Settings['backend'] }, knob: null };
  if (s.knob.name === 'tier') return { settings: { ...s, quality: value }, knob: null };
  return { settings: s, knob: `${s.knob.name}=${value}` };
}

async function reportRows(report: Report, file: string, summary: boolean): Promise<Row[]> {
  const rows: Row[] = [];
  const sides: ['candidate' | 'baseline', 'candidate' | 'base', Revision | null][] = [
    ['baseline', 'base', report.baseline], ['candidate', 'candidate', report.candidate],
  ];
  for (const [side, tree, revision] of sides) {
    if (!revision) continue;
    const row = blank(file, report.command, side);
    // The verdict judges the candidate. The baseline is only what it was compared with.
    row.status = side === 'candidate' ? report.verdict : 'recorded';
    row.reasons = side === 'candidate' ? report.reasons.map(String) : [];
    revisionOf(row, revision);
    const { settings, knob } = sideSettings(report.settings, tree);
    row.profile = profileOf(report.command, settings, report.machine?.browser ?? null, report.machine?.adapter ?? null);
    if (knob) row.profile += ` | ${knob}`;
    const raw = await rawRuns(report, file, summary, tree, row);
    const good = raw.filter(r => r.run.ok);
    row.runs = good.length;
    for (const { run } of raw) if (!run.ok) row.reasons.push(`a run failed: ${run.error ?? 'no reason'}`);
    if (raw.length > good.length) row.status = worse(row.status, 'incomplete');
    if (good.length === 0) {
      row.status = worse(row.status, 'failed');
      row.reasons.push('no run of this side succeeded');
    }
    const value = (metric: MetricName): number[] => good.map(r => runMetric(r.run, metric)).filter((v): v is number => v !== null);
    for (const series of SERIES) {
      row.timings[series] = PERCENTILES.map(p => {
        const values = value(`${METRIC[series]}P${p}Ms` as MetricName);
        // A side's figure is the median of its runs, and a run without it makes the figure partial: left out.
        if (values.length === 0 || values.length < good.length) return null;
        const middle = median(values);
        if (p === 95 && middle > 0 && (Math.max(...values) - Math.min(...values)) / middle > NOISY_SPREAD) row.noisy = true;
        return middle;
      });
      if (row.timings[series][1] === null && good.length > 0) row.reasons.push(`${series} time is missing`);
    }
    row.startup = (['startupInitMs', 'startupBuildMs', 'startupFirstFrameMs'] as const).map(metric => {
      const values = value(metric);
      return values.length ? median(values) : null;
    });
    const bytes = value('peakTrackedGpuMiB');
    row.peakMiB = bytes.length ? Math.max(...bytes) : null;
    if (row.status === 'inconclusive') row.noisy = true;
    // The raw run with the slowest p99 frame of any series that was measured is the one to open.
    const slowest = good.map(r => ({ r, ms: runMetric(r.run, 'frameIntervalP99Ms') })).filter(x => x.ms !== null).sort((a, b) => b.ms! - a.ms!)[0];
    if (slowest) {
      const interval = slowest.r.run.frames!.interval;
      const worst = interval.reduce((at, v, i) => (v > interval[at] ? i : at), 0);
      row.traces.push({ file: slowest.r.file, outliers: [{ frame: worst, ms: interval[worst] }] });
    }
    rows.push(row);
  }
  return rows;
}

/** Frames far above the run's middle: at least twice the median cost and a millisecond over it. */
function outliers(trace: TraceFile): Outlier[] {
  const frames = trace.frames.filter(f => !f.warmup);
  if (frames.length === 0) return [];
  const middle = median(frames.map(frameCost));
  return frames.map(f => ({ frame: f.frame, ms: frameCost(f) })).filter(o => o.ms > 2 * middle && o.ms > middle + 1)
    .sort((a, b) => b.ms - a.ms).slice(0, 5);
}

function traceRow(trace: TraceFile & { profile?: ProfileRecord }, file: string): Row {
  const row = blank(file, 'trace', 'run');
  const record = trace.profile;
  const kept = trace.frames.filter(f => !f.warmup), first = kept.filter(f => f.view === 0);
  const series: Record<Series, (number | null)[]> = {
    interval: first.map(f => f.intervalMs), cpu: first.map(f => f.cpuMs.total), gpu: kept.map(f => f.gpuMs),
  };
  row.status = 'recorded';
  row.runs = 1;
  for (const name of SERIES) {
    const measured = series[name].filter(v => v !== null).length;
    if (measured >= MIN_FRAMES) {
      const s = summarize(series[name]);
      row.timings[name] = [s.p50, s.p95, s.p99];
    } else row.reasons.push(`${name} time is missing (${measured} of ${MIN_FRAMES} samples needed)`);
  }
  if (first.length < MIN_FRAMES) row.status = 'incomplete';
  const [build, tree] = (trace.meta.build ?? '').split('+');
  if (record) {
    if (!object(record) || !object(record.settings) || !object(record.revision) || !Array.isArray(record.reasons)) {
      throw new Error('not a trace of zorzajs profile: the profile field');
    }
    revisionOf(row, record.revision);
    if (build !== record.revision.commit || (tree === 'working-tree') !== record.revision.workingTree) {
      row.reasons.push(`wrong revision: the trace says build ${trace.meta.build}, its run record ${record.revision.commit}`);
      row.commit = null;
      row.status = 'incomplete';
    }
    row.profile = profileOf('trace', record.settings, record.machine?.browser ?? null, record.machine?.adapter ?? null);
    if (record.status !== 'complete') {
      row.status = 'incomplete';
      row.reasons.push(...record.reasons.map(String));
    }
    row.startup = STARTUP.map(key => numberOrNull(record.startup?.[key]));
    row.peakMiB = numberOrNull(record.counts?.trackedGpuMiB);
  } else {
    row.commit = COMMIT.test(build) ? build : null;
    row.workingTree = tree === 'working-tree';
    const { sceneHash, backend, viewport, quality, adapter, browser } = trace.meta;
    // A trace of a game is compared only when it says everything a profile needs.
    if (row.commit && sceneHash && backend && viewport && quality && adapter && browser) {
      row.profile = ['trace', sceneHash, backend, `${viewport.width}x${viewport.height}`, quality, browser,
        `${adapter.vendor} ${adapter.architecture}`].join(' | ');
    } else row.reasons.push('not comparable: meta does not name the commit, scene, backend, viewport, quality, adapter and browser');
  }
  row.traces.push({ file, outliers: outliers(trace) });
  return row;
}

async function jsonFiles(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(folder, entry.name);
    // A report's raw runs are read through the report.
    if (entry.isDirectory() && entry.name !== 'raw' && entry.name !== 'node_modules') out.push(...await jsonFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.json')) out.push(path);
  }
  return out;
}

/**
 * Reads files and folders of artifacts.
 * @throws {Error} for a path that does not exist and for a file named on its own that is not an artifact.
 */
export async function readArtifacts(paths: readonly string[]): Promise<Dashboard> {
  const files = new Map<string, boolean>();
  for (const path of paths) {
    const full = resolve(path);
    const info = await stat(full).catch(() => { throw new Error(`${path} does not exist`); });
    if (info.isDirectory()) {
      for (const file of await jsonFiles(full)) if (!files.has(file)) files.set(file, false);
    } else files.set(full, true);
  }
  const rows: Row[] = [], notes: Dashboard['notes'] = [];
  type Read = { report: Report; file: string; summary: boolean };
  const reports: Read[] = [], summaries: Read[] = [];
  const captures: { file: string; scenes: string[]; commit: string }[] = [];
  for (const [file, named] of files) {
    let kind = 'file';
    try {
      const value: unknown = JSON.parse(await readFile(file, 'utf8'));
      const head = object(value) ? value : {};
      if (head.schema === 'zorzajs-perf/1') {
        kind = 'report';
        if (Array.isArray(head.profiles)) {
          for (const profile of head.profiles) summaries.push({ report: checkReport(object(profile) ? profile : {}), file, summary: true });
        } else reports.push({ report: checkReport(head), file, summary: false });
      } else if (head.format === TRACE_FORMAT) {
        kind = 'trace';
        rows.push(traceRow(readTrace(value), file));
      } else if (head.format === REPLAY_FORMAT) {
        kind = 'capture';
        const capture = readReplay(value);
        // A game's trace names its scene by hash only.
        captures.push({ file, scenes: [capture.meta.scene, capture.meta.sceneHash], commit: (capture.meta.build ?? '').split('+')[0] });
      } else if (named) {
        throw new Error('not a zorzajs artifact (a bench or perf report, a trace or a capture)');
      } else notes.push({ file, reason: 'not a zorzajs artifact', broken: false });
    } catch (error) {
      const reason = error instanceof SyntaxError ? `not JSON: ${error.message}` : (error as Error).message;
      if (named && kind === 'file') throw new Error(`${file}: ${reason}`);
      notes.push({ file, reason, broken: true });
      if (kind !== 'capture') rows.push({ ...blank(file, kind === 'trace' ? 'trace' : 'bench', 'run'), reasons: [reason] });
    }
  }
  // A summary of several profiles repeats the reports of its folders: one of each is kept, the folder's own first.
  const seen = new Set<string>();
  for (const { report, file, summary } of [...reports, ...summaries]) {
    const key = JSON.stringify([report.settings, report.candidate, report.baseline, report.metrics, report.runs]);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(...await reportRows(report, file, summary));
  }
  // Rows of one revision and profile whose p95 disagree are as noisy as runs that do.
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = `${row.profile} | ${row.commit} ${row.workingTree}`;
    if (row.commit !== null) groups.set(key, [...groups.get(key) ?? [], row]);
  }
  for (const same of groups.values()) {
    for (const series of SERIES) {
      const values = same.map(r => r.timings[series][1]).filter(v => v !== null);
      if (values.length > 1 && Math.max(...values) - Math.min(...values) > NOISY_SPREAD * Math.min(...values)) same.forEach(r => { r.noisy = true; });
    }
  }
  for (const row of rows) row.reasons = [...new Set(row.reasons)];
  const used = new Set<string>();
  for (const row of rows) {
    const scene = row.profile.split(' | ')[1];
    for (const capture of captures) {
      if (row.commit !== null && capture.commit === row.commit && capture.scenes.includes(scene)) {
        row.captures.push(capture.file);
        used.add(capture.file);
      }
    }
  }
  return { rows, notes, otherCaptures: captures.map(c => c.file).filter(f => !used.has(f)) };
}
