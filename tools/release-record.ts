// Runs the release checks of the cycle's features and writes the record the plan asks for (docs/development/
// plan-0.9.0-3d.md, release checks for each version): the commit, and by feature the backend, fixture, pass or deferral,
// evidence and known limits. The features are the rows of the ledger (docs/development/status-0.9.0.md): a row's
// fixtures are the tests and check pages its proof links to, so there is one list, not two. A done row without a
// fixture whose proof links a document under docs/development is an evaluation: the document is its evidence.
//
//   node tools/build.ts && node tools/gpu-pass.ts --out <folder>      # the check pages, on both backends
//   node tools/release-record.ts --gpu <folder> [--gpu <folder>…] [--tests] [--check]
//     [--package-log <file>] [--out <file>]
//
// --package-log takes the output of tools/check-package.ts for the measured startup bytes; without it the table holds
// the committed ceilings. --out writes elsewhere than docs/development.
// --tests runs the linked test files; without it their results read "not run". --gpu takes the summary.json of a
// gpu-pass folder; a later folder overrides an earlier one. --check writes nothing and exits 1 when a row that has to
// pass does not. Timings come from a quiet machine: the record keeps the section between the two "quiet" markers as
// somebody wrote it.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { run } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { planGpuPass } from './gpu-pass-cases.ts';
import { gpuErrorReport } from './shot-errors.ts';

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
  size?: { width: number; height: number };
  dpr?: number;
  chrome?: { version?: string };
  gpuErrors?: { count?: number; messages?: unknown[] };
  stats?: { gpuErrors?: unknown };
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

export interface Bytes { minified: number; brotli: number }
/** Startup bytes by what starts: 'start, engine, webgpu' or 'first frame, scene, webgl2'. */
export type Startup = Map<string, Bytes>;

/** The figures of tools/start-ceiling.json and tools/first-frame-ceiling.json, either of which may be missing. */
export function ceilingBytes(starts: string | null, frames: string | null): Startup {
  const bytes: Startup = new Map();
  const add = (what: string, backends: Record<string, Bytes> | undefined): void => {
    for (const [backend, b] of Object.entries(backends ?? {})) bytes.set(`${what}, ${backend}`, { minified: b.minified, brotli: b.brotli });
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
  const line = /(?:(2D )?start of each backend|first frame of ([\w-]+)), (webgpu|webgl2): ([\d,]+) B minified(?: \([^)]*\))?, ([\d,]+) B brotli/g;
  for (const [, flat, kind, backend, minified, brotli] of log.matchAll(line)) {
    const what = kind ? `first frame, ${kind}` : `start, \`createEngine${flat ? '2D' : ''}\``;
    bytes.set(`${what}, ${backend}`, { minified: Number(minified.replaceAll(',', '')), brotli: Number(brotli.replaceAll(',', '')) });
  }
  return bytes;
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

async function runTests(files: readonly string[]): Promise<Map<string, boolean>> {
  const results = new Map<string, boolean>();
  const paths = files.map(f => join(ROOT, f)).filter(f => existsSync(f));
  if (paths.length === 0) return results;
  const stream = run({ files: paths, concurrency: 2 });
  stream.on('test:summary', event => {
    if (!event.file) return;
    const result = testResult(event);
    if (result !== undefined) results.set(posix.relative(ROOT, event.file), result);
  });
  for await (const _ of stream) { /* drain the runner through the last file summary */ }
  return results;
}

interface Pass { commit: string; browser: string; outcomes: (PageOutcome & { id: string })[] }

/** A retry replaces all evidence for that page and query, including the browser, revision and any earlier errors. */
export function readPasses(folders: readonly string[]): { outcomes: PageOutcome[]; facts: string[] } {
  const runs = new Map<string, { pass: Pass; outcome: PageOutcome; report: Report | null; id: string }>();
  for (const folder of folders) {
    const pass = JSON.parse(readFileSync(join(folder, 'summary.json'), 'utf8')) as Pass;
    for (const o of pass.outcomes) {
      const key = JSON.stringify([o.page, o.backend, o.params]);
      const raw = readOr(join(folder, `${o.id}-${o.backend}.json`));
      const report = raw === null ? null : JSON.parse(raw) as Report;
      const ok = o.ok === true && !o.startFailed && (!report || (report.ok !== false && gpuErrors(report) === 0));
      runs.set(key, { pass, outcome: { ...o, ok }, report, id: `${o.id} (${o.backend})` });
    }
  }
  const kept = [...runs.values()];
  return {
    outcomes: kept.map(r => r.outcome),
    facts: runFacts(kept.map(({ pass, outcome }) => ({ commit: pass.commit, browser: pass.browser, outcomes: [outcome] })),
      kept.flatMap(({ id, report }) => report ? [{ id, report }] : [])),
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    gpu: { type: 'string', multiple: true }, tests: { type: 'boolean' }, check: { type: 'boolean' },
    'package-log': { type: 'string' }, out: { type: 'string' },
  } });
  const ledger = readFileSync(join(ROOT, LEDGER), 'utf8');
  const rows = parseLedger(ledger);
  if (rows.length === 0) throw new Error(`no rows read from ${LEDGER}`);
  const { outcomes, facts } = readPasses(values.gpu ?? []);
  const tests = values.tests ? await runTests([...new Set(rows.flatMap(r => r.tests))]) : new Map<string, boolean>();
  const changed = git('status', '--porcelain', '--untracked-files=no') !== '';
  const commit = `${git('rev-parse', '--short=8', 'HEAD')}${changed ? ' with uncommitted changes' : ''}`;
  const target = resolve(ROOT, values.out ?? RECORD);
  const before = readOr(target) ?? '';
  const from = before.indexOf(QUIET_BEGIN), to = before.indexOf(QUIET_END);
  const quiet = from >= 0 && to > from ? before.slice(from + QUIET_BEGIN.length, to) : 'Not measured yet.';
  const log = values['package-log'];
  const entries = Object.keys((JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { exports: Record<string, unknown> }).exports)
    .filter(key => key !== './package.json').map(key => posix.join('zorzajs', key));
  const { text, open } = renderRecord(rows, outcomes, tests, commit, quiet, {
    run: facts,
    startup: startupLines(
      ceilingBytes(released('tools/start-ceiling.json'), released('tools/first-frame-ceiling.json')),
      ceilingBytes(readOr(join(ROOT, 'tools/start-ceiling.json')), readOr(join(ROOT, 'tools/first-frame-ceiling.json'))),
      log ? measuredBytes(readFileSync(log, 'utf8')) : new Map()),
    examples: exampleLines(entries, docPages()),
    open: openTables(ledger),
  });
  if (!values.check) writeFileSync(target, text);
  console.log(`release-record: ${rows.length} features, ${open.length} rows failed or not run${open.length > 0 ? `: ${open.join(' ')}` : ''}`);
  const unsuccessful = outcomes.filter(o => !o.ok);
  for (const o of unsuccessful) console.log(`release-record: ${o.startFailed ? 'not run' : 'failed'} ${o.page} ${o.backend} ${o.params}`);
  if (values.check && (open.length > 0 || unsuccessful.length > 0)) process.exitCode = 1;
}

if (import.meta.main) await main();
