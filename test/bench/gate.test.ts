import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calibrateGateMargins, collectPairedRatios, evaluatePerformanceGate, FRAME_METRICS, groupGateRuns, judgePairedRatios, noiseMargin, pairedRatio, releaseCoverage, releaseMetrics, STANDARD_FRAME_SCENES, tiesAtFloor, type FloorSamples, type GateRun } from '../../tools/bench-gate.ts';

test('gate wins require both the fixed margin and the full paired sign count', () => {
  const eightOfNine = [1.32, 1.2, 2, 1.19, 1.24, 0.8, 1.11, 1.3, 1.4];
  const release = judgePairedRatios(eightOfNine, 0.05, 9);
  assert.equal(release.verdict, 'win');
  assert.equal(release.higher, 8);
  assert.equal(release.winP, 10 / 512);
  assert.equal(judgePairedRatios([...eightOfNine.slice(0, -1), 1], 0.05, 9).verdict, 'tie');
  assert.equal(judgePairedRatios(eightOfNine, 0.25, 9).verdict, 'tie');
  assert.equal(judgePairedRatios(eightOfNine.slice(0, 5), 0.05, 5).winP, 1 / 32);
  assert.equal(judgePairedRatios(eightOfNine.slice(0, 5), 0.05, 5).verdict, 'win');
  assert.equal(judgePairedRatios(eightOfNine.slice(0, 8), 0.05, 9).verdict, 'incomplete');
  assert.equal(judgePairedRatios(eightOfNine, null, 9).verdict, 'incomplete');
});

test('zero-cost GC or allocation comparisons survive paired ratios and JSON formatting', () => {
  assert.equal(pairedRatio(0, 0), 1);
  assert.equal(pairedRatio(0, 2), Infinity);
  assert.equal(pairedRatio(2, 0), 0);
  assert.equal(pairedRatio(-1, 2), null);
  assert.equal(judgePairedRatios(Array(9).fill(Infinity), 0.05, 9).medianRatio, 'Infinity');
  assert.equal(judgePairedRatios(Array(9).fill(0.9), 0.05, 9).verdict, 'loss');
});

test('A/A uses a fixed p90 margin with a five percent minimum', () => {
  assert.equal(noiseMargin([0.97, 1.01, 0.99, 1.03, 1]), 0.05);
  assert.ok(Math.abs((noiseMargin([1, 1, 1, 1, 1, 1, 1, 1, 1.2, 2]) ?? 0) - 0.2) < 1e-12);
  assert.equal(noiseMargin([1, 1, 1, 1]), null);
  assert.equal(noiseMargin([1, 1, 1, 1, Infinity]), null);
});

test('a floor tie needs both rows within timing and allocation limits', () => {
  const capped = { p99FrameMs: 16.7, droppedFrames: 0, allocatedBytesPerFrame: 12, gcCount: 1, gcTimeMs: 0.3 };
  const control: FloorSamples = { uncappedFrameMs: Array(5).fill(0.2), capped: Array(5).fill(capped) };
  const row: FloorSamples = { ...control, uncappedFrameMs: Array(5).fill(0.25) };
  assert.equal(tiesAtFloor(control, row, row, 5), true);
  assert.equal(tiesAtFloor(control, row, { ...row, uncappedFrameMs: Array(5).fill(0.251) }, 5), false);
  assert.equal(tiesAtFloor(control, row, { ...row, capped: [] }, 5), false);
  for (const change of [{ p99FrameMs: 17 }, { droppedFrames: 1 }, { allocatedBytesPerFrame: 13 }, { gcCount: 2 }, { gcTimeMs: 0.31 }]) {
    assert.equal(tiesAtFloor(control, row, { ...row, capped: [{ ...capped, ...change }, ...row.capped.slice(1)] }, 5), false);
  }
});

test('only clean launches from the same source, phase and repetition form a pair', () => {
  const base = { engine: 'zorza', scene: 'static10k', width: 1920, height: 1080, ok: true, mode: 'uncapped' as const };
  const runs: GateRun[] = Array.from({ length: 5 }, (_, rep) => ({ ...base, rep, source: 'run', cost: 50 + rep * 5 }));
  const read = (run: GateRun): number => Number(run.cost);
  const comparison = { ...base, engine: 'three-webgpu', source: 'run' };
  runs.push(
    { ...comparison, rep: 0, cost: 100 },
    { ...comparison, rep: 1, cost: 5, superseded: true },
    { ...comparison, rep: 1, cost: 165 },
    { ...comparison, rep: 2, cost: 10, dirty: ['background load'] },
    { ...comparison, rep: 2, cost: 180, source: 'other' },
    { ...comparison, rep: 3, cost: 65, mode: 'capped' },
    { ...comparison, rep: 4, cost: 70 },
    { ...comparison, rep: 4, cost: 140 },
  );
  const [main, other] = groupGateRuns(runs);
  assert.deepEqual(collectPairedRatios(main, 'three-webgpu', 'uncapped', read, 5), [2, 3]);
  assert.deepEqual(collectPairedRatios(other, 'three-webgpu', 'uncapped', read, 5), []);
});

