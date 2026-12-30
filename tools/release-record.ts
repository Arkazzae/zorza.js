// Runs the release checks of the cycle's features and writes the record the plan asks for (docs/development/
// plan-0.9.0-3d.md, release checks for each version): the commit, and by feature the backend, fixture, pass or deferral,
// evidence and known limits. The features are the rows of the ledger (docs/development/status-0.9.0.md): a row's
// fixtures are the tests and check pages its proof links to, so there is one list, not two. A done row without a
// fixture whose proof links a document under docs/development is an evaluation: the document is its evidence.
//
//   node tools/build.ts && node tools/gpu-pass.ts --out <folder>      # the check pages, on both backends
//   node tools/release-record.ts --gpu <folder> [--gpu <folder>…] [--tests] [--check]
//     [--package-log <file>] [--out <file>] [--strict]
//   node tools/release-record.ts --strict --gpu <folder> [--gpu <retry>…] --tests --package-log <file>
//
// --package-log takes the output of tools/check-package.ts for the measured startup bytes; without it the table holds
// the committed ceilings. --out writes elsewhere than docs/development.
// --tests runs the linked test files; without it their results read "not run". --gpu takes the summary.json of a
// gpu-pass folder; a later folder overrides an earlier one. --check writes nothing and exits 1 when a row that has to
// pass does not. Timings come from a quiet machine: the record keeps the section between the two "quiet" markers as
// somebody wrote it.
// --strict checks the release without writing. It requires the complete GPU plan at 300 or more measured frames,
// raw reports from matching browser inputs, all mandatory rows closed, linked tests and a successful package check.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { run } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { planGpuPass, type PlannedRun } from './gpu-pass-cases.ts';
import { outcomeOf } from './gpu-pass.ts';
import { gpuErrorReport, webglErrors } from './shot-errors.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** The runs of a full GPU pass, with each run's parameters as its outcome holds them. */
const RUNS = planGpuPass();
const LEDGER = 'docs/development/status-0.9.0.md';
const RECORD = 'docs/development/release-record-0.9.0.md';
const QUIET_BEGIN = '<!-- quiet-machine begin -->', QUIET_END = '<!-- quiet-machine end -->';

export interface Row {
  id: string;
  title: string;
  priority: string;
  state: string;
  proof: string;
  /** Test files and check page folders the proof links to, from the repository's root. */
  tests: string[];
  pages: string[];
  /** Existing documents under docs/development that the proof links to, the ledger aside. */
  docs: string[];
}

export interface PageOutcome {
  page: string;
  backend: string;
  ok: boolean;
  startFailed?: boolean;
  params: string;
  /** The WebGPU adapter the page got, empty on WebGL 2. */
  adapter?: string;
}

export type Result = 'pass' | 'fail' | 'not run' | 'deferred' | 'evaluated' | 'no fixture';

/** The header cells and body lines of each table in a Markdown text. */
function tables(text: string): { head: string[]; body: string[] }[] {
  const found: { head: string[]; body: string[] }[] = [];
  let lines: string[] = [];
  for (const line of [...text.split('\n'), '']) {
    if (line.startsWith('|')) lines.push(line);
    else if (lines.length > 0) {
      found.push({ head: lines[0].split('|').slice(1, -1).map(c => c.trim()), body: lines.slice(2) });
      lines = [];
    }
  }
  return found;
}

/**
 * Every row of the ledger's tables of items and experiments, whatever its id. A row that does not have the four cells
 * of those tables is an error, so that none is left out of the record without a word.
 */
