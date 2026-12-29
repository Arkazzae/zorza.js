// Runs the release checks of the cycle's features and writes the record the plan asks for (docs/development/
// plan-0.9.0-3d.md, release checks for each version): the commit, and by feature the backend, fixture, pass or deferral,
// evidence and known limits. The features are the rows of the ledger (docs/development/status-0.9.0.md): a row's
// fixtures are the tests and check pages its proof links to, so there is one list, not two.
//
//   node tools/build.ts && node tools/gpu-pass.ts --out <folder>      # the check pages, on both backends
//   node tools/release-record.ts --gpu <folder> [--gpu <folder>…] [--tests] [--check]
//
// --tests runs the linked test files; without it their results read "not run". --gpu takes the summary.json of a
// gpu-pass folder; a later folder overrides an earlier one. --check writes nothing and exits 1 when a row that has to
// pass does not. Timings come from a quiet machine: the record keeps the section between the two "quiet" markers as
// somebody wrote it.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { run } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { GPU_CASES } from './gpu-pass-cases.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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
}

export interface PageOutcome { page: string; backend: string; ok: boolean; params: string }

export type Result = 'pass' | 'fail' | 'not run' | 'deferred' | 'no fixture';

/** The rows of the ledger's tables, its experiments included. */
export function parseLedger(text: string): Row[] {
  const rows: Row[] = [];
  for (const line of text.split('\n')) {
    const cells = line.split('|').map(c => c.trim());
    if (cells.length !== 6 || !/^([A-Z]?[0-9]+-[0-9A-Z]+|X[0-9]+) /.test(cells[1])) continue;
    const [, item, priority, state, proof] = cells;
    const space = item.indexOf(' ');
    const tests = new Set<string>(), pages = new Set<string>();
    for (const [, target] of proof.matchAll(/\]\(([^)#]+)[^)]*\)/g)) {
      const path = posix.normalize(posix.join(posix.dirname(LEDGER), target));
      if (path.startsWith('test/') && path.endsWith('.test.ts')) tests.add(path);
      else if (path.startsWith('examples/')) pages.add(path.split('/').slice(0, 2).join('/'));
    }
    rows.push({ id: item.slice(0, space), title: item.slice(space + 1), priority, state, proof, tests: [...tests], pages: [...pages] });
  }
  return rows;
}

/** What a backend's fixtures say about a row: the pages that run on it, and the tests, which cover both. */
export function backendResult(row: Row, backend: 'webgpu' | 'webgl2', outcomes: readonly PageOutcome[],
  tests: ReadonlyMap<string, boolean>): Result {
  const cases = GPU_CASES.filter(c => row.pages.includes(posix.dirname(c.page)) && (c.backend === backend || c.backend === 'both' || c.backend === 'auto'));
  const results: (boolean | undefined)[] = row.tests.map(file => tests.get(file));
  for (const c of cases) {
    const found = outcomes.filter(o => o.page === c.page && (o.backend === backend || o.backend === 'auto') && o.params === (c.params ?? ''));
    results.push(found.length > 0 ? found.every(o => o.ok) : undefined);
  }
  if (results.includes(false)) return 'fail';
  if (results.length === 0) return 'no fixture';
  return results.includes(undefined) ? 'not run' : 'pass';
}

/** Pass or deferral of a row: a failed fixture is never a pass, and an unfinished row is never one either. */
export function verdict(row: Row, webgpu: Result, webgl2: Result): Result {
  if (webgpu === 'fail' || webgl2 === 'fail') return 'fail';
  if (row.state !== 'done') return 'deferred';
  if (webgpu === 'not run' || webgl2 === 'not run') return 'not run';
  return webgpu === 'pass' || webgl2 === 'pass' ? 'pass' : 'no fixture';
}

const plain = (markdown: string): string => markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replaceAll('|', '/');

/** A table cell of at most `limit` characters, cut at a word. */
function cell(value: string, limit = 190): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, value.lastIndexOf(' ', limit - 2))} …`;
}

export function renderRecord(rows: readonly Row[], outcomes: readonly PageOutcome[], tests: ReadonlyMap<string, boolean>,
  commit: string, quiet: string): { text: string; open: string[] } {
  const open: string[] = [], limits: string[] = [];
  const lines = rows.map((row) => {
    const webgpu = backendResult(row, 'webgpu', outcomes, tests), webgl2 = backendResult(row, 'webgl2', outcomes, tests);
    const result = verdict(row, webgpu, webgl2);
    // A row without a fixture that is done carries its evidence in its proof: listed, not failed.
    if ((row.priority === 'A' || row.priority.startsWith('B')) && (result === 'fail' || result === 'not run')) open.push(row.id);
    if (result === 'deferred') limits.push(`- **${row.id}** (${row.state}): ${cell(plain(row.proof), 300)}`);
    const fixtures = [...row.pages.map(p => posix.basename(p)), ...row.tests.map(t => posix.basename(t, '.test.ts'))];
    return `| ${row.id} ${cell(row.title, 80)} | ${row.priority} | ${result} | ${webgpu} | ${webgl2} | ${cell(fixtures.join(', ') || '–')} |`;
  });
  const failed = outcomes.filter(o => !o.ok).map(o => `- \`${o.page}\` on ${o.backend}${o.params ? ` (${o.params})` : ''}`);
  const text = [
    '# Release record 0.9.0', '',
    `The checks of commit \`${commit}\`, written by [release-record.ts](../../tools/release-record.ts) from`,
    'the [ledger](status-0.9.0.md), a GPU page pass and the linked tests.', '',
    '## How to read it', '',
    'A row passes when it is done and every linked test and check page passed. A test covers both backends without a',
    'browser. "No fixture" means the evidence is in the ledger and not in a test or a page.', '',
    '## Results by feature', '',
    '| Feature | Priority | Result | WebGPU | WebGL 2 | Fixtures |',
    '| --- | --- | --- | --- | --- | --- |',
    ...lines, '',
    '## Deferrals and known limits', '',
    ...(limits.length > 0 ? limits : ['None.']), '',
    '## Failed check pages', '',
    ...(failed.length > 0 ? failed : ['None.']), '',
    '## Quiet-machine numbers', '',
    QUIET_BEGIN, quiet.trim(), QUIET_END, '',
  ].join('\n');
  return { text, open };
}

