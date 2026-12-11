import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkStockRevisions, compareStock, STOCK_BASELINE_REVISION, stockLaunchOrder, type StockLaunchEvidence, type StockSample } from '../../tools/bench/stock-2d.ts';
import { qualificationRows } from '../../tools/bench/release-070-plan.ts';
import { qualificationDisposition, runQualification } from '../../tools/qualify-070.ts';

const revision = 'a'.repeat(40);
const modes = ['canvas2d', 'zorza-a', 'zorza-b', 'zorza-c', 'zorza-d', 'tag', 'pixi'] as const;
const samples = (mean: number): StockSample[] => Array.from({ length: 9 }, () => ({
  cpu: { mean }, pixelHash: 'b'.repeat(64), updates: 48, drawCalls: 1, uploadBytes: 16, instanceBytes: 56, targetBytes: 0,
}));

test('tag and candidate launch exactly once per rotated group with both relative orders', () => {
  const orders = Array.from({ length: 9 }, (_, i) => stockLaunchOrder(modes, i));
  assert.deepEqual(orders[0], modes);
  assert.deepEqual(orders[1], [...modes].reverse());
  assert.deepEqual(orders[2], [...modes.slice(1), modes[0]]);
  assert.ok(orders.every(order => new Set(order).size === modes.length));
  for (const [left, right] of [['zorza-a', 'zorza-b'], ['zorza-c', 'zorza-d'], ['tag', 'zorza-a']] as const) {
    const leftFirst = orders.filter(order => order.indexOf(left) < order.indexOf(right)).length;
    assert.ok(leftFirst === 4 || leftFirst === 5);
  }
});

test('stock gate confirms a CPU regression only with exact matched work and independently validated timings', () => {
  const runs = new Map([
    ['zorza-a', samples(1.2)], ['zorza-b', samples(1.2)], ['zorza-c', samples(1.2)], ['zorza-d', samples(1.2)], ['tag', samples(1)],
  ] as const);
  assert.equal(compareStock(runs, 9, true).status, 'regression');
  assert.equal(compareStock(runs, 9, false).status, 'diagnostic');
  runs.set('tag', samples(1.2));
  assert.equal(compareStock(runs, 9, true).status, 'no-confirmed-regression');
  runs.set('zorza-c', samples(1).map(sample => ({ ...sample, uploadBytes: 32 })));
  assert.equal(compareStock(runs, 9, true).status, 'work-mismatch');
  runs.set('zorza-c', samples(1.2));
  runs.set('zorza-d', samples(1.5));
  assert.equal(compareStock(runs, 9, true).status, 'incomplete');
  runs.set('tag', runs.get('tag')!.slice(0, 8));
  assert.equal(compareStock(runs, 9, true).status, 'incomplete');
  runs.set('tag', samples(1).map(sample => ({ ...sample, uploadBytes: 32 })));
  assert.equal(compareStock(runs, 9, true).status, 'work-mismatch');
});

/** A complete paired surface448 report on WebGPU whose stock comparison found a regression. */
function pairedStock() {
  const row = qualificationRows('/candidate', 'test', '/baseline').find(r => r.id === 'stock-paired-webgpu-surface448')!;
  const hash = 'b'.repeat(64);
  const pins = { revision, baselineRevision: STOCK_BASELINE_REVISION, candidateSha256: hash, tagSha256: hash, harnessSha256: hash };
  const runs = (mode: string): StockLaunchEvidence[] => samples(mode === 'tag' ? 1 : 1.2).map(sample => ({
    ...sample, name: 'surface448', mode: mode === 'tag' || mode.startsWith('zorza-') ? 'zorza' : mode,
    width: 448, height: 252, uploadBytes: 448 * 252 * 4 * 48,
    observedBackend: mode === 'canvas2d' ? 'canvas2d' : 'webgpu', glRenderer: null,
    fallbackAdapter: false, lateCompiles: 0, gpuErrors: 0, frameMs: { p99: 16.8 }, firstFrameMs: 1.2,
    chrome: { version: 'Chrome/158.0.8127.36', flags: ['--headless=new'] },
    adapter: { vendor: 'apple', architecture: 'metal-3', description: '', fallback: false }, powerLimit: null,
    machine: { platform: 'darwin', foreignCpu: { cores: 0.1, top: [] }, idleGpuPercent: 3, limits: null }, dirtyReasons: [],
  }));
  const cell = { scene: 'surface448', backend: 'webgpu', cpuCalibration: { margin: 0.05 }, stockComparison: { status: 'regression' },
    launchGroups: Array.from({ length: 9 }, (_, i) => stockLaunchOrder(modes, i)), pixelHash: hash,
    rows: modes.map(mode => ({ mode, runs: runs(mode) })), gpu: [{ mode: 'zorza-a' }, { mode: 'tag' }],
    uploadProfile: [{ mode: 'canvas2d' }, { mode: 'zorza-a' }, { mode: 'tag' }, { mode: 'pixi' }] };
  const report = { strict: true, releaseMachine: true, aaProtocol: 'independent-cd', revision, reps: 9,
    platform: 'darwin', cpu: 'Apple M5', chrome: 'Chrome/158.0.8127.36', harnessRevision: revision,
    dirty: false, harnessDirty: false, pairedBuild: pins, scenes: [cell] };
  const queuePins = { revision, baselineRevision: STOCK_BASELINE_REVISION,
    chromeVersion: 'Google Chrome 158.0.8127.36', chromeHeadless: true, chromeFlags: [] };
  return { row, pins, cell, report, queuePins };
}

