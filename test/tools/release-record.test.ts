// The release record tool (tools/release-record.ts): on a small ledger, where the expected results are read off the rows
// by hand, and on the ledger itself, whose rows are counted by their table lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import {
  backendResult, ceilingBytes, exampleLines, measuredBytes, openTables, parseLedger, readPasses, renderRecord, runFacts, startupLines, testResult,
  verdict, type PageOutcome,
} from '../../tools/release-record.ts';
import { planGpuPass } from '../../tools/gpu-pass-cases.ts';

const LEDGER = `
| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 90-1 Door test | A | done | [Page](../../examples/menu-check/main.ts) and [tests](../../test/ui/menu.test.ts#L3). |
| 87-3 Ambient occlusion | A | partial | [Record](experiments/webxr.md) only. |
| X3 Shader graph | C | done | [Record](experiments/shader-graph.md). |

| Experiment | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| G8 One stream | addition | done | Nothing linked. |
| S15 Curves | addition | done | [Tests](../../test/ui/menu.test.ts) and [a missing record](experiments/no-such.md). |

| Check | Waits for |
| --- | --- |
| Safari | a Mac |

| State | Meaning |
| --- | --- |
| done | not a row |
`;
const page = 'examples/menu-check/index.html';
// The parameters are those gpu-pass.ts writes into its summary for the page's runs.
const outcome = (backend: string, ok: boolean): PageOutcome => ({ page, backend, ok, params: planGpuPass(['menu-check']).find(r => r.backend === backend)!.params });

test('the rows are read with their tests and pages', () => {
  const rows = parseLedger(LEDGER);
  assert.deepEqual(rows.map(r => r.id), ['90-1', '87-3', 'X3', 'G8', 'S15']);
  assert.deepEqual(rows.map(r => r.docs.length), [0, 1, 1, 0, 0]);
  assert.deepEqual(openTables(LEDGER), ['- Safari: a Mac']);
  assert.throws(() => parseLedger('| Item | Priority | State | Proof |\n| --- | --- | --- | --- |\n| T2 A | B |\n'), /four cells/);
  assert.deepEqual(rows[0].tests, ['test/ui/menu.test.ts']);
  assert.deepEqual(rows[0].pages, ['examples/menu-check']);
  assert.deepEqual([rows[1].tests, rows[1].pages], [[], []]);
});

test('a row passes only with every fixture run and passed, and an unfinished row is a deferral', () => {
  const [door, ambient, graph, stream] = parseLedger(LEDGER);
  const tests = new Map([['test/ui/menu.test.ts', true]]);
  const both = [outcome('webgpu', true), outcome('webgl2', false)];
  assert.equal(backendResult(door, 'webgpu', both, tests), 'pass');
  assert.equal(backendResult(door, 'webgl2', both, tests), 'fail');
  assert.equal(backendResult(door, 'webgl2', [outcome('webgpu', true)], tests), 'not run');
  assert.equal(backendResult(door, 'webgpu', both, new Map()), 'not run');
  assert.equal(verdict(door, 'pass', 'fail'), 'fail');
  assert.equal(verdict(door, 'pass', 'pass'), 'pass');
  assert.equal(verdict(door, 'pass', 'not run'), 'not run');
  assert.equal(verdict(ambient, 'no fixture', 'no fixture'), 'deferred');
  assert.equal(verdict(graph, 'no fixture', 'no fixture'), 'evaluated');
  assert.equal(verdict(graph, 'fail', 'no fixture'), 'fail');
  assert.equal(verdict(stream, 'no fixture', 'no fixture'), 'no fixture');
});

test('every table line of the real ledger is a row of the record', () => {
  const text = readFileSync(new URL('../../docs/development/status-0.9.0.md', import.meta.url), 'utf8');
  // A table of rows names a priority in its header; its lines past the header and the rule are its rows.
  const lines = text.split(/\n(?!\|)/).map(block => block.trim().split('\n')).filter(block => /^\|.*\| Priority \|/.test(block[0]));
  const count = lines.reduce((n, block) => n + block.length - 2, 0);
  const rows = parseLedger(text);
  assert.ok(count > 200, `${count}`);
  assert.equal(rows.length, count);
  assert.equal(new Set(rows.map(r => r.id)).size, count, 'every id once');
  const pages = new Set(planGpuPass().map(run => posix.dirname(run.page)));
  for (const row of rows) {
    if (row.state === 'done') for (const path of row.pages) assert.ok(pages.has(path), `${row.id} needs ${path} in the GPU pass`);
  }
});

