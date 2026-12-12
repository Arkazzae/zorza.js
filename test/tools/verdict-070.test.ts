import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evidenceMatches, readAllocationEvidence } from '../../tools/bench/allocation-evidence-070.ts';
import { MEASURED_TREES } from '../../tools/bench/measured-inputs.ts';
import { h3BrowserConfigured, isH3ReleaseHost, type H3ReleaseHost } from '../../tools/bench/release-070-host.ts';
import type { TimingHealth } from '../../tools/bench/browser-gate-health.ts';
import { qualificationRows, SHIP_SET } from '../../tools/bench/release-070-plan.ts';
import { qualificationDisposition } from '../../tools/qualify-070.ts';
import { STOCK_BASELINE_REVISION, stockLaunchOrder, stockModes, type StockLaunchEvidence } from '../../tools/bench/stock-2d.ts';
import {
  judgeComparator, judgeFeatureReport, judgeGateReport, judgeQueue, judgeStockReport, judgeVolumeReport, MATERIAL_FRACTION, MATERIAL_MS, MAX_CONTROL_NOISE,
  reportRowIds, SOURCES,
} from '../../tools/bench/verdict-070.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tool = fileURLToPath(new URL('./verdict-070.ts', import.meta.url));
const revision = 'a'.repeat(40);
const nine = (value: number): number[] => Array<number>(9).fill(value);
const outcomes = (row: { comparators: { reference: string; metric: string; outcome: string }[] }) =>
  Object.fromEntries(row.comparators.map(item => [`${item.reference} ${item.metric}`, item.outcome]));

/**
 * A strict release-M5 feature report. Controls a–d take `base` ms in every metric, so each validated margin is the 5%
 * minimum. `references` sets the comparator lanes; `sample` overrides fields of single launches.
 */
function featureReport(name: string, references: Record<string, number | number[]>, options: {
  base?: number; backend?: string; sample?: (lane: string, i: number) => Record<string, unknown>; report?: Record<string, unknown>;
} = {}) {
  const base = options.base ?? 1;
  const lanes: Record<string, number[]> = { a: nine(base), b: nine(base), c: nine(base), d: nine(base) };
  for (const [lane, value] of Object.entries(references)) lanes[lane] = Array.isArray(value) ? value : nine(value);
  const samples = Object.fromEntries(Object.entries(lanes).map(([lane, values]) => [lane, values.map((value, i) => ({
    cpuMeanMs: value, cpuP99Ms: 2 * value, gpuMs: value, gpuSamples: 24, captureMs: value, frameP99Ms: 16.8, firstDrawMs: value,
    drawCalls: 1, targetBytes: 1000, lateCompiles: 0, ...options.sample?.(lane, i),
  }))]));
  return {
    case: name, backend: options.backend ?? 'webgpu', strict: true, stopped: null, aaProtocol: 'independent-cd', releaseMachine: true,
    platform: 'darwin', cpu: 'Apple M5', reps: 9, harnessDirty: false, powerLimit: null, revision, harnessRevision: revision, samples,
    comparison: ['cpuMeanMs', 'cpuP99Ms', 'gpuMs', 'captureMs', 'frameP99Ms'].map(metric => ({ metric, margin: 0.05 })), ...options.report,
  };
}
const featureRow = (backend: string, name: string, report: ReturnType<typeof featureReport>) => judgeFeatureReport(`2d-${backend}-${name}`, report);

test('a comparator wins, ties or holds, and only a material confirmed loss holds', () => {
  assert.equal(MATERIAL_FRACTION, 0.05);
  assert.equal(MATERIAL_MS, 0.05);
  const win = judgeComparator(nine(1), nine(1.5), 0.05);
  assert.equal(win.outcome, 'win');
  assert.deepEqual([win.won, win.lost, win.medianRatio, win.candidateMs, win.referenceMs, win.medianDeltaMs], [9, 0, 1.5, 1, 1.5, -0.5]);
  assert.equal(judgeComparator(nine(1), nine(1.02), 0.05).outcome, 'tie');
  // Pairs that disagree in sign tie even with a median far outside the margin.
  assert.equal(judgeComparator(nine(1), [2, 2, 2, 2, 2, 0.5, 0.5, 0.5, 0.5], 0.05).outcome, 'tie');
  const loss = judgeComparator(nine(1), nine(0.5), 0.05);
  assert.equal(loss.outcome, 'hold');
  assert.deepEqual([loss.lost, loss.relativeLoss, loss.medianDeltaMs], [9, 1, 0.5]);
  // Twice as slow, but 0.03 ms a frame: immaterial, so a tie that passes.
  const small = judgeComparator(nine(0.06), nine(0.03), 0.05);
  assert.equal(small.outcome, 'tie');
  assert.match(small.reason!, /at most 0\.05 ms a frame/);
  // The floor is stated per frame. A capture or load time that loses only by milliseconds is left to the owner.
  assert.equal(judgeComparator(nine(0.06), nine(0.03), 0.05, { perFrame: false }).outcome, 'undecided');
  assert.equal(judgeComparator(nine(1), nine(0.5), 0.05, { perFrame: false }).outcome, 'hold');
  // A reference that measured 0 ms: the share is unbounded and the milliseconds decide.
  const fromZero = judgeComparator(nine(0.1), nine(0), 0.05);
  assert.deepEqual([fromZero.outcome, fromZero.medianRatio, fromZero.relativeLoss], ['hold', 0, null]);
  assert.match(fromZero.reason!, /an unbounded share and 0\.100 ms slower/);
  assert.equal(judgeComparator(nine(0.03), nine(0), 0.05).outcome, 'tie');
  // A fixture frame of 2048 steps: a per-frame loss beyond the floor is undecided unless one step loses more than it.
  assert.equal(judgeComparator(nine(1.5), nine(1), 0.05, { stepsPerFrame: 2048 }).outcome, 'undecided');
  assert.equal(judgeComparator(nine(200), nine(1), 0.05, { stepsPerFrame: 2048 }).outcome, 'hold');
  assert.equal(judgeComparator(nine(0.1), nine(0.06), 0.05, { stepsPerFrame: 2048 }).outcome, 'tie');
  assert.match(judgeComparator(nine(1.5), nine(1), 0.05, { stepsPerFrame: Infinity }).reason!, /an unrecorded number of steps/);
  const unvalidated = judgeComparator(nine(1), nine(1.5), null);
  assert.equal(unvalidated.outcome, 'undecided');
  assert.match(unvalidated.reason!, /no validated A\/A margin/);
  assert.equal(unvalidated.medianRatio, 1.5, 'the numbers are still reported');
  assert.match(judgeComparator(nine(1).slice(1), nine(1.5).slice(1), 0.05).reason!, /needs 9 valid pairs, has 8/);
  assert.equal(judgeComparator([...nine(1).slice(1), NaN], nine(1.5), 0.05).outcome, 'undecided');
});