async function runTests(files: readonly string[]): Promise<Map<string, boolean>> {
  const results = new Map(files.map(f => [f, existsSync(join(ROOT, f))]));
  const stream = run({ files: files.filter(f => results.get(f)).map(f => join(ROOT, f)), concurrency: 2 });
  stream.on('test:fail', (event) => {
    if (event.file) results.set(posix.relative(ROOT, event.file), false);
  });
  for await (const _ of stream) { /* drained: the listener above keeps what matters */ }
  return results;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { gpu: { type: 'string', multiple: true }, tests: { type: 'boolean' }, check: { type: 'boolean' } } });
  const rows = parseLedger(readFileSync(join(ROOT, LEDGER), 'utf8'));
  if (rows.length === 0) throw new Error(`no rows read from ${LEDGER}`);
  const byRun = new Map<string, PageOutcome>();
  for (const folder of values.gpu ?? []) {
    const summary = JSON.parse(readFileSync(join(folder, 'summary.json'), 'utf8')) as { outcomes: PageOutcome[] };
    for (const o of summary.outcomes) byRun.set(`${o.page} ${o.backend} ${o.params}`, o);
  }
  const tests = values.tests ? await runTests([...new Set(rows.flatMap(r => r.tests))]) : new Map<string, boolean>();
  const commit = execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const target = join(ROOT, RECORD);
  const before = existsSync(target) ? readFileSync(target, 'utf8') : '';
  const from = before.indexOf(QUIET_BEGIN), to = before.indexOf(QUIET_END);
  const quiet = from >= 0 && to > from ? before.slice(from + QUIET_BEGIN.length, to) : 'Not measured yet.';
  const { text, open } = renderRecord(rows, [...byRun.values()], tests, commit, quiet);
  if (!values.check) writeFileSync(target, text);
  console.log(`release-record: ${rows.length} features, ${open.length} A or B rows failed or not run${open.length > 0 ? `: ${open.join(' ')}` : ''}`);
  if (values.check && open.length > 0) process.exitCode = 1;
}

if (import.meta.main) await main();