test('only a validated A/A margin can qualify a future paired win', () => {
  const metric = FRAME_METRICS.find(metric => metric.id === 'engine-cpu')!;
  const select = () => [metric];
  const row = (engine: string, time: number): GateRun[] => Array.from({ length: 5 }, (_, rep) => ({
    engine, rep, ok: true, mode: 'capped', scene: 'static10k', width: 1920, height: 1080, cpu: { engine: { mean: time } },
  }));
  const reference = row('zorza', 1);
  const aa = row('zorza-aa1', 1.03);
  const comparison = [...reference, ...row('three-webgpu', 2)];
  const good = calibrateGateMargins([...reference, ...aa, ...row('zorza-aa2', 0.99)], 'clean-r1', select);
  assert.equal(good.report.status, 'pass');
  assert.deepEqual(good.margins.margins, [{ scene: 'static10k', metric: 'engine-cpu', margin: 0.05 }]);
  assert.equal(evaluatePerformanceGate(comparison, good.margins, 5, 'dev', select).status, 'pass');
  const failed = calibrateGateMargins([...reference, ...aa, ...row('zorza-aa2', 2)], 'bad-r1', select);
  assert.equal(failed.report.status, 'fail');
  assert.equal(evaluatePerformanceGate(comparison, failed.margins, 5, 'dev', select).status, 'incomplete');
  assert.equal(evaluatePerformanceGate([...reference, ...row('three-webgpu', 1)], good.margins, 5, 'dev', select).status, 'fail');
});

test('bundle sizes qualify once per artifact and require exact A/A controls', () => {
  const row = (engine: string, minified: number, gzip = 600, brotli = 400): GateRun => ({
    engine, rep: 0, ok: true, scene: 'bundle', width: 0, height: 0, bundle: { minified, gzip, brotli },
  });
  const baseline = row('zorza', 1000), first = row('zorza-aa1', 1000), second = row('zorza-aa2', 1000);
  const { margins, report } = calibrateGateMargins([baseline, first, second], 'same-build');
  assert.equal(report.status, 'pass');
  assert.equal(calibrateGateMargins([baseline, first, row('zorza-aa2', 1001)], 'different-build').report.status, 'fail');

  const sizeWin = evaluatePerformanceGate([baseline, row('three-webgpu', 2000, 1000, 700)], margins, 9, 'release');
  assert.equal(sizeWin.status, 'pass');
  assert.ok(sizeWin.cells.every(cell => cell.pairs === 1 && cell.winP === null && cell.lossP === null));
  assert.equal(evaluatePerformanceGate([baseline, row('three-webgpu', 1050)], margins, 5, 'dev').status, 'fail');
  assert.equal(evaluatePerformanceGate([baseline, row('three-webgpu', 0)], margins, 5, 'dev').status, 'incomplete');
});

test('release profiles use the planned resolutions and gate GPU busy on a GPU-bound Mac', () => {
  const row = (engine: string, busy: number, width: number, height: number): GateRun[] => Array.from({ length: 5 }, (_, rep) => ({
    engine, rep, ok: true, mode: 'uncapped', scene: 'static10k', width, height,
    gpu: { busy: { p50: busy } }, intervals: { msPerFrame: 1 },
  }));
  const [cpuBound] = groupGateRuns([...row('zorza', 0.8, 1920, 1080), ...row('three-webgpu', 0.5, 1920, 1080)]);
  const [gpuBound] = groupGateRuns([...row('zorza', 0.85, 2560, 1664), ...row('three-webgpu', 0.5, 2560, 1664)]);
  const mac = releaseMetrics('darwin', 5), linux = releaseMetrics('linux', 5);
  assert.equal(mac(cpuBound, 'three-webgpu').some(metric => metric.id === 'gpu-busy'), false);
  assert.equal(mac(gpuBound, 'three-webgpu').some(metric => metric.id === 'gpu-busy'), true);
  assert.deepEqual(mac(gpuBound, 'three-webgl').map(metric => metric.id), ['engine-cpu', 'frame-time']);
  assert.deepEqual(mac({ ...gpuBound, scene: 'load' }, 'three-webgl').map(metric => metric.id), ['cold-load']);
  assert.deepEqual(mac({ ...gpuBound, scene: 'bundle' }, 'three-webgl'), []);
  const [aa] = groupGateRuns([...row('zorza', 0.6, 1920, 1080), ...row('zorza-aa2', 0.6, 1920, 1080)]);
  assert.equal(mac(aa, 'zorza-aa2').some(metric => metric.id === 'gpu-busy'), true);
  assert.deepEqual(linux({ ...cpuBound, width: 3840, height: 2160 }, 'three-webgpu').map(metric => metric.id), ['gpu-busy', 'frame-time']);
  assert.equal(linux({ ...cpuBound, width: 1280, height: 720 }, 'three-webgpu').length, FRAME_METRICS.length);
  assert.deepEqual(linux({ ...cpuBound, width: 800, height: 600 }, 'three-webgpu'), []);
});