test('control noise above the release ceiling leaves even a strong win undecided', () => {
  assert.equal(judgeComparator(nine(1), nine(2), 0.10).outcome, 'win');
  assert.match(judgeComparator(nine(1), nine(2), 0.44).reason!, /44\.0% exceeds the 10\.0% ceiling/);
  assert.equal(judgeComparator(nine(1), nine(1.05), 0.05).outcome, 'tie', 'the margin boundary is inside the band');
  const references = { canvas2d: 2, pixi: 2, rgba060: 2 };
  for (const lane of ['b', 'd']) {
    const report = featureReport('data448', { ...references, [lane]: [1, 1, 1, 1, 1, 1, 1, 1, 1.11] });
    const row = featureRow('webgpu', 'data448', report);
    assert.equal(row.verdict, 'undecided');
    assert.ok(row.comparators.every(item => /11\.0% exceeds the 10\.0% ceiling/.test(item.reason!)));
  }
});

test('a "win over each" row passes on wins and ties, says which, and holds on a material loss', () => {
  const mixed = featureRow('webgpu', 'data448', featureReport('data448', { canvas2d: 1.5, pixi: 1.02, rgba060: 1.5 }));
  assert.equal(mixed.verdict, 'pass');
  assert.deepEqual(outcomes(mixed), { 'canvas2d cpuMeanMs': 'win', 'pixi cpuMeanMs': 'tie', 'rgba060 cpuMeanMs': 'win' });
  assert.ok(mixed.comparators.every(item => item.margin === 0.05 && item.pairs === 9));

  const lost = featureRow('webgpu', 'data448', featureReport('data448', { canvas2d: 1.5, pixi: 1.5, rgba060: 0.5 }));
  assert.equal(lost.verdict, 'hold');
  assert.match(lost.reasons.join('\n'), /rgba060 cpuMeanMs: material loss: 100\.0% and 0\.500 ms slower/);

  const immaterial = featureRow('webgl2', 'chunks', featureReport('chunks', { full: 0.03, canvas2d: 0.5 }, { base: 0.06, backend: 'webgl2' }));
  assert.equal(immaterial.verdict, 'pass');
  assert.deepEqual(outcomes(immaterial), { 'full cpuMeanMs': 'tie', 'canvas2d cpuMeanMs': 'win' });
});

test('qualification uses amended decisions for a completed feature report', () => {
  const row = qualificationRows('/', 'test', '/baseline').find(item => item.id === '2d-webgpu-data448')!;
  const references = { canvas2d: 1.5, pixi: 1.02, rgba060: 1.5 };
  const report = featureReport('data448', references, {
    report: { comparison: [{ metric: 'cpuMeanMs', margin: 0.05, variants: [{ variant: 'pixi', verdict: 'tie', nonRegression: false }] }] },
  });
  assert.deepEqual(qualificationDisposition(row, 0, report),
    { collection: 'complete', eligibility: 'eligible', verdict: 'pass' });
  assert.deepEqual(qualificationDisposition(row, 0, featureReport('data448', { ...references, rgba060: 0.5 })),
    { collection: 'complete', eligibility: 'eligible', verdict: 'hold' });
  assert.deepEqual(qualificationDisposition(row, 0, featureReport('data448', { ...references, d: 1.5 })),
    { collection: 'complete', eligibility: 'not-validated', verdict: 'undecided' });
});

test('a missing margin, a non-strict report and a missing comparator leave a row undecided, never passing', () => {
  const recordedNull = featureReport('data448', { canvas2d: 1.5, pixi: 1.5, rgba060: 1.5 }, {
    report: { comparison: [{ metric: 'cpuMeanMs', margin: null }] },
  });
  const withheld = featureRow('webgpu', 'data448', recordedNull);
  assert.equal(withheld.verdict, 'undecided');
  assert.ok(withheld.comparators.every(item => item.outcome === 'undecided' && /no validated A\/A margin/.test(item.reason!)));

  // C and D disagree beyond the A/B noise, so no margin validates even though the runner recorded none to compare.
  const noisy = featureRow('webgpu', 'data448', featureReport('data448', { c: 1, d: 1.5, canvas2d: 1.5, pixi: 1.5, rgba060: 1.5 }, { report: { comparison: [] } }));
  assert.equal(noisy.verdict, 'undecided');
  assert.ok(noisy.comparators.every(item => item.margin === null));

  for (const report of [{ strict: false }, { releaseMachine: false }, { aaProtocol: 'cd' }, { harnessDirty: true }, { powerLimit: 'low power' },
    { stopped: 'quiet wait' }, { reps: 3 }]) {
    const row = featureRow('webgpu', 'data448', featureReport('data448', { canvas2d: 1.5, pixi: 1.5, rgba060: 1.5 }, { report }));
    assert.equal(row.verdict, 'undecided', JSON.stringify(report));
    assert.equal(row.features['data-textures']!.verdict, 'undecided');
  }
  const nonStrict = featureRow('webgpu', 'data448', featureReport('data448', { canvas2d: 1.5, pixi: 1.5, rgba060: 1.5 }, { report: { strict: false } }));
  assert.deepEqual(nonStrict.reasons, ['not a strict report']);
  assert.ok(nonStrict.comparators.every(item => item.outcome === 'win'), 'the readings stay visible');

  const report = featureReport('hooks', { pixi: 1.5, canvas2d: 1.5 });
  delete (report.samples as Record<string, unknown>).pixi;
  const missing = featureRow('webgpu', 'hooks', report);
  assert.equal(missing.verdict, 'undecided');
  assert.equal(missing.comparators.find(item => item.reference === 'pixi')!.reason, 'no pixi lane in the report');
});

