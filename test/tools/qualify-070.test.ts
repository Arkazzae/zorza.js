import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { qualificationRows, type QualificationRow } from '../../tools/bench/release-070-plan.ts';
import { runQualification } from '../../tools/qualify-070.ts';

test('M5 qualification includes independent calibration before release rows and no diagnostic launches', () => {
  const rows = qualificationRows('/source', 'test', '/baseline');
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  assert.ok(rows.findIndex(row => row.id === 'r1') < rows.findIndex(row => row.id.startsWith('f2-')));
  assert.ok(rows[0].args.includes('zorza,zorza-aa1,zorza-aa2,zorza-aa3'));
  assert.ok(rows.filter(row => row.id.startsWith('r2-')).every(row => row.args.includes('zorza-060=/baseline')));
  assert.ok(rows.filter(row => row.id.startsWith('f2-')).every(row => !row.args.includes('zorza-060=/baseline')));
  assert.ok(rows.some(row => row.id === 'volume-webgl2-shadows-ultra'));
  assert.ok(rows.some(row => row.id === '2d-webgpu-targets'));
  assert.ok(rows.every(row => !row.args.some(arg => ['--smoke', '--diagnostic', '--allow-busy'].includes(arg))));
});

test('serial queue preserves partial outputs and resumes without repeating accepted rows', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-test-'));
  try {
    const rows: QualificationRow[] = ['a', 'b'].map(id => ({
      id, args: [id], report: join(temp, `${id}.json`), kind: 'capture',
    }));
    const launched: string[] = [];
    let interrupt = true;
    const run = (pins = { revision: 'same' }) => runQualification(rows, temp, pins, Infinity, () => {}, async ([id]) => {
      launched.push(id);
      await writeFile(join(temp, `${id}.json`), '{}');
      return id === 'b' && interrupt ? 1 : 0;
    });
    await assert.rejects(run, /b stopped/);
    interrupt = false;
    await run();
    assert.deepEqual(launched, ['a', 'b', 'b']);
    await assert.rejects(() => run({ revision: 'changed' }), /inputs changed/);
    await writeFile(rows[0].report, '{"different":true}');
    await assert.rejects(run, /evidence changed/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