export function parseLedger(text: string): Row[] {
  const rows: Row[] = [];
  for (const table of tables(text)) {
    if (table.head[0] !== 'Item' && table.head[0] !== 'Experiment') continue;
    for (const line of table.body) {
      const cells = line.split('|').map(c => c.trim());
      if (cells.length !== 6) throw new Error(`a ledger row does not have four cells: ${line.slice(0, 80)}`);
      const [, item, priority, state, proof] = cells;
      const space = item.indexOf(' ');
      const tests = new Set<string>(), pages = new Set<string>(), docs = new Set<string>();
      for (const [, target] of proof.matchAll(/\]\(([^)#]+)[^)]*\)/g)) {
        const path = posix.normalize(posix.join(posix.dirname(LEDGER), target));
        if (path.startsWith('test/') && path.endsWith('.test.ts')) tests.add(path);
        else if (path.startsWith('examples/')) pages.add(path.split('/').slice(0, 2).join('/'));
        else if (path.startsWith('docs/development/') && path !== LEDGER && existsSync(join(ROOT, path))) docs.add(path);
      }
      rows.push({
        id: item.slice(0, space), title: item.slice(space + 1), priority, state, proof,
        tests: [...tests], pages: [...pages], docs: [...docs],
      });
    }
  }
  return rows;
}

/** The ledger's tables of what stays open outside its rows: what this host cannot check and what users reported. */
export function openTables(text: string): string[] {
  return tables(text)
    .filter(t => t.head[0] === 'Check' || t.head[0] === 'Report')
    .flatMap(t => t.body.map(line => `- ${cell(line.split('|').slice(1, -1).map(c => plain(c.trim())).join(': '), 300)}`));
}

/** What a backend's fixtures say about a row: the pages that run on it, and the tests, which cover both. */
export function backendResult(row: Row, backend: 'webgpu' | 'webgl2', outcomes: readonly PageOutcome[],
  tests: ReadonlyMap<string, boolean>): Result {
  const runs = RUNS.filter(r => row.pages.includes(posix.dirname(r.page)) && (r.backend === backend || r.backend === 'auto'));
  const results: (boolean | undefined)[] = row.tests.map(file => tests.get(file));
  for (const r of runs) {
    const found = outcomes.filter(o => o.page === r.page && o.backend === r.backend && o.params === r.params);
    if (found.length === 0) results.push(undefined);
    for (const o of found) results.push(o.startFailed ? undefined : o.ok === true);
  }
  if (results.includes(false)) return 'fail';
  if (results.length === 0) return 'no fixture';
  return results.includes(undefined) ? 'not run' : 'pass';
}

/**
 * Pass or deferral of a row: a failed fixture is never a pass, and an unfinished row is never one either. A done row
 * that no fixture covers is evaluated when it links a document of its own.
 */
export function verdict(row: Row, webgpu: Result, webgl2: Result): Result {
  if (webgpu === 'fail' || webgl2 === 'fail') return 'fail';
  if (row.state !== 'done') return 'deferred';
  if (webgpu === 'not run' || webgl2 === 'not run') return 'not run';
  if (webgpu === 'pass' || webgl2 === 'pass') return 'pass';
  return row.docs.length > 0 ? 'evaluated' : 'no fixture';
}

/** Unfinished rows can hide skipped fixtures behind a deferral in the historical record. */
export function strictRows(rows: readonly Row[], outcomes: readonly PageOutcome[], tests: ReadonlyMap<string, boolean>): string[] {
  const issues: string[] = [];
  for (const row of rows) {
    if (row.priority === 'A') {
      const result = verdict(row, backendResult(row, 'webgpu', outcomes, tests), backendResult(row, 'webgl2', outcomes, tests));
      if (result !== 'pass' && result !== 'evaluated') issues.push(`${row.id}: mandatory row is ${row.state} (${result})`);
    }
    for (const file of row.tests) {
      if (!tests.get(file)) issues.push(`${row.id}: ${file} ${tests.has(file) ? 'failed' : 'did not run'}`);
    }
  }
  return issues;
}

const plain = (markdown: string): string => markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replaceAll('|', '/');

/** A table cell of at most `limit` characters, cut at a word. */
function cell(value: string, limit = 190): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, value.lastIndexOf(' ', limit - 2))} …`;
}

/** What the record says beside the rows. Each part is left out when the tool was not given it. */
export interface Context {
  /** Lines of the section on what the pages ran on. */
  run?: readonly string[];
  /** Lines of the section on startup bytes. */
  startup?: readonly string[];
  /** Lines of the section on the API examples. */
  examples?: readonly string[];
  /** Entries of the ledger's other tables of open points. */
  open?: readonly string[];
}

export function renderRecord(rows: readonly Row[], outcomes: readonly PageOutcome[], tests: ReadonlyMap<string, boolean>,
  commit: string, quiet: string, context: Context = {}): { text: string; open: string[] } {
  const open: string[] = [], limits: string[] = [];
  const lines = rows.map((row) => {
    const webgpu = backendResult(row, 'webgpu', outcomes, tests), webgl2 = backendResult(row, 'webgl2', outcomes, tests);
    const result = verdict(row, webgpu, webgl2);
    if (result === 'fail' || result === 'not run') open.push(row.id);
    if (result === 'deferred') limits.push(`- **${row.id}** (${row.state}): ${cell(plain(row.proof), 300)}`);
    const fixtures = [
      // A linked page that the GPU pass does not run proves nothing here.
      ...row.pages.map(p => `${posix.basename(p)}${RUNS.some(r => posix.dirname(r.page) === p) ? '' : ' (not in the pass)'}`),
      ...row.tests.map(t => posix.basename(t, '.test.ts')),
      ...(result === 'evaluated' ? row.docs.map(d => posix.basename(d)) : []),
    ];
    return `| ${row.id} ${cell(row.title, 80)} | ${row.priority} | ${result} | ${webgpu} | ${webgl2} | ${cell(fixtures.join(', ') || '–')} |`;
  });
  const failed = outcomes.filter(o => !o.ok || o.startFailed).map(o => `- \`${o.page}\` on ${o.backend}${o.params ? ` (${o.params})` : ''}${o.startFailed ? ' (browser did not start)' : ''}`);
  const section = (title: string, lines?: readonly string[]): string[] => lines?.length ? [`## ${title}`, '', ...lines, ''] : [];
  limits.push(...context.open ?? []);
  const text = [
    '# Release record 0.9.0', '',
    `The checks of commit \`${commit}\`, written by [release-record.ts](../../tools/release-record.ts) from`,
    'the [ledger](status-0.9.0.md), a GPU page pass and the linked tests.', '',
    '## How to read it', '',
    'A row passes when it is done and every linked test and check page passed. A test covers both backends without a',
    'browser. "Evaluated" is a study or a measurement, proven by the document it links. "No fixture" means the',
    'evidence is in the ledger and not in a test, a page or such a document.', '',
    ...section('What the pages ran on', context.run),
    '## Results by feature', '',
    '| Feature | Priority | Result | WebGPU | WebGL 2 | Fixtures |',
    '| --- | --- | --- | --- | --- | --- |',
    ...lines, '',
    '## Deferrals and known limits', '',
    ...(limits.length > 0 ? limits : ['None.']), '',
    '## Failed check pages', '',
    ...(failed.length > 0 ? failed : ['None.']), '',
    ...section('Startup bytes', context.startup),
    ...section('API examples', context.examples),
    '## Quiet-machine numbers', '',
    QUIET_BEGIN, quiet.trim(), QUIET_END, '',
  ].join('\n');
  return { text, open };
}

