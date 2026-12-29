// The release record tool (tools/release-record.ts) on a small ledger: the expected results are read off the rows by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backendResult, parseLedger, renderRecord, verdict, type PageOutcome } from '../../tools/release-record.ts';

const LEDGER = `
| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 90-1 Door test | A | done | [Page](../../examples/menu-check/main.ts) and [tests](../../test/ui/menu.test.ts#L3). |
| 87-3 Ambient occlusion | A | partial | [Record](experiments/webxr.md) only. |
| X3 Shader graph | C | done | [Record](experiments/shader-graph.md). |

| State | Meaning |
| --- | --- |
| done | not a row |
`;
const page = 'examples/menu-check/index.html';
const outcome = (backend: string, ok: boolean): PageOutcome => ({ page, backend, ok, params: '' });

test('the rows are read with their tests and pages', () => {
  const rows = parseLedger(LEDGER);
  assert.deepEqual(rows.map(r => r.id), ['90-1', '87-3', 'X3']);
  assert.deepEqual(rows[0].tests, ['test/ui/menu.test.ts']);
  assert.deepEqual(rows[0].pages, ['examples/menu-check']);
  assert.deepEqual([rows[1].tests, rows[1].pages], [[], []]);
});

test('a row passes only with every fixture run and passed, and an unfinished row is a deferral', () => {
  const [door, ambient, graph] = parseLedger(LEDGER);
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
  assert.equal(verdict(graph, 'no fixture', 'no fixture'), 'no fixture');
});

test('the record names the commit, the open rows and keeps the quiet-machine section', () => {
  const rows = parseLedger(LEDGER);
  const { text, open } = renderRecord(rows, [outcome('webgpu', true), outcome('webgl2', false)],
    new Map([['test/ui/menu.test.ts', true]]), 'abc12345', 'city: 3.1 ms');
  assert.deepEqual(open, ['90-1']);
  assert.match(text, /commit `abc12345`/);
  assert.match(text, /\| 90-1 Door test \| A \| fail \| pass \| fail \| menu-check, menu \|/);
  assert.match(text, /\*\*87-3\*\* \(partial\): Record only\./);
  assert.match(text, /<!-- quiet-machine begin -->\ncity: 3\.1 ms\n<!-- quiet-machine end -->/);
});