test('one same-configuration rerun can replace a dirty cell or a confirmed A/A failure', () => {
  const select = () => FRAME_METRICS.filter(metric => metric.id === 'engine-cpu');
  const margins = { version: 1 as const, calibrationRun: 'r1', validated: true, margins: [{ scene: 'static10k', metric: 'engine-cpu', margin: 0.05 }] };
  const row = (engine: string, source: string, time: number, patch?: Partial<GateRun>): GateRun[] =>
    Array.from({ length: 9 }, (_, rep) => ({
      engine, rep, source, ok: true, mode: 'capped', scene: 'static10k', width: 1920, height: 1080,
      cpu: { engine: { mean: time } }, engineHash: 'tree-1', chrome: { version: 'Chrome/158', flags: ['--test'] }, ...patch,
    }));
  const original = [...row('zorza', 'first', 1), ...row('three-webgpu', 'first', 0.8)];
  const repeat = [...row('zorza', 'repeat', 1), ...row('three-webgpu', 'repeat', 1.3)];
  assert.equal(evaluatePerformanceGate(original, margins, 9, 'release', select, repeat).status, 'fail');

  const dirty = original.map(run => run.engine === 'zorza' && run.rep === 3 ? { ...run, dirty: ['foreign GPU'] } : run);
  const recovered = evaluatePerformanceGate(dirty, margins, 9, 'release', select, repeat);
  assert.equal(recovered.status, 'pass');
  assert.deepEqual(recovered.cells[0].rerun, { cause: 'dirty launch', source: 'repeat', original: 'incomplete' });
  assert.equal(evaluatePerformanceGate(dirty, margins, 9, 'release', select, repeat.slice(1)).status, 'incomplete');
  const changedBuild = repeat.map(run => ({ ...run, engineHash: 'tree-2' }));
  assert.equal(evaluatePerformanceGate(dirty, margins, 9, 'release', select, changedBuild).status, 'incomplete');

  const failedControl = [...original, ...row('zorza-aa2', 'first', 1.3)];
  const aa = evaluatePerformanceGate(failedControl, margins, 9, 'release', select, repeat);
  assert.equal(aa.status, 'pass');
  assert.equal(aa.cells[0].rerun?.cause, 'A/A failure');
});

test('release coverage requires comparisons and detects missing platform runs and workloads', () => {
  const frame: GateRun = { engine: 'zorza', rep: 0, ok: true, mode: 'uncapped', scene: 'static10k', width: 1920, height: 1080 };
  const compare = (settings: Partial<GateRun>, engine = 'three-webgpu'): GateRun[] => [
    { ...frame, ...settings },
    { ...frame, ...settings, engine },
  ];
  assert.deepEqual(releaseCoverage([frame], 'linux'), ['1920×1080', '3840×2160', '1280×720', 'cold load', 'cold load (KTX2)', 'bundle sizes']);
  const dimensions = [...compare({}), ...compare({ width: 3840, height: 2160 }), ...compare({ width: 1280, height: 720 })];
  const load = (scene: string, resolution = {}, engine = 'three-webgpu'): GateRun[] => compare({ scene, mode: undefined, ...resolution }, engine);
  const bundles = compare({ scene: 'bundle', mode: undefined });
  assert.deepEqual(releaseCoverage(dimensions, 'linux'), ['cold load', 'cold load (KTX2)', 'bundle sizes']);
  assert.deepEqual(releaseCoverage([...dimensions, ...load('load'), ...load('load:ktx2'), ...bundles], 'linux'), []);
});

test('the Mac release requires each standard scene and comparison at both sizes', () => {
  const gpu = ['three-webgpu', 'babylon-webgpu', 'playcanvas-webgpu'];
  const comparisons = [...gpu, 'three-webgl', 'babylon-webgl', 'playcanvas-webgl'];
  const rows = (scene: string, width: number, height: number, engines: string[]): GateRun[] =>
    ['zorza', ...engines].map(engine => ({ engine, scene, width, height, rep: 0, ok: true }));
  const runs = [rows('bundle', 0, 0, gpu)];
  for (const [width, height] of [[1920, 1080], [2560, 1664]]) {
    for (const scene of STANDARD_FRAME_SCENES) runs.push(rows(scene, width, height, [...comparisons, 'babylon-webgpu:snapshot=fast']));
    for (const scene of ['load', 'load:ktx2']) runs.push(rows(scene, width, height, comparisons));
  }
  const complete = runs.flat();
  assert.deepEqual(releaseCoverage(complete, 'darwin'), []);
  const missingRow = complete.filter(run => !(run.engine === 'playcanvas-webgl' && run.scene === 'load:ktx2' && run.width === 2560));
  assert.deepEqual(releaseCoverage(missingRow, 'darwin'), ['load:ktx2 at 2560×1664 needs playcanvas-webgl']);
  const missingVariant = [...complete, ...rows('skinned200:fk=1', 1920, 1080, ['three-webgpu'])];
  assert.deepEqual(releaseCoverage(missingVariant, 'darwin'), ['skinned200:fk=1 at 2560×1664 needs three-webgpu']);
  assert.ok(releaseCoverage(complete.filter(run => run.scene !== 'lights500'), 'darwin').some(note => note.startsWith('lights500 at 1920×1080')));
});