interface Report {
  ok?: boolean;
  error?: string | null;
  page?: string;
  url?: string;
  mode?: string;
  frames?: number;
  pageFrames?: number;
  frameIntervalMs?: { count: number };
  heap?: { growthBytes: number };
  size?: { width: number; height: number };
  dpr?: number;
  chrome?: { version?: string; flags?: string[] | null };
  adapter?: { fallback: boolean; architecture?: string; description?: string } | null;
  console?: { errors: unknown[]; warnings: { text: string }[] };
  exceptions?: unknown[];
  profile?: unknown;
  gpuErrors?: { count?: number; messages?: unknown[] };
  stats?: { gpuErrors?: unknown; lateCompiles?: number };
}

function gpuErrors(report: Report): number {
  return gpuErrorReport(report.gpuErrors, report.gpuErrors?.count, report.gpuErrors?.messages, report.stats?.gpuErrors).count;
}

/** Revision, browser, adapter, backend and resolution of the pages, from the summaries and reports of the passes. */
export function runFacts(passes: readonly { commit: string; browser: string; outcomes: readonly PageOutcome[] }[],
  reports: readonly { id: string; report: Report }[]): string[] {
  if (passes.length === 0) return [];
  const list = (values: Iterable<string>): string => [...new Set(values)].filter(Boolean).sort().join(', ') || 'not reported';
  const outcomes = passes.flatMap(p => [...p.outcomes]);
  const errors = reports.filter(r => gpuErrors(r.report) > 0).map(r => r.id);
  return [
    `- Revision of the pages: ${list(passes.map(p => `\`${p.commit.slice(0, 8)}\``))}.`,
    `- Browser: ${list(reports.map(r => r.report.chrome?.version ?? ''))}${reports.length === 0 ? ` (${list(passes.map(p => p.browser))})` : ''}.`,
    `- WebGPU adapter: ${list(outcomes.filter(o => o.backend !== 'webgl2').map(o => o.adapter ?? ''))}. WebGL 2 reports none.`,
    `- Backends: ${list(outcomes.map(o => o.backend))}.`,
    `- Page size in CSS pixels, with its device pixel ratio: ${list(reports.map(r => r.report.size
      ? `${r.report.size.width}×${r.report.size.height} at ${r.report.dpr ?? 1}` : ''))}.`,
    `- Page runs with GPU validation errors: ${errors.length > 0 ? errors.sort().join(', ') : 'none'}.`,
  ];
}

export interface Bytes { minified: number; brotli: number; rounds?: number }
/** Startup bytes by what starts: 'start, engine, webgpu' or 'first frame, scene, webgl2'. */
export type Startup = Map<string, Bytes>;

/** The figures of tools/start-ceiling.json and tools/first-frame-ceiling.json, either of which may be missing. */
export function ceilingBytes(starts: string | null, frames: string | null): Startup {
  const bytes: Startup = new Map();
  const add = (what: string, backends: Record<string, Bytes> | undefined): void => {
    for (const [backend, b] of Object.entries(backends ?? {})) bytes.set(`${what}, ${backend}`, b);
  };
  if (starts !== null) {
    const file = JSON.parse(starts) as { starts?: Record<string, Bytes>; starts2d?: Record<string, Bytes> };
    add('start, `createEngine`', file.starts);
    add('start, `createEngine2D`', file.starts2d);
  }
  if (frames !== null) {
    const file = JSON.parse(frames) as { kinds?: Record<string, Record<string, Bytes>> };
    for (const [kind, backends] of Object.entries(file.kinds ?? {})) add(`first frame, ${kind}`, backends);
  }
  return bytes;
}

/** The measured figures in the output of tools/check-package.ts. */
export function measuredBytes(log: string): Startup {
  const bytes: Startup = new Map();
  const line = /(?:(2D )?start of each backend|first frame of ([\w-]+)), (webgpu|webgl2): ([\d,]+) B minified(?: \([^)]*\))?, ([\d,]+) B brotli(?:.*?, (\d+) rounds?\b)?/g;
  for (const [, flat, kind, backend, minified, brotli, rounds] of log.matchAll(line)) {
    const what = kind ? `first frame, ${kind}` : `start, \`createEngine${flat ? '2D' : ''}\``;
    const size: Bytes = { minified: Number(minified.replaceAll(',', '')), brotli: Number(brotli.replaceAll(',', '')) };
    if (rounds) size.rounds = Number(rounds);
    bytes.set(`${what}, ${backend}`, size);
  }
  return bytes;
}

