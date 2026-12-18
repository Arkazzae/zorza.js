import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pixiQuery, pageDigest, checkResume, backendOrder, CASES, judge, summarizeShot, type LaunchResult } from '../../tools/bench/pixi-pairs.ts';

function report(zorza: number, pixi: number, extra: Record<string, unknown> = {}) {
  const row = { changed: 900, timing: { paintsPerSample: 8, median: { zorza, pixi }, samples: [] }, picking: { medianMicroseconds: { zorza: 3, pixi: 9 } },
    api: { zorza: { update: { draws: 1 } }, pixi: { update: { draws: 2 } } } };
  return { ok: true, error: null, gpuErrors: { count: 0 }, exceptions: [], chrome: { version: 'Chrome/158' },
    stats: { passed: 10, failed: 0, cases: Object.fromEntries(CASES.map(c => [c, row])) }, ...extra };
}

const loads = { before: [1, 1, 1], after: [1, 1, 1] };
const launches = (n: number, ratio: (i: number) => number): LaunchResult[] =>
  Array.from({ length: n }, (_, i) => summarizeShot(report(1, ratio(i)), i + 1, 'webgpu', loads));

test('the page hash covers split modules and ignores the staging path', () => {
  const dirs = [mkdtempSync(join(tmpdir(), 'pixi-a-')), mkdtempSync(join(tmpdir(), 'pixi-b-'))];
  try {
    for (const dir of dirs) {
      writeFileSync(join(dir, 'index.html'), 'test');
      writeFileSync(join(dir, 'part.js'), 'one');
    }
    assert.equal(pageDigest(dirs[0]), pageDigest(dirs[1]));
    writeFileSync(join(dirs[1], 'part.js'), 'two');
    assert.notEqual(pageDigest(dirs[0]), pageDigest(dirs[1]));
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('launches alternate which backend runs first', () => {
  assert.deepEqual(backendOrder(1, ['webgpu', 'webgl2']), ['webgpu', 'webgl2']);
  assert.deepEqual(backendOrder(2, ['webgpu', 'webgl2']), ['webgl2', 'webgpu']);
});

test('a launch keeps medians and counters, and fails without timings or with errors', () => {
  const kept = summarizeShot(report(0.2, 0.5), 1, 'webgl2', loads);
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.cases.labels, { zorza: 0.2, pixi: 0.5, api: { zorza: { update: { draws: 1 } }, pixi: { update: { draws: 2 } } },
    changed: 900, picking: { zorza: 3, pixi: 9 } });
  const untimed = report(0.2, 0.5);
  (untimed.stats.cases as Record<string, any>).labels = { changed: 0, timing: null };
  assert.equal(summarizeShot(untimed, 1, 'webgl2', loads).ok, false);
  assert.equal(summarizeShot(report(0.2, 0.5, { gpuErrors: { count: 1 } }), 1, 'webgl2', loads).ok, false);
  assert.equal(summarizeShot(report(0.2, 0.5, { ok: false, error: 'check failed: sprites16 matches every pixel' }), 1, 'webgl2', loads).ok, false);
});

test('a longer sample requires the requested number of paints in every case', () => {
  const shot = report(0.2, 0.5);
  for (const name of CASES) shot.stats.cases[name].timing.paintsPerSample = 32;
  assert.equal(summarizeShot(shot, 1, 'webgpu', loads, 32).ok, true);
  shot.stats.cases.labels = { ...shot.stats.cases.labels, timing: { ...shot.stats.cases.labels.timing, paintsPerSample: 8 } };
  const mixed = summarizeShot(shot, 1, 'webgpu', loads, 32);
  assert.equal(mixed.ok, false);
  assert.match(mixed.error!, /32 paints/);
});

test('nine launches decide by the sign count beyond the spread between launches, fewer stay undecided', () => {
  const ahead = judge(launches(9, i => 2 + (i % 3) * 0.02)).find(v => v.case === 'sprites16')!;
  assert.equal(ahead.verdict, 'ahead');
  assert.equal(ahead.favourZorza, 9);
  const behind = judge(launches(9, i => 0.5 + (i % 3) * 0.01))[0];
  assert.equal(behind.verdict, 'behind');
  // Ratios that swing from 0.8 to 1.6 between launches make a margin as wide as their median's lead.
  const noisy = judge(launches(9, i => [1.1, 0.8, 1.6, 1.2, 1.05, 1.3, 0.9, 1.15, 1.4][i]))[0];
  assert.equal(noisy.verdict, 'tie within the spread');
  assert.equal(judge(launches(8, () => 2))[0].verdict, 'undecided');
});

test('only an explicit alternate version can change the PixiJS page identity', () => {
  const pin = '8.22.0', base = { name: 'pixi.js', version: pin }, next = { ...base, version: '8.23.0' };
  assert.equal(pixiQuery(pin, base), '');
  assert.equal(pixiQuery(pin, next, next.version), '&pixi-version=8.23.0');
  assert.throws(() => pixiQuery(pin, next), /pixi.js@8.22.0/);
  assert.throws(() => pixiQuery(pin, base, next.version), /pixi.js@8.23.0/);
  assert.throws(() => pixiQuery(pin, { ...next, name: 'other' }, next.version), /pixi.js@8.23.0/);
  assert.throws(() => pixiQuery(pin, { ...base, version: '8.24.0' }, '8.24.0'), /--pixi-version/);
  assert.throws(() => pixiQuery(next.version, next, next.version), /fixture/);
  assert.throws(() => pixiQuery(undefined, next, next.version), /fixture/);
});

test('successful PixiJS launches cannot be relabelled with another revision', () => {
  const out = mkdtempSync(join(tmpdir(), 'pixi-resume-'));
  try {
    const machine = { revision: 'A', pixi: '8.22.0' };
    writeFileSync(join(out, 'machine.json'), JSON.stringify(machine));
    writeFileSync(join(out, 'launch-1-webgpu.json'), JSON.stringify(launches(1, () => 1)[0]));
    checkResume(out, machine);
    assert.throws(() => checkResume(out, { ...machine, pixi: '8.23.0' }), /other inputs/);
    assert.throws(() => checkResume(out, { ...machine, revision: 'B' }), /other inputs/);
    assert.throws(() => checkResume(out, { ...machine, production: true }), /other inputs/);
    assert.throws(() => checkResume(out, { ...machine, paints: 32 }), /other inputs/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