test('extra constraints hold a row that wins, and a blend p99 loss under a passing mean is left undecided', () => {
  const bloom = (bytes: number) => featureRow('webgpu', 'bloom448', featureReport('bloom448', { pixi: 1.5 },
    { sample: (lane) => ({ targetBytes: lane === 'a' ? bytes : 1000 }) }));
  assert.equal(bloom(1000).verdict, 'pass');
  assert.equal(bloom(1001).verdict, 'hold');
  assert.match(bloom(1001).reasons[0], /added target bytes no higher than PixiJS/);

  const alpha = (draws: number) => featureRow('webgpu', 'blend-alpha1000', featureReport('blend-alpha1000', { alpha060: 1 },
    { sample: (lane, i) => ({ drawCalls: lane === 'a' && i === 4 ? draws : 1 }) }));
  assert.equal(alpha(1).verdict, 'pass');
  assert.deepEqual(outcomes(alpha(1)), { 'alpha060 cpuMeanMs': 'tie', 'alpha060 cpuP99Ms': 'tie' });
  assert.equal(alpha(2).verdict, 'hold');

  const p99 = featureRow('webgpu', 'blend-mixed1000', featureReport('blend-mixed1000', { alphalayers: 1 },
    { sample: lane => (lane === 'alphalayers' ? { cpuP99Ms: 0.5 } : {}) }));
  assert.equal(p99.verdict, 'undecided');
  assert.match(p99.reasons[0], /alphalayers cpuP99Ms holds while CPU mean passes/);

  const hooks = (sample: (lane: string, i: number) => Record<string, unknown>) =>
    featureRow('webgpu', 'hooks', featureReport('hooks', { pixi: 1.5, canvas2d: 1.5 }, { sample }));
  assert.equal(hooks(() => ({})).verdict, 'pass');
  assert.equal(hooks((lane, i) => (lane === 'a' && i === 0 ? { firstDrawMs: 2.5 } : {})).verdict, 'hold');
  assert.equal(hooks((lane, i) => (lane === 'a' && i === 0 ? { lateCompiles: 1 } : {})).verdict, 'hold');

  // Old reports measured the whole run and cannot qualify the surrounding-frame guard.
  const targets = featureRow('webgpu', 'targets', featureReport('targets', { pixi: 1.5, canvas2d: 1.5 }));
  assert.equal(targets.features['render-targets']!.verdict, 'pass');
  assert.equal(targets.features.capture!.verdict, 'undecided');
  assert.match(targets.features.capture!.reasons[0], /windows around each capture/);

  const withWindows = (candidate: number) => featureRow('webgpu', 'targets', featureReport('targets', { pixi: 1.5, canvas2d: 1.5 }, {
    sample: lane => ({ captureFrameIntervals: Array.from({ length: 4 }, () =>
      Array<number>(3).fill(lane === 'pixi' || lane === 'canvas2d' ? 16.8 : candidate)) }),
  }));
  assert.equal(withWindows(16.8).features.capture!.verdict, 'pass');
  assert.equal(withWindows(25).features.capture!.verdict, 'hold');
  assert.match(withWindows(25).features.capture!.reasons[0], /captureSurroundingP99Ms: material loss/);

  // A short run cannot judge the counts yet, and says so with the values it has.
  const short = featureReport('bloom448', { pixi: 1.5 }, { sample: lane => ({ targetBytes: lane === 'a' ? 1202656 : 1806336 }), report: { reps: 3 } });
  for (const lane of Object.keys(short.samples)) short.samples[lane] = short.samples[lane].slice(0, 3);
  const condition = featureRow('webgpu', 'bloom448', short).conditions[0];
  assert.deepEqual([condition.status, condition.reason], ['unknown', '3 candidate and 3 PixiJS launches of 9; so far 1202656 against 1806336']);
});

test('a row whose timing passes waits for the zero-allocation evidence no queue report carries', () => {
  const cameras = featureRow('webgpu', 'cameras', featureReport('cameras', { canvas2d: 1.5 }));
  assert.deepEqual([cameras.timing, cameras.verdict], ['pass', 'undecided']);
  assert.match(cameras.reasons[0], /^timing passes; awaits zero allocations/);
  assert.equal(cameras.features.cameras!.verdict, 'pass', 'the feature part keeps the timing evidence');
  const held = featureRow('webgpu', 'shapes-flow', featureReport('shapes-flow', { canvas2d: 1.5, pixi: 1.5, retained060: 0.5 }));
  assert.deepEqual([held.timing, held.verdict], ['hold', 'hold']);
});