/** A reported size alone need not come from a completed, local check of the package being released. */
export function packageIssues(log: string, version: string, ceilings: Startup): string[] {
  const issues: string[] = [];
  const lines = log.split(/\r?\n/).filter(line => /^check-package: (?:ok |FAIL|passed )/.test(line));
  const passed = lines.pop()?.match(/^check-package: passed \((\d+) checks\)$/);
  if (!passed || Number(passed[1]) !== lines.length || lines.some(line => !line.startsWith('check-package: ok '))) {
    issues.push('expected one complete, successful check-package log');
  }
  if (!lines.some(line => line.includes(` contents: zorzajs-${version}.tgz:`))) {
    issues.push(`missing package contents for zorzajs-${version}.tgz`);
  }
  const measured = measuredBytes(lines.filter(line => line.includes(' B minified (ceiling ') && line.includes(' B brotli (ceiling ')).join('\n'));
  if (ceilings.size === 0) issues.push('missing package ceilings');
  for (const [what, ceiling] of ceilings) {
    const size = measured.get(what);
    if (!size) {
      issues.push(`missing package measurement: ${what}`);
      continue;
    }
    for (const metric of ['minified', 'brotli', 'rounds'] as const) {
      const limit = ceiling[metric], actual = size[metric];
      if (limit === undefined) continue;
      if (actual === undefined || !Number.isSafeInteger(actual) || actual <= 0 || actual > limit) {
        issues.push(`${what}: ${metric} ${actual ?? 'missing'} (ceiling ${limit})`);
      }
    }
  }
  return issues;
}