test('the run, the startup bytes and the API examples are read from what the passes and the package leave', () => {
  const facts = runFacts([{ commit: '0123456789abcdef', browser: 'chrome', outcomes: [{ ...outcome('webgpu', true), adapter: 'nvidia lovelace' }] }],
    [{ id: 'menu-check (webgpu)', report: { chrome: { version: 'Chrome/1' }, size: { width: 1920, height: 1080 }, gpuErrors: { count: 2 } } }]);
  assert.match(facts.join('\n'), /`01234567`[\s\S]*Chrome\/1[\s\S]*nvidia lovelace[\s\S]*1920×1080 at 1[\s\S]*errors: menu-check \(webgpu\)/);

  const file = (minified: number) => JSON.stringify({ starts: { webgpu: { minified, brotli: 100 } } });
  const frames = JSON.stringify({ kinds: { scene: { webgl2: { minified: 3000, brotli: 900 } } } });
  const log = 'check-package: ok   Vite 8.4.0, start of each backend, webgpu: 1,200 B minified (ceiling 1,300 B), 90 B brotli (ceiling 99 B)';
  assert.deepEqual([...measuredBytes(log)], [['start, `createEngine`, webgpu', { minified: 1200, brotli: 90 }]]);
  const table = startupLines(ceilingBytes(file(1000), null), ceilingBytes(file(1300), frames), measuredBytes(log)).join('\n');
  assert.match(table, /\| start, `createEngine`, webgpu \| 1,200 \| \+200 \| 90 \| −10 \| measured \|/);
  assert.match(table, /\| first frame, scene, webgl2 \| 3,000 \| new \| 900 \| new \| ceiling \|/);

  const examples = exampleLines(['zorzajs', 'zorzajs/ui'], [{ path: 'docs/reference/api/ui.md',
    text: "Import from 'zorzajs'.\n\n```ts\nimport { x } from 'zorzajs/ui';\n```\n" }]).join('\n');
  assert.match(examples, /1 of 2 entries[^\n]*Without one: `zorzajs`\./);
  assert.match(examples, /\| `zorzajs\/ui` \| \[ui\]\(\.\.\/reference\/api\/ui\.md\) \|/);
});

test('the record names the commit, the open rows and keeps the quiet-machine section', () => {
  const rows = parseLedger(LEDGER);
  const { text, open } = renderRecord(rows, [outcome('webgpu', true), outcome('webgl2', false)],
    new Map([['test/ui/menu.test.ts', true]]), 'abc12345', 'city: 3.1 ms');
  assert.deepEqual(open, ['90-1']);
  assert.match(text, /\| X3 Shader graph \| C \| evaluated \| no fixture \| no fixture \| shader-graph\.md \|/);
  assert.doesNotMatch(text, /## (Startup bytes|API examples|What the pages ran on)/);
  assert.match(text, /commit `abc12345`/);
  assert.match(text, /\| 90-1 Door test \| A \| fail \| pass \| fail \| menu-check, menu \|/);
  assert.match(text, /\*\*87-3\*\* \(partial\): Record only\./);
  assert.match(text, /<!-- quiet-machine begin -->\ncity: 3\.1 ms\n<!-- quiet-machine end -->/);
});

test('a test file needs at least one executed test and a successful summary', () => {
  const counts = { passed: 0, failed: 0, cancelled: 0 };
  assert.equal(testResult({ success: true, counts }), undefined);
  assert.equal(testResult({ success: false, counts }), false);
  assert.equal(testResult({ success: true, counts: { ...counts, passed: 1 } }), true);
  assert.equal(testResult({ success: false, counts: { ...counts, passed: 3, failed: 1 } }), false);
  assert.equal(testResult({ success: false, counts: { ...counts, cancelled: 1 } }), false);
});

test('a browser which never started leaves the fixture outstanding', () => {
  const [door] = parseLedger(LEDGER);
  const tests = new Map([['test/ui/menu.test.ts', true]]);
  const attempt = { ...outcome('webgpu', false), startFailed: true };
  const { text, open } = renderRecord([door], [attempt, outcome('webgl2', true)], tests, 'abcdef12', '');
  assert.deepEqual(open, ['90-1']);
  assert.match(text, /\| not run \| not run \| pass \|/);
  assert.match(text, /browser did not start/);
});

test('a retry replaces the report as well as the result, even if it supplies only a summary', t => {
  const run = (commit: string, report?: object) => {
    const folder = mkdtempSync(join(tmpdir(), 'zorza-release-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const outcomes = [{ ...outcome('webgpu', true), id: 'menu-check', adapter: commit }];
    writeFileSync(join(folder, 'summary.json'), JSON.stringify({ commit, browser: 'chrome', outcomes }));
    if (report) writeFileSync(join(folder, 'menu-check-webgpu.json'), JSON.stringify(report));
    return folder;
  };
  const first = run('abcd0123', { ok: true, stats: { gpuErrors: 1 }, chrome: { version: 'Chrome/1' } });
  const errors = readPasses([first]);
  assert.equal(errors.outcomes[0].ok, false);
  assert.match(errors.facts.join('\n'), /errors: menu-check \(webgpu\)/);
  assert.equal(readPasses([run('abcd0124', { ok: false })]).outcomes[0].ok, false);
  const second = run('deadbeef');
  const retry = readPasses([first, second]);
  assert.equal(retry.outcomes.length, 1);
  assert.equal(retry.outcomes[0].ok, true);
  assert.match(retry.facts.join('\n'), /deadbeef/);
  assert.doesNotMatch(retry.facts.join('\n'), /abcd0123|Chrome\/1|menu-check/);
});

test('the example index recognises side effects and dynamic imports, ignoring code in comments', () => {
  const lines = exampleLines(['zorzajs/gi/worker', 'zorzajs/ui', 'zorzajs'], [{
    path: 'docs/guides/workers.md',
    text: '```ts\n// import { createEngine } from "zorzajs";\nimport "zorzajs/gi/worker";\nconst ui = await import("zorzajs/ui");\n```',
  }]);
  assert.match(lines[0], /2 of 3.*Without one: `zorzajs`\./);
});