/** A complete paired stock report, as bench/render2d/run.ts writes it, with the candidate lanes at `candidate` ms. */
function stockReport(candidate: number, tag: number, options: { report?: Record<string, unknown>; modes?: string[] } = {}) {
  const hash = 'b'.repeat(64);
  const modes = options.modes ?? stockModes('surface448', true, true);
  const runs = (mode: string): StockLaunchEvidence[] => Array.from({ length: 9 }, () => ({
    cpu: { mean: mode === 'tag' ? tag : mode.startsWith('zorza-') ? candidate : 2 }, pixelHash: hash, updates: 48, drawCalls: 1,
    uploadBytes: 448 * 252 * 4 * 48, instanceBytes: 56, targetBytes: 0, name: 'surface448',
    mode: mode === 'tag' || mode.startsWith('zorza-') ? 'zorza' : mode, width: 448, height: 252,
    observedBackend: mode === 'canvas2d' ? 'canvas2d' : 'webgpu', glRenderer: null, fallbackAdapter: false, lateCompiles: 0, gpuErrors: 0,
    frameMs: { p99: 16.8 }, firstFrameMs: 1.2, chrome: { version: 'Chrome/158.0.8127.36', flags: ['--headless=new'] },
    adapter: { vendor: 'apple', architecture: 'metal-3', description: '', fallback: false }, powerLimit: null,
    machine: { platform: 'darwin', foreignCpu: { cores: 0.1, top: [] }, idleGpuPercent: 3, limits: null }, dirtyReasons: [],
  }));
  const scene = { scene: 'surface448', backend: 'webgpu', pixelHash: hash, stockComparison: { status: 'regression' },
    launchGroups: Array.from({ length: 9 }, (_, i) => stockLaunchOrder(modes, i)), rows: modes.map(mode => ({ mode, runs: runs(mode) })) };
  return { strict: true, releaseMachine: true, aaProtocol: 'independent-cd', revision, harnessRevision: revision, reps: 9, platform: 'darwin',
    cpu: 'Apple M5', chrome: 'Chrome/158.0.8127.36', pixi: '8.6.6', dirty: false, harnessDirty: false,
    pairedBuild: { revision, baselineRevision: STOCK_BASELINE_REVISION }, scenes: [scene], ...options.report };
}

test('stock rows hold a material regression against 0.6.0 and pass a tie, with PixiJS and Canvas2D as readings', () => {
  const id = 'stock-paired-webgpu-surface448';
  const regression = judgeStockReport(id, stockReport(1.2, 1));
  assert.equal(regression.verdict, 'hold');
  assert.equal(regression.comparators[0].reference, 'tag');
  assert.equal(regression.comparators[0].outcome, 'hold');
  assert.deepEqual(regression.comparators.slice(1).map(item => [item.reference, item.role, item.outcome]),
    [['canvas2d', 'reading', 'win'], ['pixi', 'reading', 'win']]);
  assert.equal(judgeStockReport(id, stockReport(1.2, 1.2)).verdict, 'pass');
  // A confirmed regression of 0.01 ms a frame is immaterial.
  const small = judgeStockReport(id, stockReport(0.03, 0.02));
  assert.deepEqual([small.verdict, small.comparators[0].outcome], ['pass', 'tie']);
  assert.equal(judgeStockReport(id, stockReport(1.2, 1, { report: { strict: false } })).verdict, 'undecided');
  assert.equal(judgeStockReport(id, stockReport(1.2, 1, { report: { dirty: true } })).verdict, 'undecided');
  const lanes = judgeStockReport(id, stockReport(1.2, 1, { modes: stockModes('surface448', false, true) }));
  assert.equal(lanes.verdict, 'undecided');
  assert.match(lanes.reasons[0], /lanes .* instead of/);
  assert.equal(judgeStockReport('stock-paired-webgl2-surface448', stockReport(1.2, 1)).verdict, 'undecided');
});

const gateRun = (meanCpuMs: number, extra: Record<string, unknown> = {}) => ({
  meanCpuMs, firstFrameMs: 3, warmedCpuP99Ms: 1, cappedP99FrameIntervalMs: 16.8, drawCalls: 12, direct: false, targets: 100, workDigest: 7, ...extra,
});
const gateRows = (mode: string, mean: number, extra: Record<string, unknown> = {}) =>
  Object.fromEntries(['a', 'b', 'c', 'd', mode].map(name => [name, Array.from({ length: 9 }, () => name === mode ? gateRun(mean, extra) : gateRun(1))]));
const gateBase = { smoke: false, machineQuiet: true, aaProtocol: 'independent-cd', revision, host: { platform: 'darwin', cpu: 'Apple M5' } };

test('the stepper and safe-area gates pass a tie, hold a material loss and changed draws, and wait for allocations', () => {
  // The stepper page times frames of 2048 fixed steps each.
  const stepperRows = (mean: number, batch: unknown = 2048) => Object.fromEntries(Object.entries(gateRows('stepper', mean))
    .map(([name, runs]) => [name, runs.map(run => ({ ...run, batch }))]));
  const stepper = (mean: number, report: Record<string, unknown> = {}, batch?: unknown) =>
    judgeGateReport('stepper', { ...gateBase, calibrated: 0.05, gate: {}, margin: 0.05, rows: stepperRows(mean, batch), ...report });
  assert.deepEqual([stepper(1).timing, stepper(1).verdict], ['pass', 'undecided']);
  assert.match(stepper(1).reasons[0], /^timing passes; awaits zero allocations/);
  assert.equal(stepper(1).comparators[0].outcome, 'tie');
  assert.equal(stepper(0.5).comparators[0].outcome, 'win');
  // 0.5 ms more per fixture frame is 0.24 µs a step: not shown to be material in a game frame, nor shown not to be.
  assert.equal(stepper(1.5).verdict, 'undecided');
  assert.match(stepper(1.5).comparators[0].reason!, /runs 2048 steps/);
  assert.equal(stepper(1.5, {}, null).comparators[0].reason!.includes('an unrecorded number of steps'), true);
  assert.equal(stepper(200).verdict, 'hold');
  assert.equal(stepper(1, { smoke: true }).verdict, 'undecided');
  assert.equal(stepper(1, { margin: null }).timing, 'undecided', 'a recorded margin that disagrees is not trusted');
  assert.deepEqual(stepper(1).outside.map(item => item.split(':')[0]), ['zero allocations']);

  const safeArea = (extra: Record<string, unknown>, mean = 1) => judgeGateReport('safe-area-webgpu', { ...gateBase,
    result: [{ backend: 'webgpu', margin: 0.05, rows: gateRows('safe-area', mean, extra) }] });
  assert.deepEqual([safeArea({}).timing, safeArea({}).verdict], ['pass', 'undecided']);
  assert.equal(safeArea({}, 1.5).verdict, 'hold');
  assert.equal(safeArea({ drawCalls: 13 }).verdict, 'hold');
  assert.equal(safeArea({ direct: true }).verdict, 'hold');
  assert.match(judgeGateReport('safe-area-webgl2', { ...gateBase, result: [] }).reasons[0], /no webgl2 result/);
});