/** This revision against the release before: a measured figure where one was given, its ceiling otherwise. */
export function startupLines(before: Startup, ceilings: Startup, measured: Startup): string[] {
  if (ceilings.size === 0) return [];
  const figure = (n: number): string => n.toLocaleString('en-US');
  const change = (now: number, then: number): string => now === then ? '±0' : `${now > then ? '+' : '−'}${figure(Math.abs(now - then))}`;
  const rows = [...ceilings].map(([what, ceiling]) => {
    const now = measured.get(what) ?? ceiling, then = before.get(what);
    const figures = `${figure(now.minified)} | ${then ? change(now.minified, then.minified) : 'new'} | ${figure(now.brotli)} | ${then ? change(now.brotli, then.brotli) : 'new'}`;
    return `| ${what} | ${figures} | ${measured.has(what) ? 'measured' : 'ceiling'} |`;
  });
  return [
    'Bytes of what a Vite build of an entry page loads, against the ceilings 0.8.2 was held to. A "ceiling" figure is',
    'the committed limit, which the package check holds the build at or under.', '',
    '| Page | Minified | Against 0.8.2 | Brotli | Against 0.8.2 | Figure |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
  ];
}

/** For each entry of the package, the first page of the docs with a code block that imports it. */
export function exampleLines(entries: readonly string[], pages: readonly { path: string; text: string }[]): string[] {
  const first = new Map<string, string>();
  for (const page of pages) {
    for (const block of page.text.matchAll(/^```(?:ts|js|tsx|html)\b[^\n]*\n([\s\S]*?)^```/gm)) {
      // The worker entries install themselves with a side-effect import. Comments that show an import do not count.
      for (const { fileName } of ts.preProcessFile(block[1], true, true).importedFiles) {
        if (!first.has(fileName)) first.set(fileName, page.path);
      }
    }
  }
  const without: string[] = [];
  const rows = entries.map((entry) => {
    const page = first.get(entry);
    if (!page) without.push(entry);
    return `| \`${entry}\` | ${page ? `[${posix.basename(page, '.md')}](${posix.relative(posix.dirname(RECORD), page)})` : 'none'} |`;
  });
  return [
    `${entries.length - without.length} of ${entries.length} entries have a code example in the reference or a guide.`
    + `${without.length > 0 ? ` Without one: ${without.map(e => `\`${e}\``).join(', ')}.` : ''}`, '',
    '| Entry | Example |', '| --- | --- |', ...rows,
  ];
}

const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const readOr = (file: string): string | null => existsSync(file) ? readFileSync(file, 'utf8') : null;

