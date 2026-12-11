import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseQuietWait } from '../../tools/bench/browser-gate-health.ts';
import { qualificationLaunchArgs, qualificationRows, type QualificationRow } from '../../tools/bench/release-070-plan.ts';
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

test('quiet wait is validated and forwarded to each timed row in the published plan', () => {
  assert.equal(parseQuietWait(), 300);
  assert.equal(parseQuietWait('0'), 0);
  assert.equal(parseQuietWait('1500.5'), 1500.5);
  for (const invalid of ['', ' ', '-1', 'Infinity', 'NaN', '1e308', 'five']) {
    assert.throws(() => parseQuietWait(invalid), /quiet-wait/);
  }
  const plan = spawnSync(process.execPath, ['tools/qualify-070.ts', '--plan', '--quiet-wait', '1500.5'], { encoding: 'utf8' });
  assert.equal(plan.status, 0, plan.stderr);
  const rows = JSON.parse(plan.stdout) as QualificationRow[];
  assert.equal(rows.length, 135);
  assert.deepEqual(rows.filter(row => !row.args.includes('--quiet-wait')).map(row => row.id),
    ['r1-bundle', 'r1', 'r2-bundle', 'r2', 'f2-bundle', 'f2']);
  for (const row of rows.filter(row => row.args.includes('--quiet-wait'))) assert.deepEqual(row.args.slice(-2), ['--quiet-wait', '1500.5']);
  assert.deepEqual(qualificationLaunchArgs(qualificationRows('/source', 'test', '/baseline')[0]).slice(-2), ['--quiet-wait', '300']);
  const invalid = spawnSync(process.execPath, ['tools/qualify-070.ts', '--plan', '--quiet-wait=-1'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /quiet-wait/);
  for (const script of ['bench/volume/run.ts', 'test/tools/gate-safe-area.ts', 'test/tools/gate-stepper.ts']) {
    const child = spawnSync(process.execPath, [script, '--quiet-wait=-1'], { encoding: 'utf8' });
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /--quiet-wait expects a nonnegative finite number of seconds/);
  }
});

test('serial queue preserves partial outputs and resumes without repeating accepted rows', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-qualify-test-'));
  try {
    const rows: QualificationRow[] = ['a', 'b'].map(id => ({
      id, args: ['bench/render2d/run.ts', id], report: join(temp, `${id}.json`), kind: 'capture',
    }));
    const launched: string[][] = [];
    let interrupt = true;
    const run = (pins = { revision: 'same' }, wait = 300) => runQualification(rows, temp, pins, Infinity, () => {}, async args => {
      const [, id] = args;
      launched.push(args.slice(1));
      await writeFile(join(temp, `${id}.json`), '{}');
      return id === 'b' && interrupt ? 1 : 0;
    }, join(temp, 'lock'), wait);
    await assert.rejects(run, /b stopped/);
    interrupt = false;
    await run(undefined, 1800);
    assert.deepEqual(launched, [['a', '--quiet-wait', '300'], ['b', '--quiet-wait', '300'], ['b', '--quiet-wait', '1800']]);
    await assert.rejects(() => run({ revision: 'changed' }), /inputs changed/);
    await writeFile(rows[0].report, '{"different":true}');
    await assert.rejects(run, /evidence changed/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