test('volume rows are held by the owner and read for the record', () => {
  const read = judgeVolumeReport('volume-webgpu-cloud1080', { case: 'cloud1080', strict: true, releaseMachine: true, qualificationScope: 'gate',
    qualified: true, releaseGate: true, payloadNoHigher: true, margin: 0.05, metric: 'gpuMs',
    shots: { a: Array.from({ length: 9 }, () => ({ stats: { volume: { gpuMs: 1 } } })), slices: Array.from({ length: 9 }, () => ({ stats: { volume: { gpuMs: 2 } } })) } });
  assert.equal(read.verdict, 'hold');
  assert.match(read.reasons[0], /held by the owner's decision \(docs\/development\/plan-0\.7\.0\.md:146\)/);
  assert.match(read.reasons[1], /qualified true, releaseGate true/);
  assert.deepEqual([read.comparators[0].reference, read.comparators[0].role, read.comparators[0].outcome], ['slices', 'reading', 'win']);
  assert.equal(judgeVolumeReport('volume-webgl2-smoke', undefined).verdict, 'hold');
  assert.equal(judgeVolumeReport('volume-webgpu-shadows-high', { qualificationScope: 'quality-blocked' }).features['volume-shadows']!.verdict, 'hold');
});

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

test('the queue lists the ship set first, marks 3D after the release, and passes only rows it recorded', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-verdict-'));
  try {
    const write = async (id: string, report: unknown) => {
      const text = JSON.stringify(report);
      await writeFile(join(temp, `${id}.json`), text);
      return [join(temp, `${id}.json`), sha256(text)] as const;
    };
    const completed: Record<string, unknown> = {};
    for (const backend of ['webgpu', 'webgl2']) {
      const [file, hash] = await write(`2d-${backend}-cameras`, featureReport('cameras', { canvas2d: 1 }, { backend }));
      completed[`2d-${backend}-cameras`] = { collection: 'complete', eligibility: 'eligible', verdict: 'review', files: { [file]: hash } };
    }
    const [chunks, chunksHash] = await write('2d-webgpu-chunks', featureReport('chunks', { full: 1.5, canvas2d: 1.02 }));
    completed['2d-webgpu-chunks'] = { collection: 'complete', eligibility: 'eligible', verdict: 'review', files: { [chunks]: chunksHash } };
    // Recorded, then rewritten: the bytes no longer match the queue's hash.
    const [rewritten] = await write('2d-webgpu-data448', featureReport('data448', { canvas2d: 1.5, pixi: 1.5, rgba060: 1.5 }));
    completed['2d-webgpu-data448'] = { collection: 'complete', verdict: 'review', files: { [rewritten]: 'f'.repeat(64) } };
    // Present on disk but never recorded as evidence.
    await write('2d-webgl2-data448', featureReport('data448', { canvas2d: 1.5, pixi: 1.5, rgba060: 1.5 }, { backend: 'webgl2' }));
    await writeFile(join(temp, 'progress.json'), JSON.stringify({ completed,
      errored: { '2d-webgpu-hooks': { code: 1, message: 'Error: page crashed', tail: [], at: 'now', log: 'x.log' } },
      blocked: { stepper: { reason: 'foreign CPU 1.4 cores' } } }));

    const json = join(temp, 'out/verdict.json'), markdown = join(temp, 'out/verdict.md');
    const run = spawnSync(process.execPath, [tool, temp, '--json', json, '--markdown', markdown], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(await readFile(json, 'utf8'));
    assert.deepEqual(result.rules, { materialFraction: 0.05, materialMs: 0.05, maxControlNoise: MAX_CONTROL_NOISE, pairs: 9, sources: SOURCES });
    const ids: string[] = result.rows.map((row: { id: string }) => row.id);
    assert.deepEqual(ids.slice(0, SHIP_SET.length), SHIP_SET);
    const groups: string[] = result.rows.map((row: { group: string }) => row.group);
    assert.equal(groups.lastIndexOf('ship set'), SHIP_SET.length - 1);
    assert.ok(groups.indexOf('after the release') > groups.lastIndexOf('for the record'));
    const after = result.rows.filter((row: { group: string }) => row.group === 'after the release');
    assert.equal(after.length, 63);
    assert.ok(after.every((row: { id: string; verdict: string }) => /^(r1|r2|f2)(-|$)/.test(row.id) && row.verdict === 'after the release'));
    assert.ok(result.rows.filter((row: { kind: string }) => row.kind === 'volume').every((row: { verdict: string }) => row.verdict === 'hold'));

    const row = (id: string) => result.rows.find((item: { id: string }) => item.id === id);
    assert.deepEqual([row('2d-webgpu-chunks').verdict, row('2d-webgpu-chunks').queue.status], ['pass', 'completed']);
    assert.deepEqual([row('2d-webgpu-cameras').timing, row('2d-webgpu-cameras').verdict], ['pass', 'undecided']);
    assert.deepEqual([row('2d-webgpu-data448').verdict, row('2d-webgpu-data448').reasons], ['undecided', ['the report changed after the queue recorded it']]);
    assert.equal(row('2d-webgl2-data448').verdict, 'undecided');
    assert.match(row('2d-webgl2-data448').reasons[0], /did not record this row as evidence \(not recorded\)/);
    assert.deepEqual([row('2d-webgpu-hooks').queue.status, row('2d-webgpu-hooks').reasons], ['errored', ['errored: exit 1: Error: page crashed']]);
    assert.equal(row('stepper').reasons[0], 'blocked: foreign CPU 1.4 cores');

    const feature = (id: string) => result.features.find((item: { id: string }) => item.id === id);
    // Both camera rows pass, but the allocation requirement is outside the queue.
    assert.deepEqual([feature('cameras').evidence, feature('cameras').verdict], ['pass', 'undecided']);
    assert.match(feature('cameras').reasons[0], /^awaits zero allocations/);
    assert.deepEqual(result.features.map((item: { group: string }) => item.group).slice(0, 12), Array(12).fill('ship set'));
    assert.deepEqual([feature('3d').group, feature('3d').verdict], ['after the release', 'after the release']);
    assert.equal(feature('volume-packs').verdict, 'hold');

    const table = await readFile(markdown, 'utf8');
    assert.match(table, /^\| Feature \| Verdict \| Queue evidence \| Comparators \| Why \|$/m);
    assert.match(table, /^\| 2d-webgpu-cameras \| ship set \| completed \(review\) \| undecided \(timing pass\) \| canvas2d cpuMeanMs: tie, 0\/9, ×1\.000, ±5\.0% \|/m);
    assert.match(table, /^\| 2d-webgpu-chunks \| ship set \| completed \(review\) \| pass \| full cpuMeanMs: win, 9\/9, ×1\.500, ±5\.0%<br>canvas2d cpuMeanMs: tie, 9\/9, ×1\.020, ±5\.0% \|/m);
    assert.match(table, /^\| r1 \| after the release \| /m);
    assert.match(run.stdout, /^Rows: ship set$/m);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('a held prerequisite holds the features built on it', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-verdict-'));
  try {
    const file = async (name: string, report: unknown) => {
      await writeFile(join(temp, name), JSON.stringify(report));
      return join(temp, name);
    };
    const reports = [
      await file('data.json', featureReport('data448', { canvas2d: 1.5, pixi: 0.5, rgba060: 1.5 })),
      await file('chunks.json', featureReport('chunks', { full: 1.5, canvas2d: 1.5 })),
      await file('hooks.json', featureReport('hooks', { pixi: 1.5, canvas2d: 1.5 })),
      await file('blend.json', featureReport('blend-mixed1000', { alphalayers: 1 })),
    ];
    const { rows, features } = judgeQueue({ reports });
    assert.equal(rows.find(row => row.id === '2d-webgpu-chunks')!.verdict, 'pass');
    const feature = (id: string) => features.find(item => item.id === id)!;
    assert.equal(feature('data-textures').verdict, 'hold');
    for (const id of ['chunked-surfaces', 'hooks'] as const) {
      assert.equal(feature(id).verdict, 'hold');
      assert.ok(feature(id).reasons.some(reason => /built on Data textures and colour maps, which is held/.test(reason)), id);
    }
    // Emission palettes build on colour maps, but the blend rows time blend modes alone: the owner decides.
    assert.equal(feature('blend').verdict, 'undecided');
    assert.match(feature('blend').reasons.at(-1)!, /^emission palettes build on Data textures and colour maps, which is held/);
    // Render targets are not collected here, so bloom waits for them rather than passing on its own rows.
    assert.equal(feature('bloom').verdict, 'undecided');
    assert.throws(() => judgeQueue({ reports: [reports[0], reports[0]] }), /Two reports for 2d-webgpu-data448/);
    const other = await file('other.json', { case: 'chunks-patch', backend: 'webgpu', samples: {}, comparison: [] });
    assert.throws(() => judgeQueue({ reports: [other] }), /not a report of a 0\.7\.0 queue row \(2d-webgpu-chunks-patch\)/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('every cited rule quotes its source line', () => {
  for (const [key, source] of Object.entries(SOURCES)) {
    const line = readFileSync(resolve(root, source.file), 'utf8').split('\n')[source.line - 1] ?? '';
    assert.ok(line.includes(source.quote), `${key}: ${source.file}:${source.line} does not contain "${source.quote}"`);
  }
});

test('the verdict tool stays outside the measured trees', () => {
  const paths = Object.values(MEASURED_TREES).flatMap(tree => tree.paths).filter(path => !path.startsWith(':('));
  for (const file of ['test/tools/verdict-070.ts', 'test/tools/verdict-070.test.ts']) {
    assert.ok(!paths.some(path => file === path || file.startsWith(`${path}/`)), file);
  }
});

test('a historical h3 report without the explicit release profile cannot pass', () => {
  // Two reports the Linux desktop wrote, trimmed and kept as fixtures. Both name a ship-set row.
  const files = ['test/bench/fixtures/render2d-data448-h3.json', 'test/bench/fixtures/render2d-packed-flow-h3-webgl2.json'];
  for (const file of files) {
    const ids = reportRowIds(JSON.parse(readFileSync(resolve(root, file), 'utf8')));
    assert.ok(ids.length > 0, `${file} names no queue row`);
    const { rows } = judgeQueue({ reports: [resolve(root, file)] });
    for (const id of ids) assert.equal(rows.find(row => row.id === id)!.verdict, 'undecided', file);
  }
});

const h3: H3ReleaseHost = {
  profile: 'h3', hostname: 'h3-test', platform: 'linux', arch: 'x64', cpu: 'AMD Ryzen 9 9900X 12-Core Processor',
  cards: [{ index: 1, pci: '0000:0a:00.0' }, { index: 2, pci: '0000:0b:00.0' }], device: 'pci-0000_0a_00_0!',
};
const h3Chrome = {
  version: 'Chrome/158.0.8127.107',
  flags: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan', '--ignore-gpu-blocklist'],
};
const h3Adapter = { vendor: 'amd', architecture: 'rdna-4', description: '', fallback: false };
const h3Renderer = 'ANGLE (AMD, Vulkan 1.4.318 (AMD Radeon AI Pro R9700 (RADV GFX1201) (0x00007551)), radv)';
const h3Health: TimingHealth = { power: null, machine: {
  platform: 'linux', idleGpuPercent: 3, limits: null, foreignCpu: { cores: 0.1, top: [] },
  linux: {
    cpuPressure: { before: { atMs: 1, totalUs: 1 }, after: { atMs: 501, totalUs: 1 }, stallPercent: 0 },
    gamescope: { error: null, foreignPids: [] },
    gpu: { error: null, intervalMs: 100, samples: h3.cards.flatMap(({ index }) => [
      { index, atMs: 1, busyPercent: 3, smMHz: null, phase: 'idle' as const },
      { index, atMs: 101, busyPercent: 30, smMHz: null, phase: 'cpu' as const },
    ]) },
  },
} };
const h3Info = { releaseHost: h3, platform: h3.platform, cpu: h3.cpu, chrome: h3Chrome };
function h3Feature(report: Record<string, unknown> = {}, health = h3Health) {
  return featureReport('data448', { canvas2d: 2, pixi: 2, rgba060: 2 }, {
    backend: 'webgl2', report: { ...h3Info, ...report },
    sample: lane => ({ health, browserAdapter: h3Adapter, glRenderer: h3Renderer, backend: lane === 'canvas2d' ? 'canvas2d' : 'webgl2' }),
  });
}

test('h3 admits only the pinned GPU configuration and complete Linux timing telemetry', () => {
  assert.ok(isH3ReleaseHost(h3));
  assert.equal(isH3ReleaseHost({ ...h3, device: '1!' }), false);
  assert.equal(isH3ReleaseHost({ ...h3, hostname: ' ' }), false);
  assert.ok(h3BrowserConfigured(h3Chrome.flags, false));
  assert.equal(h3BrowserConfigured([...h3Chrome.flags, '--use-angle=gl'], false), false);
  assert.equal(h3BrowserConfigured([...h3Chrome.flags, '--headless'], false), false);
  assert.equal(featureRow('webgl2', 'data448', h3Feature()).verdict, 'pass');
  assert.match(featureRow('webgl2', 'data448', h3Feature({ releaseHost: undefined })).reasons[0], /release host/);
  assert.match(featureRow('webgl2', 'data448', h3Feature({}, { power: null })).reasons[0], /missed the h3 hardware or timing checks/);
  const bad = h3Feature();
  Object.assign(bad.samples.a[0], { glRenderer: 'ANGLE (SwiftShader)' });
  assert.equal(featureRow('webgl2', 'data448', bad).verdict, 'undecided');
  const stale = h3Feature();
  Object.assign(stale.samples.a[0], { health: { power: null, machine: { ...h3Health.machine, linux: undefined } } });
  assert.equal(featureRow('webgl2', 'data448', stale).verdict, 'undecided');

  const row = qualificationRows('/', 'test', '/baseline').find(item => item.id === '2d-webgl2-data448')!;
  const pins = { releaseHost: h3, chromeVersion: 'Google Chrome 158.0.8127.107' };
  assert.deepEqual(qualificationDisposition(row, 0, h3Feature(), pins),
    { collection: 'complete', eligibility: 'eligible', verdict: 'pass' });
  assert.equal(qualificationDisposition(row, 0, h3Feature(), { ...pins, chromeVersion: 'Google Chrome 159.0.8127.107' }), null);
  assert.equal(qualificationDisposition(row, 0, h3Feature(), { ...pins, releaseHost: { ...h3, device: 'pci-0000_0b_00_0!' } }), null);
  assert.equal(qualificationDisposition(row, 0, h3Feature(), { ...pins, releaseHost: { ...h3, hostname: 'different-host' } }), null);
});

test('the h3 profile works for stock rows and both browser gates', () => {
  const stock = stockReport(1, 1, { report: { ...h3Info, chrome: h3Chrome.version } });
  for (const { runs } of stock.scenes[0].rows) {
    for (const run of runs) Object.assign(run, { machine: h3Health.machine, adapter: h3Adapter, chrome: h3Chrome });
  }
  assert.equal(judgeStockReport('stock-paired-webgpu-surface448', stock).verdict, 'pass');
  const gate = { ...gateBase, ...h3Info, host: { platform: h3.platform, cpu: h3.cpu }, margin: 0.05 };
  const enrich = (rows: ReturnType<typeof gateRows>) => Object.fromEntries(Object.entries(rows).map(([name, runs]) => [name,
    runs.map(run => ({ ...run, health: h3Health, browserAdapter: h3Adapter, adapter: h3Renderer, batch: 2048 }))]));
  assert.equal(judgeGateReport('stepper', { ...gate, rows: enrich(gateRows('stepper', 1)) }).timing, 'pass');
  const rows = enrich(gateRows('safe-area', 1));
  assert.equal(judgeGateReport('safe-area-webgl2', { ...gate, result: [{ backend: 'webgl2', margin: 0.05, rows }] }).timing, 'pass');
  rows.a[0].health = { power: null };
  assert.equal(judgeGateReport('safe-area-webgl2', { ...gate, result: [{ backend: 'webgl2', margin: 0.05, rows }] }).timing, 'undecided');
});

test('the offline evaluator cannot combine an h3 and a historical M5 ship-set report', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-verdict-mixed-hosts-'));
  try {
    const current = join(temp, 'h3.json'), historical = join(temp, 'm5.json');
    await writeFile(current, JSON.stringify(h3Feature()));
    await writeFile(historical, JSON.stringify(featureReport('data896', { canvas2d: 2, pixi: 2, rgba060: 2 })));
    assert.throws(() => judgeQueue({ reports: [current, historical] }), /different release hosts/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('allocation evidence is scoped to the workload, revision and complete positive control', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-verdict-alloc-'));
  const report = join(temp, 'timing.json'), allocations = join(temp, 'allocations.json');
  const id = '2d-webgpu-shapes-debug';
  const base = { name: 'shape debug rebuild', profile: 'default', sampledBytes: 0, positiveControlBytes: 3000,
    observerInclusiveBPerFrame: 0.6 };
  const manifest = { scheme: 'node-inspector-070-v1', revision, runtime: 'v26.13.0', sampledFrames: 1000,
    samplingInterval: 1, includesCollected: true, runs: [base] };
  const inputs = { engine: 'e'.repeat(64), harness: 'c'.repeat(64) };
  const reread = readAllocationEvidence({ ...manifest, inputs });
  assert.equal(evidenceMatches(reread, 'b'.repeat(40), inputs), true);
  assert.equal(evidenceMatches(reread, 'b'.repeat(40), { ...inputs, harness: 'd'.repeat(64) }), false);
  assert.equal(evidenceMatches(reread, 'b'.repeat(40)), false);
  await writeFile(report, JSON.stringify(featureReport('shapes-debug', { pixi: 2, canvas2d: 2, retained060: 2 })));
  const read = () => judgeQueue({ reports: [report], allocations }).rows.find(row => row.id === id)!;
  try {
    await writeFile(allocations, JSON.stringify(manifest));
    const passed = read();
    assert.equal(passed.verdict, 'pass');
    assert.equal(passed.outside.length, 0);
    assert.equal(passed.allocationEvidence?.runtime, 'v26.13.0');
    assert.deepEqual(passed.conditions.at(-1)?.detail, [base]);
    for (const replacement of [
      { revision: 'b'.repeat(40) }, { runs: [{ ...base, name: 'shape flow rebuild' }] }, { runs: [] },
    ]) {
      await writeFile(allocations, JSON.stringify({ ...manifest, ...replacement }));
      assert.equal(read().verdict, 'undecided');
    }
    await writeFile(allocations, JSON.stringify({ ...manifest, runs: [{ ...base, sampledBytes: 24 }] }));
    assert.equal(read().verdict, 'hold');
    assert.equal(read().timing, 'pass');
    await writeFile(allocations, JSON.stringify({ ...manifest, runs: [{ ...base, positiveControlBytes: 0 }] }));
    assert.throws(read, /Invalid.*sample/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('partial allocation evidence is shown without passing the camera row', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-verdict-anchors-'));
  const report = join(temp, 'timing.json'), allocations = join(temp, 'allocations.json');
  try {
    await writeFile(report, JSON.stringify(featureReport('cameras', { canvas2d: 2 })));
    await writeFile(allocations, JSON.stringify({ scheme: 'node-inspector-070-v1', revision, runtime: 'v26.13.0',
      sampledFrames: 1000, samplingInterval: 1, includesCollected: true, runs: [
        { name: 'setAnchorPosition', profile: 'default', sampledBytes: 0, positiveControlBytes: 3000, observerInclusiveBPerFrame: 0.01 },
      ] }));
    const row = judgeQueue({ reports: [report], allocations }).rows.find(row => row.id === '2d-webgpu-cameras')!;
    assert.equal(row.timing, 'pass');
    assert.equal(row.verdict, 'undecided');
    assert.equal(row.conditions.at(-1)?.status, 'unknown');
    assert.equal(row.allocationEvidence?.path, allocations);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('unverified queue files neither abort a replay nor enter its release cohort', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-verdict-integrity-'));
  const good = '2d-webgpu-data448', wrongBrowser = '2d-webgpu-data896', truncated = '2d-webgpu-hooks';
  const changed = '2d-webgpu-chunks', missing = '2d-webgpu-cameras';
  const hashless = '2d-webgpu-shapes-debug', malformed = '2d-webgpu-shapes-flow';
  const queued = (id: string, hash: string) => ({ verdict: 'pass', files: { [`/h3/archive/${id}.json`]: hash } });
  const clean = JSON.stringify(featureReport('data448', { canvas2d: 2, pixi: 2, rgba060: 2 }, {
    report: h3Info, sample: () => ({ health: h3Health, browserAdapter: h3Adapter }),
  }));
  try {
    await Promise.all([
      writeFile(join(temp, `${good}.json`), clean),
      writeFile(join(temp, `${wrongBrowser}.json`), JSON.stringify({ ...h3Info, chrome: { version: 'Chrome/999.0.0.0' } })),
      writeFile(join(temp, `${truncated}.json`), '{'),
      writeFile(join(temp, `${changed}.json`), '{'),
      writeFile(join(temp, `${malformed}.json`), '{'),
      writeFile(join(temp, `${hashless}.json`), '{}'),
      writeFile(join(temp, 'progress.json'), JSON.stringify({
        completed: {
          [good]: queued(good, sha256(clean)),
          [changed]: queued(changed, sha256('original')),
          [missing]: queued(missing, sha256('original')),
          [hashless]: { verdict: 'pass', files: {} },
          [malformed]: queued(malformed, sha256('{')),
        },
        errored: {
          [truncated]: { code: 1, message: 'truncated report' },
          [wrongBrowser]: { code: 1, message: 'different Chrome' },
        },
      })),
    ]);
    const result = judgeQueue({ directory: temp });
    const row = (id: string) => result.rows.find(item => item.id === id)!;
    assert.equal(row(good).verdict, 'pass');
    for (const id of [wrongBrowser, truncated, changed, missing, hashless, malformed]) assert.equal(row(id).verdict, 'undecided', id);
    assert.match(row(changed).reasons[0], /report changed/);
    assert.match(row(missing).reasons[0], /report.*missing/);
    assert.match(row(hashless).reasons[0], /unique hash/);
    assert.match(row(malformed).reasons[0], /unreadable/);
    assert.match(row(truncated).reasons[0], /truncated report/);
    assert.match(row(wrongBrowser).reasons[0], /different Chrome/);
    const replacement = join(temp, 'replacement.json');
    await writeFile(replacement, JSON.stringify(featureReport('cameras', { canvas2d: 2 })));
    assert.throws(() => judgeQueue({ directory: temp, reports: [replacement] }), /cannot replace the queue.s completed row/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