/** A file of the 0.8.2 tag, or null where the clone does not have it. */
function released(file: string): string | null {
  try {
    return execFileSync('git', ['show', `v0.8.2:${file}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/** The API examples of the docs: the reference pages first, then the guides and the start pages. */
function docPages(): { path: string; text: string }[] {
  return ['docs/reference/api', 'docs/guides', 'docs/start'].flatMap(folder => readdirSync(join(ROOT, folder))
    .filter(name => name.endsWith('.md')).sort()
    .map(name => ({ path: `${folder}/${name}`, text: readFileSync(join(ROOT, folder, name), 'utf8') })));
}

/** Skipped files and files that produced no summary cannot establish a pass. */
export function testResult({ success, counts }: { success: boolean; counts: { passed: number; failed: number; cancelled: number } }): boolean | undefined {
  if (!success || counts.failed > 0 || counts.cancelled > 0) return false;
  return counts.passed > 0 ? true : undefined;
}

async function runTests(files: readonly string[], strict: boolean): Promise<Map<string, boolean>> {
  const results = new Map<string, boolean>();
  const paths = files.map(f => join(ROOT, f)).filter(f => existsSync(f));
  if (paths.length === 0) return results;
  const stream = run({ files: paths, concurrency: 2, execArgv: strict ? ['--expose-gc'] : undefined });
  stream.on('test:summary', event => {
    if (!event.file) return;
    const result = testResult(event);
    if (result !== undefined) results.set(posix.relative(ROOT, event.file), result);
  });
  for await (const _ of stream) { /* drain the runner through the last file summary */ }
  return results;
}

/** Include the site, the GI pages and the runner with its actual local imports (including fixture generators).
 * A release-record, test or documentation change alone does not invalidate a long GPU pass. */
export function browserInputs(): string[] {
  const inputs = new Set(['src', 'shaders', 'examples', 'tools/gpu-pass.ts', 'tools/shot.ts', 'tools/chrome-gamescope.sh', 'tools/chrome-xvfb.sh']);
  for (const run of RUNS) {
    if (run.prepare) inputs.add(run.prepare[0]);
    if (run.gi) {
      inputs.add(run.page);
      inputs.add(posix.join(posix.dirname(run.page), 'page.ts'));
    }
  }
  for (const path of inputs) {
    if (!path.endsWith('.ts')) continue;
    for (const { fileName } of ts.preProcessFile(readFileSync(join(ROOT, path), 'utf8'), true, true).importedFiles) {
      if (!fileName.startsWith('.')) continue;
      const file = posix.join(posix.dirname(path), fileName);
      if (!inputs.has(file.split('/')[0])) inputs.add(file);
    }
  }
  return [...inputs];
}

function revisionIssues(commits: Set<string>): string[] {
  const inputs = browserInputs(), issues: string[] = [];
  for (const commit of commits) {
    if (!/^[\da-f]{40}$/.test(commit)) {
      issues.push(`invalid GPU commit: ${commit}`);
      continue;
    }
    try {
      const changed = git('diff', '--name-only', `${commit}^{commit}`, 'HEAD', '--', ...inputs);
      if (changed) issues.push(`GPU commit ${commit} differs from HEAD in browser inputs:\n${changed}`);
    } catch {
      issues.push(`cannot compare GPU commit ${commit} to HEAD (is it in this clone?)`);
    }
  }
  return issues;
}

interface Outcome extends PageOutcome {
  id: string; mode?: string; started?: string | null; checks?: string; error?: string;
}
interface Pass { commit: string; browser: string; profile?: string | null; outcomes: Outcome[] }

/** Some pages report these counters on individual checks instead of the top-level stats. */
function badCounters(stats: unknown, issues: string[]): void {
  if (!stats || typeof stats !== 'object') return;
  for (const [field, value] of Object.entries(stats)) {
    if (field === 'lateCompiles' && value !== 0) issues.push('late compiles');
    else if (field === 'gpuErrors' && value !== 0 && !(Array.isArray(value) && !value.length)) issues.push('invalid or nonzero GPU errors');
    else if (typeof value === 'object') badCounters(value, issues);
  }
}

function reportIssues(run: PlannedRun, o: Outcome, report: Report, file: string): string[] {
  const issues: string[] = [];
  const url = URL.parse(report.url ?? '');
  const page = o.mode === 'plain' ? url?.pathname.slice(1) : url?.searchParams.get('page');
  if (o.mode !== 'plain') url?.searchParams.delete('page');
  if (o.id !== run.id || o.backend !== run.backend || o.page !== run.page || o.params !== run.params || report.page !== run.page || page !== run.page
    || url?.searchParams.toString() !== run.params || report.mode !== o.mode
    || (run.mode ? o.mode !== run.mode : o.mode !== 'opaque' && o.mode !== 'plain')) {
    issues.push('page, query or mode does not match the GPU plan');
  }
  const { frames = 0, pageFrames = 0, size, dpr = 0 } = report;
  if (!Number.isSafeInteger(frames) || frames < 300 || report.frameIntervalMs?.count !== frames
    || !Number.isSafeInteger(pageFrames) || pageFrames < frames) {
    issues.push(`expected at least 300 measured frames (requested ${report.frames}, intervals ${report.frameIntervalMs?.count}, page ${report.pageFrames})`);
  }
  if (!report.chrome?.version || !size || ![size.width, size.height, dpr].every(n => Number.isFinite(n) && n > 0)
    || !Number.isFinite(report.heap?.growthBytes) || report.profile != null) issues.push('missing or invalid browser, viewport, heap or profile');
  const adapter = report.adapter;
  if ((run.backend === 'webgpu' && adapter?.fallback !== false) || adapter?.fallback
    || /swiftshader|llvmpipe/i.test(`${o.adapter} ${adapter?.architecture} ${adapter?.description}`)
    || report.chrome?.flags?.some(f => /^--use-(?:angle|gl)=swiftshader/.test(f))) issues.push('missing or software GPU adapter');
  if (report.gpuErrors?.count !== 0 || !Array.isArray(report.gpuErrors?.messages) || gpuErrors(report) !== 0) issues.push('invalid or nonzero GPU error report');
  if (!Array.isArray(report.exceptions) || report.exceptions.length || !Array.isArray(report.console?.errors) || report.console.errors.length
    || !Array.isArray(report.console.warnings) || webglErrors(report.console.warnings.map(w => w.text)).length) issues.push('invalid console or browser errors');
  badCounters(report.stats, issues);
  // Apply the same backend, failed-check and legacy error rules as gpu-pass, even to a green summary.
  const raw = outcomeOf(run, file, 0);
  if (!raw.ok) issues.push(raw.error);
  if (o.ok !== true || o.startFailed !== false || o.error || o.started !== raw.started || o.checks !== raw.checks || o.adapter !== raw.adapter) {
    issues.push('failed or inconsistent GPU summary');
  }
  return [...new Set(issues)];
}

/** Later folders replace all evidence for the same case. Two ids can exercise the same URL in different frames. */
export function readPasses(folders: readonly string[], strict = false): { outcomes: PageOutcome[]; facts: string[]; issues: string[] } {
  const issues: string[] = [];
  const keyOf = (run: { id: string; backend: string }): string => `${run.id}-${run.backend}`;
  const plan = new Map(RUNS.map(r => [keyOf(r), r]));
  const runs = new Map<string, { folder: string; pass: Pass; o: Outcome }>();
  for (const folder of folders) {
    const file = join(folder, 'summary.json');
    let pass: Pass;
    try {
      pass = JSON.parse(readFileSync(file, 'utf8')) as Pass;
      if (typeof pass.commit !== 'string' || !Array.isArray(pass.outcomes)) throw new Error('invalid commit or outcomes');
    } catch (error) {
      if (!strict) throw error;
      issues.push(`${file}: ${error}`);
      continue;
    }
    const seen = new Set<string>();
    for (const o of pass.outcomes) {
      if (strict && (!o || !plan.has(keyOf(o)) || seen.has(keyOf(o)))) {
        issues.push(`${file}: unknown or duplicate GPU case ${o && keyOf(o)}`);
        continue;
      }
      const key = strict ? keyOf(o) : JSON.stringify([o.page, o.backend, o.params]);
      seen.add(key);
      runs.set(key, { folder, pass, o });
    }
  }
  if (strict) {
    const missing = [...plan.keys()].filter(key => !runs.has(key));
    if (missing.length) issues.push(`missing ${missing.length}/${plan.size} GPU cases: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ', …' : ''}`);
    issues.push(...revisionIssues(new Set([...runs.values()].map(({ pass }) => pass.commit))));
  }
  const kept = [...runs.values()].map(({ folder, pass, o }) => {
    const file = join(folder, `${keyOf(o)}.json`);
    let report: Report | null = null;
    const before = issues.length;
    try {
      const raw = readOr(file);
      report = raw === null ? null : JSON.parse(raw) as Report;
      if (strict) {
        if (!report || typeof report !== 'object') throw new Error('missing or invalid raw report');
        if (pass.browser !== 'chrome' || pass.profile != null) issues.push(`${file}: expected Chrome without a device profile`);
        const errors = reportIssues(plan.get(keyOf(o))!, o, report, file);
        if (errors.length) issues.push(`${file}: ${errors.join(', ')}`);
      }
    } catch (error) {
      if (!strict) throw error;
      issues.push(`${file}: ${error}`);
    }
    const ok = before === issues.length && o.ok === true && !o.startFailed && (!report || (report.ok !== false && gpuErrors(report) === 0));
    return { pass, outcome: { ...o, ok }, report, id: `${o.id} (${o.backend})` };
  });
  return {
    issues,
    outcomes: kept.map(r => r.outcome),
    facts: runFacts(kept.map(({ pass, outcome }) => ({ commit: pass.commit, browser: pass.browser, outcomes: [outcome] })),
      kept.flatMap(({ id, report }) => report ? [{ id, report }] : [])),
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    gpu: { type: 'string', multiple: true }, tests: { type: 'boolean' }, check: { type: 'boolean' },
    'package-log': { type: 'string' }, out: { type: 'string' }, strict: { type: 'boolean', default: false },
  } });
  const { strict } = values, log = values['package-log'];
  if (strict && (!values.gpu?.length || !values.tests || !log)) {
    console.error('release-record: --strict requires --gpu <folder> --tests --package-log <file>');
    process.exitCode = 1;
    return;
  }
  const ledger = readFileSync(join(ROOT, LEDGER), 'utf8');
  const rows = parseLedger(ledger);
  if (rows.length === 0) throw new Error(`no rows read from ${LEDGER}`);
  const { outcomes, facts, issues } = readPasses(values.gpu ?? [], strict);
  const tests = values.tests ? await runTests([...new Set(rows.flatMap(r => r.tests))], strict) : new Map<string, boolean>();
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string; exports: Record<string, unknown> };
  const ceilings = ceilingBytes(readOr(join(ROOT, 'tools/start-ceiling.json')), readOr(join(ROOT, 'tools/first-frame-ceiling.json')));
  const packageLog = log ? readFileSync(log, 'utf8') : '';
  if (strict) {
    const dirty = git('status', '--porcelain', '--', ...browserInputs());
    if (dirty) issues.push(`uncommitted browser inputs:\n${dirty}`);
    issues.push(...strictRows(rows, outcomes, tests), ...packageIssues(packageLog, manifest.version, ceilings));
    for (const issue of issues) console.error(`release-record: ${issue}`);
  }
  const changed = git('status', '--porcelain', '--untracked-files=no') !== '';
  const commit = `${git('rev-parse', '--short=8', 'HEAD')}${changed ? ' with uncommitted changes' : ''}`;
  const target = resolve(ROOT, values.out ?? RECORD);
  const before = readOr(target) ?? '';
  const from = before.indexOf(QUIET_BEGIN), to = before.indexOf(QUIET_END);
  const quiet = from >= 0 && to > from ? before.slice(from + QUIET_BEGIN.length, to) : 'Not measured yet.';
  const entries = Object.keys(manifest.exports)
    .filter(key => key !== './package.json').map(key => posix.join('zorzajs', key));
  const { text, open } = renderRecord(rows, outcomes, tests, commit, quiet, {
    run: facts,
    startup: startupLines(
      ceilingBytes(released('tools/start-ceiling.json'), released('tools/first-frame-ceiling.json')),
      ceilings, measuredBytes(packageLog)),
    examples: exampleLines(entries, docPages()),
    open: openTables(ledger),
  });
  if (!values.check && !strict) writeFileSync(target, text);
  console.log(`release-record: ${rows.length} features, ${open.length} rows failed or not run${open.length > 0 ? `: ${open.join(' ')}` : ''}`);
  const unsuccessful = outcomes.filter(o => !o.ok);
  for (const o of unsuccessful) console.log(`release-record: ${o.startFailed ? 'not run' : 'failed'} ${o.page} ${o.backend} ${o.params}`);
  if ((values.check || strict) && (issues.length > 0 || open.length > 0 || unsuccessful.length > 0)) process.exitCode = 1;
}

if (import.meta.main) await main();