test('paired release rows reject wrong pins and preserve standalone stock report disposition', () => {
  assert.doesNotThrow(() => checkStockRevisions(revision, STOCK_BASELINE_REVISION));
  assert.throws(() => checkStockRevisions('not-a-commit', STOCK_BASELINE_REVISION), /pinned/);
  assert.throws(() => checkStockRevisions(revision, 'b'.repeat(40)), /pinned/);
  const { row, pins, cell, report, queuePins } = pairedStock();
  const accept = (data: unknown) => qualificationDisposition(row, 0, data, queuePins);
  assert.deepEqual(accept(report), { collection: 'complete', eligibility: 'eligible', verdict: 'hold' });
  assert.equal(accept({ ...report, pairedBuild: { ...pins, baselineRevision: revision } }), null);
  const foreign = 'c'.repeat(40);
  assert.equal(accept({ ...report, revision: foreign, harnessRevision: foreign, pairedBuild: { ...pins, revision: foreign } }), null);
  assert.equal(accept({ ...report, scenes: [] }), null);
  assert.equal(accept({ ...report, scenes: [{ ...cell, launchGroups: [] }] }), null);
  assert.equal(accept({ ...report, scenes: [{ ...cell, stockComparison: { status: 'no-confirmed-regression' } }] }), null);

  const changed = structuredClone(report);
  const [changedCell] = changed.scenes;
  changedCell.rows = changedCell.rows.filter(row => row.mode !== 'pixi');
  changedCell.launchGroups = Array.from({ length: 9 }, (_, i) => stockLaunchOrder(modes.filter(mode => mode !== 'pixi'), i));
  assert.equal(accept(changed), null);
  for (const discard of [
    (run: StockLaunchEvidence) => { delete run.machine; },
    (run: StockLaunchEvidence) => { run.observedBackend = 'webgl2'; },
    (run: StockLaunchEvidence) => { run.mode = 'region'; },
    (run: StockLaunchEvidence) => { run.width++; },
    (run: StockLaunchEvidence) => { run.updates--; },
    (run: StockLaunchEvidence) => { run.uploadBytes = 32 * 32 * 4 * 48; },
    (run: StockLaunchEvidence) => { run.chrome.version = 'Chrome/157.0.8127.36'; },
    (run: StockLaunchEvidence) => { run.adapter!.fallback = true; },
  ]) {
    const changed = structuredClone(report);
    discard(changed.scenes[0].rows[2].runs[4]);
    assert.equal(accept(changed), null);
  }
  assert.deepEqual(qualificationDisposition({ ...row, args: ['bench/render2d/run.ts'] }, 0, report),
    { collection: 'complete', eligibility: 'eligible', verdict: 'review' });
});

test('a queue pinned to measured trees accepts a paired stock report only from the HEAD its row ran at', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-stock-head-'));
  try {
    const { row: planned, report, queuePins } = pairedStock();
    const { revision: _head, ...pins } = queuePins;
    const row = { ...planned, report: join(temp, 'stock.json') };
    let head = 'c'.repeat(40);
    const run = () => runQualification([row], temp, { ...pins, inputs: { engine: 'e', harness: 'h' } }, Infinity, () => head, async () => {
      await writeFile(row.report, JSON.stringify(report));
      return 0;
    }, join(temp, 'lock'));
    // The report names HEAD a, but the row ran at c.
    await assert.rejects(run, /stopped before a complete result/);
    head = revision;
    await run();
    const progress = JSON.parse(await readFile(join(temp, 'progress.json'), 'utf8'));
    assert.deepEqual(progress.completed[row.id], { collection: 'complete', eligibility: 'eligible', verdict: 'hold',
      files: progress.completed[row.id].files, revision });
    assert.equal(progress.pins.revision, undefined);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('queue verifies stock checkout again after launching, before accepting evidence', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-stock-verify-'));
  try {
    const row = { ...qualificationRows('/candidate', 'test', '/baseline').find(r => r.kind === 'stock')!,
      report: join(temp, 'stock.json') };
    let launched = false;
    await assert.rejects(runQualification([row], temp, { revision }, 1, () => {
      if (launched) throw new Error('Checkout changed during qualification.');
    }, async () => { launched = true; return 0; }), /Checkout changed during qualification/);
    const progress = JSON.parse(await readFile(join(temp, 'progress.json'), 'utf8'));
    assert.deepEqual(progress.completed, {});
  } finally { await rm(temp, { recursive: true, force: true }); }
});
