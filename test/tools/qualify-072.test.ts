import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { planGpuPass } from '../../tools/gpu-pass-cases.ts';
import { findNonZero, gpuGroups, HeavyLock, pictureDigest, tapTotals } from '../../tools/qualify-072.ts';

test('the GPU groups select every manifest run once, WebGPU before WebGL 2, and keep pages and GI together', () => {
  const groups = gpuGroups();
  const keys = groups.flatMap(g => g.runs.map(r => `${r.id} ${r.backend} ${r.params}`));
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys.length, planGpuPass().length);
  // Each group's own selection, as gpu-pass makes it, is exactly its runs.
  for (const g of groups) assert.deepEqual(planGpuPass(g.ids).filter(r => r.backend === g.backend), g.runs, g.name);
  const firstGl = groups.findIndex(g => g.backend === 'webgl2');
  assert.ok(groups.slice(firstGl).every(g => g.backend === 'webgl2'));
  assert.deepEqual(groups.filter(g => g.runs.some(run => run.gi)).map(g => g.name), ['gi-webgpu', 'gi-webgl2']);
  const workerGroups = groups.filter(g => g.ids.includes('gi-worker-check'));
  assert.deepEqual(workerGroups.map(g => [g.name, g.runs.map(run => run.mode)]), [
    ['gi-worker-check-webgpu', ['origin']],
    ['gi-worker-check-webgl2', ['origin']],
  ]);
  const volume = groups.find(g => g.name === 'volume-check-webgpu')!;
  assert.ok(volume.ids.includes('volume-shadow') && volume.ids.includes('volume-check'));
});

test('the picture digest concatenates in code point order of the relative path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qualify-072-'));
  try {
    const files = new Map<string, string>();
    // Lower case sorts after upper case by code point, unlike a locale order.
    for (const [rel, body] of [['b/zorza.png', 'B'], ['Z/zorza.png', 'Z'], ['a/zorza.png', 'A']]) {
      const file = join(dir, rel.replace('/', '-'));
      writeFileSync(file, body);
      files.set(rel, file);
    }
    assert.equal(pictureDigest(files), createHash('sha256').update('ZAB').digest('hex'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TAP totals, failures and skips are read from the reporter output', () => {
  const tap = ['TAP version 13', '# Subtest: a', 'ok 1 - a', 'not ok 2 - b', '  ---', 'ok 3 - c # SKIP no vendor',
    '# tests 3', '# suites 0', '# pass 1', '# fail 1', '# cancelled 0', '# skipped 1', '# todo 0', '# duration_ms 12.5'].join('\n');
  const t = tapTotals(tap);
  assert.deepEqual([t.tests, t.pass, t.fail, t.skipped], [3, 1, 1, 1]);
  assert.deepEqual(t.failures, ['b']);
  assert.deepEqual(t.skips, ['c: no vendor']);
});

test('late compiles and pending checks are found anywhere in a page report', () => {
  const stats = { lateCompiles: 0, cases: [{ stats: { lateCompiles: 2 } }], pending: ['view'], skipped: [] };
  assert.deepEqual(findNonZero(stats, 'lateCompiles'), [{ path: 'cases.0.stats.lateCompiles', value: 2 }]);
  assert.deepEqual(findNonZero(stats, 'pending'), [{ path: 'pending', value: ['view'] }]);
  assert.deepEqual(findNonZero(stats, 'skipped'), []);
});

test('the heavy lock is removed only while it still names its holder', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'qualify-072-lock-')), 'lock.d');
  try {
    const lock = new HeavyLock(dir, 'test', 5);
    await lock.acquire('one');
    assert.ok(existsSync(dir));
    assert.equal(lock.release(), true);
    assert.ok(!existsSync(dir));
    await lock.acquire('two');
    writeFileSync(join(dir, 'who'), 'someone else\n');
    assert.equal(lock.release(), false);
    assert.ok(existsSync(dir));
    assert.equal(lock.holds, 2);
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

function dirname(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}
