import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { timingStats } from '../../bench/gi/furnished.ts';
import { blockOrder, completePairs, judgePair, nextBlock, summarize, type Launch, type Pair } from '../../bench/gi/pre-tracer.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const hash = { irradiance: 'a', visibility: 'b', offsets: 'c' };

function launch(arm: 'A' | 'B', first: number, warm: number, extra: Partial<Launch> = {}): Launch {
  return { arm, status: 0, wallMs: 100, cpuBusyMs: 100, foreignCores: 0.1, loadBefore: [1, 1, 1], stderr: '',
    sample: { firstHash: hash, finalHash: hash, first: { wallMs: first, threadCpuMs: first }, warmMedian: { wallMs: warm, threadCpuMs: warm }, processCpuMs: 90 },
    ...extra };
}

function pair(block: number, kind: 'AB' | 'AA', b: Launch, foreignCores = 0.1): Pair {
  const sequence = kind === 'AA' ? 'AA' : block % 2 ? 'AB' : 'BA';
  const a = launch('A', 30, 5);
  return judgePair({ block, kind, sequence, at: '', loadBefore: [1, 1, 1], wallMs: 200, foreignCores,
    launches: sequence === 'BA' ? [b, a] : [a, b] });
}

function blocks(count: number, firstB: number, warmB: number): Pair[] {
  return Array.from({ length: count }, (_, i) => [pair(i + 1, 'AB', launch('B', firstB, warmB)), pair(i + 1, 'AA', launch('A', 30.3, 5.02))]).flat();
}

test('the furnished room compares raw medians to the timing limits', () => {
  assert.equal(timingStats([248, 250.04, 260]).median, 250.04);
  assert.equal(timingStats([2100, 1999.96, 1880]).median, 1999.96);
  assert.equal(timingStats([260, 240]).median, 250);
});

test('the furnished room refuses to label the default workload as a custom one', () => {
  const result = spawnSync(process.execPath, [join(root, 'bench/gi/furnished.ts'), 'times', '--rays', '320', '--rounds', '0'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires 160 rays/);
});

test('blocks alternate AB, AA with AA, BA', () => {
  assert.deepEqual(blockOrder(1), [['AB', ['A', 'B']], ['AA', ['A', 'A']]]);
  assert.deepEqual(blockOrder(2), [['AA', ['A', 'A']], ['AB', ['B', 'A']]]);
});

test('a pair is B over A whichever arm ran first, and only equal results are equivalent', () => {
  const ab = pair(1, 'AB', launch('B', 31.5, 4.5));
  assert.equal(ab.equivalent, true);
  assert.ok(Math.abs(ab.ratios!.wallMs.first - 1.05) < 1e-12);
  assert.ok(Math.abs(ab.ratios!.wallMs.warm - 0.9) < 1e-12);
  const ba = pair(2, 'AB', launch('B', 31.5, 4.5));
  assert.ok(Math.abs(ba.ratios!.wallMs.first - 1.05) < 1e-12);
  const other = launch('B', 30, 5);
  other.sample!.firstHash = { ...hash, offsets: 'different' };
  assert.equal(pair(1, 'AB', other).equivalent, false);
  const drifted = launch('B', 30, 5);
  drifted.sample!.finalHash = { ...hash, irradiance: 'drift' };
  assert.equal(pair(1, 'AB', drifted).equivalent, false);
  assert.equal(pair(1, 'AB', launch('B', 30, 5, { status: 1 })).equivalent, false);
  assert.equal(pair(1, 'AB', launch('B', 30, 5), 1.5).quiet, false);
});

test('the verdict needs nine quiet pairs of each kind and both medians within their limits', () => {
  assert.equal(summarize(blocks(9, 31, 4.9)).verdict, 'pass');
  assert.equal(summarize(blocks(9, 31.6, 4.9)).verdict, 'fail');
  assert.equal(summarize(blocks(9, 30, 5.1)).verdict, 'fail');
  assert.match(summarize(blocks(8, 30, 4.9)).verdict, /^incomplete/);
  const noisy = blocks(9, 30, 4.9).map(p => (p.block === 3 ? { ...p, quiet: false } : p));
  const s = summarize(noisy);
  assert.match(s.verdict, /^incomplete: 8 quiet A\/B/);
  assert.equal(s.noisy, 2);
  const broken = blocks(9, 30, 4.9);
  broken[0] = { ...broken[0], equivalent: false, ratios: null };
  assert.equal(summarize(broken).verdict, 'failed: results differ');
  assert.ok(Math.abs(summarize(blocks(9, 30, 5)).quiet.aa.wallMs.first.noiseP90 - 0.01) < 1e-9);
});

test('a block cut short runs again whole and only its last pairs count', () => {
  const pairs = blocks(3, 30, 4.9);
  const cut = [...pairs, pair(4, 'AA', launch('A', 99, 99))];
  assert.equal(nextBlock(cut), 4);
  assert.equal(completePairs(cut).length, 6);
  const rerun = [...cut, pair(4, 'AA', launch('A', 30, 5)), pair(4, 'AB', launch('B', 30, 5))];
  assert.equal(nextBlock(rerun), 5);
  assert.equal(completePairs(rerun).filter(p => p.block === 4 && p.kind === 'AA')[0].launches[1].sample!.first.wallMs, 30);
});

test('the room checks and one timed block run against a checkout used as both producers', { timeout: 300_000 }, () => {
  const out = mkdtempSync(join(tmpdir(), 'gi-pre-tracer-'));
  try {
    const tool = join(root, 'bench/gi/pre-tracer.ts');
    const checked = spawnSync(process.execPath, [tool, 'check', '--tree', root, '--baseline', root, '--out', out], { encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr + checked.stdout);
    const correctness = JSON.parse(readFileSync(join(out, 'correctness.json'), 'utf8'));
    assert.equal(correctness.passed, true);
    assert.equal(correctness.results.length, 2);
    assert.equal(correctness.results[1].modes.length, 3);
    const timed = spawnSync(process.execPath, [tool, 'time', '--tree', root, '--baseline', root, '--out', out, '--blocks', '1'], { encoding: 'utf8' });
    assert.equal(timed.status, 0, timed.stderr + timed.stdout);
    const lines = readFileSync(join(out, 'timing.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Pair);
    assert.deepEqual(lines.map(p => p.sequence), ['AB', 'AA']);
    assert.ok(lines.every(p => p.equivalent));
    const again = spawnSync(process.execPath, [tool, 'time', '--tree', root, '--baseline', root, '--out', out, '--blocks', '1'], { encoding: 'utf8' });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(join(out, 'timing.jsonl'), 'utf8').trim().split('\n').length, 2, 'a finished run starts no block');
    const moved = spawnSync(process.execPath, [tool, 'time', '--tree', root, '--baseline', root, '--out', out, '--blocks', '1', '--rays', '128'], { encoding: 'utf8' });
    assert.notEqual(moved.status, 0);
    assert.match(moved.stderr, /other inputs/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
