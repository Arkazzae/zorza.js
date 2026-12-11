import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkStockRevisions, compareStock, STOCK_BASELINE_REVISION, stockLaunchOrder, type StockSample } from '../../bench/render2d/stock-comparison.ts';
import { qualificationRows } from '../../tools/bench/release-070-plan.ts';
import { qualificationDisposition } from '../../tools/qualify-070.ts';

const revision = 'a'.repeat(40);
const modes = ['canvas2d', 'zorza-a', 'zorza-b', 'zorza-c', 'zorza-d', 'tag', 'pixi'] as const;
const samples = (mean: number): StockSample[] => Array.from({ length: 9 }, () => ({
  cpu: { mean }, pixelHash: 'b'.repeat(64), updates: 48, drawCalls: 1, uploadBytes: 16, instanceBytes: 56, targetBytes: 0,
}));

test('tag and candidate launch exactly once per rotated group with both relative orders', () => {
  const orders = Array.from({ length: 9 }, (_, i) => stockLaunchOrder(modes, i));
  assert.deepEqual(orders[0], modes);
  assert.deepEqual(orders[1], [...modes.slice(1), modes[0]]);
  assert.ok(orders.every(order => new Set(order).size === modes.length));
  const tagFirst = orders.filter(order => order.indexOf('tag') < order.indexOf('zorza-a')).length;
  assert.ok(tagFirst === 4 || tagFirst === 5);
});

test('stock gate confirms a CPU regression only with exact matched work and independently validated timings', () => {
  const runs = new Map([
    ['zorza-a', samples(1.2)], ['zorza-b', samples(1.2)], ['zorza-c', samples(1.2)], ['zorza-d', samples(1.2)], ['tag', samples(1)],
  ] as const);
  assert.equal(compareStock(runs, 9, true).status, 'regression');
  assert.equal(compareStock(runs, 9, false).status, 'diagnostic');
  runs.set('tag', samples(1.2));
  assert.equal(compareStock(runs, 9, true).status, 'no-confirmed-regression');
  runs.set('zorza-d', samples(1.5));
  assert.equal(compareStock(runs, 9, true).status, 'incomplete');
  runs.set('tag', runs.get('tag')!.slice(0, 8));
  assert.equal(compareStock(runs, 9, true).status, 'incomplete');
  runs.set('tag', samples(1).map(sample => ({ ...sample, uploadBytes: 32 })));
  assert.equal(compareStock(runs, 9, true).status, 'work-mismatch');
});

test('paired release rows reject wrong pins and preserve standalone stock report disposition', () => {
  assert.doesNotThrow(() => checkStockRevisions(revision, STOCK_BASELINE_REVISION));
  assert.throws(() => checkStockRevisions('not-a-commit', STOCK_BASELINE_REVISION), /pinned/);
  assert.throws(() => checkStockRevisions(revision, 'b'.repeat(40)), /pinned/);
  const row = qualificationRows('/candidate', 'test', '/baseline').find(r => r.id === 'stock-paired-webgpu-surface448')!;
  const hash = 'b'.repeat(64);
  const pins = { revision, baselineRevision: STOCK_BASELINE_REVISION, candidateSha256: hash, tagSha256: hash, harnessSha256: hash };
  const cell = { scene: 'surface448', backend: 'webgpu', cpuCalibration: { margin: 0.05 }, stockComparison: { status: 'regression' },
    launchGroups: Array.from({ length: 9 }, (_, i) => stockLaunchOrder(modes, i)),
    rows: modes.map(mode => ({ mode, runs: samples(mode === 'tag' ? 1 : 1.2) })) };
  const report = { strict: true, releaseMachine: true, aaProtocol: 'independent-cd', revision, reps: 9,
    dirty: false, harnessDirty: false, pairedBuild: pins, scenes: [cell] };
  assert.deepEqual(qualificationDisposition(row, 0, report), { collection: 'complete', eligibility: 'eligible', verdict: 'hold' });
  assert.equal(qualificationDisposition(row, 0, { ...report, pairedBuild: { ...pins, baselineRevision: revision } }), null);
  assert.equal(qualificationDisposition(row, 0, { ...report, scenes: [] }), null);
  assert.equal(qualificationDisposition(row, 0, { ...report, scenes: [{ ...cell, launchGroups: [] }] }), null);
  assert.equal(qualificationDisposition(row, 0, { ...report, scenes: [{ ...cell, stockComparison: { status: 'no-confirmed-regression' } }] }), null);
  assert.deepEqual(qualificationDisposition({ ...row, args: ['bench/render2d/run.ts'] }, 0, { ...report, pairedBuild: undefined }),
    { collection: 'complete', eligibility: 'eligible', verdict: 'review' });
});
