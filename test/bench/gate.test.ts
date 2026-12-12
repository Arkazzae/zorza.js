import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BUNDLE_METRICS, calibrateGateMargins, collectPairedRatios, evaluatePerformanceGate, evaluateReleaseGate,
  FRAME_METRICS, groupGateRuns, judgePairedRatios, LOAD_METRIC, LOAD_SCENES, MAC_RELEASE_MANIFEST, noiseMargin,
  pairedRatio, releaseCoverage, releaseMetrics, tiesAtFloor, type FloorSamples, type GateMargins, type GateRun,
} from '../../tools/bench/gate.ts';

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

test('a zorza-webgl2 row is Zorza on another backend, not a competitor of the WebGPU gate', () => {
  const metric = FRAME_METRICS.find(metric => metric.id === 'engine-cpu')!;
  const select = () => [metric];
  const row = (engine: string, time: number): GateRun[] => Array.from({ length: 5 }, (_, rep) => ({
    engine, rep, ok: true, mode: 'capped', scene: 'static10k', width: 1920, height: 1080, cpu: { engine: { mean: time } },
  }));
  const reference = row('zorza', 1);
  const margins = calibrateGateMargins([...reference, ...row('zorza-aa1', 1.03), ...row('zorza-aa2', 0.99)], 'clean-r1', select).margins;
  // Slower on WebGL 2 than on WebGPU: no failed cell, as no comparison is made with it.
  const withGl = evaluatePerformanceGate([...reference, ...row('three-webgpu', 2), ...row('zorza-webgl2', 3)], margins, 5, 'dev', select);
  assert.equal(withGl.status, 'pass');
  assert.ok(withGl.cells.every(cell => cell.engine !== 'zorza-webgl2'));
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

test('the Mac release report requires every manifest scene, backend and resolution', () => {
  const extraScene = 'skinned200:fk=1';
  const rows = (scene: string, width: number, height: number, comparisons: readonly string[], mode?: GateRun['mode']): GateRun[] =>
    ['zorza', 'zorza-aa2', ...comparisons].flatMap(engine => {
      const cost = engine.startsWith('zorza') ? 1 : 2;
      return Array.from({ length: scene === 'bundle' ? 1 : 9 }, (_, rep) => ({
        engine, scene, width, height, mode, rep, ok: true,
        engineHash: 'tree-1', chrome: { version: 'Chrome/158', flags: ['--test'] },
        cpu: { engine: { mean: cost, p99: cost } }, intervals: { msPerFrame: cost }, gpu: { busy: { p50: cost * 0.9 } },
        heap: { allocatedBytesPerFrame: cost, retainedGrowthBytes: cost, before: { used: cost }, gc: { minor: cost, major: 0, gcMs: cost } },
        census: { gpuBytes: cost }, firstFrameMs: cost,
        bundle: { minified: cost, gzip: cost, brotli: cost },
      }));
    });
  const frameRows = (scene: string, width: number, height: number, engines: readonly string[]): GateRun[] =>
    [...rows(scene, width, height, engines, 'capped'), ...rows(scene, width, height, engines, 'uncapped')];
  const manifest = MAC_RELEASE_MANIFEST;
  const complete = rows('bundle', 0, 0, manifest.bundleEngines);
  for (const [width, height] of manifest.resolutions) {
    for (const [scene, engines] of manifest.frameEngines) complete.push(...frameRows(scene, width, height, engines));
    for (const scene of LOAD_SCENES) complete.push(...rows(scene, width, height, manifest.coldEngines));
    complete.push(...frameRows(extraScene, width, height, ['three-webgpu']));
  }
  const margins: GateMargins = {
    version: 1, calibrationRun: 'fixture', validated: true,
    margins: [...manifest.scenes, extraScene].flatMap(scene => {
      const metrics = scene === 'bundle' ? BUNDLE_METRICS : scene.startsWith('load') ? [LOAD_METRIC] : FRAME_METRICS;
      return metrics.map(metric => ({ scene, metric: metric.id, margin: 0.05 }));
    }),
  };
  const judge = (runs: readonly GateRun[]) => evaluateReleaseGate(runs, margins, 'darwin');
  const fullReport = judge(complete);
  assert.equal(fullReport.status, 'pass');
  assert.deepEqual(fullReport.missing, []);
  assert.ok(fullReport.cells.some(cell => cell.scene === extraScene && cell.engine === 'three-webgpu'));

  const aa = (run: GateRun) => run.scene === 'static10k' && run.width === 1920 && run.mode === 'capped' && run.engine === 'zorza-aa2';
  for (const broken of [
    complete.filter(run => !aa(run) || run.rep !== 0),
    complete.map(run => aa(run) ? { ...run, cpu: { engine: { mean: 1.4, p99: 1.4 } } } : run),
    complete.map(run => aa(run) ? { ...run, engineHash: 'different' } : run),
    complete.map(run => aa(run) ? { ...run, chrome: { version: 'Chrome/159', flags: ['--test'] } } : run),
  ]) {
    const report = judge(broken);
    assert.equal(report.status, 'incomplete');
    assert.ok(report.cells.some(cell => cell.metric === 'engine-cpu' && cell.aaReplay?.original === 'win' && !cell.aaReplay.valid));
  }
  const badBundle = judge(complete.map(run => run.scene === 'bundle' && run.engine === 'zorza-aa2'
    ? { ...run, bundle: { minified: 1, gzip: 1.01, brotli: 1 } } : run));
  assert.equal(badBundle.status, 'incomplete');
  assert.ok(badBundle.cells.some(cell => cell.metric === 'bundle-gzip' && !cell.aaReplay?.valid));

  const missingParticles = judge(complete.filter(run => run.scene !== 'particles'));
  assert.equal(missingParticles.status, 'incomplete');
  assert.equal(missingParticles.missing?.length, 2);
  assert.ok(missingParticles.missing?.every(note => note.startsWith('particles at ')));

  const missingBackend = judge(complete.filter(run => !(run.scene === 'ambient:hemi=0' && run.engine === 'playcanvas-webgl')));
  assert.equal(missingBackend.status, 'incomplete');
  assert.deepEqual(missingBackend.missing, [
    'ambient:hemi=0 at 1920×1080 needs playcanvas-webgl', 'ambient:hemi=0 at 2560×1664 needs playcanvas-webgl',
  ]);

  const missingResolution = judge(complete.filter(run => run.width !== 2560));
  assert.equal(missingResolution.status, 'incomplete');
  assert.ok(missingResolution.missing?.some(note => note.startsWith('stream at 2560×1664 needs ')));

  const missingBatch = judge(complete.filter(run => run.engine !== 'three-webgpu:batch=1'));
  assert.equal(missingBatch.status, 'incomplete');
  assert.deepEqual(missingBatch.missing, [
    'static10k at 1920×1080 needs three-webgpu:batch=1', 'static10k:merge=0 at 1920×1080 needs three-webgpu:batch=1',
    'static10k at 2560×1664 needs three-webgpu:batch=1', 'static10k:merge=0 at 2560×1664 needs three-webgpu:batch=1',
  ]);

  const missingCold = judge(complete.filter(run => !(run.engine === 'playcanvas-webgl' && run.scene === 'load:ktx2' && run.width === 2560)));
  assert.equal(missingCold.status, 'incomplete');
  assert.deepEqual(missingCold.missing, ['load:ktx2 at 2560×1664 needs playcanvas-webgl']);
  const missingControl = judge(complete.filter(run => !(run.scene === extraScene && run.width === 2560)));
  assert.deepEqual(missingControl.missing, ['skinned200:fk=1 at 2560×1664 needs three-webgpu']);
});

test('the Mac release capture schedules BatchedMesh only on the two qualified scenes', () => {
  const tool = fileURLToPath(new URL('../../tools/bench.ts', import.meta.url));
  const plan = (...args: string[]): string => {
    const result = spawnSync(process.execPath, [tool, '--build-only', '--skip-build', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const variantLine = 'bench: additional frame rows three-webgpu:batch=1 on static10k, three-webgpu:batch=1 on static10k:merge=0';
  const release = plan('--gate', 'release', '--gate-platform', 'darwin', '--gate-margins', 'unused.json');
  assert.ok(release.includes(`; scenes ${MAC_RELEASE_MANIFEST.scenes.join(', ')}; 1920x1080, 2560x1664; 9 rep(s)`));
  assert.equal(release.trimEnd().split('\n').at(-1), variantLine);

  const filter = ['--suite', 'render', '--scenes', 'static10k,static10k:merge=0,static10k:fog=1', '--engines', 'null,zorza,three-webgpu'];
  const r2Part = plan('--macos-release', '--reps', '5', ...filter);
  assert.equal(r2Part.trimEnd().split('\n').at(-1), variantLine);
  assert.doesNotMatch(plan(...filter), /three-webgpu:batch=1/);
});

test('browser validation cannot hide an out-of-margin median inside a sign-test tie', async () => {
  const { pairedBrowserGate } = await import('../../tools/bench/browser-pair-gate.ts');
  const row = (values: number[]) => values.map(meanCpuMs => ({ meanCpuMs, firstFrameMs: 1,
    warmedCpuP99Ms: 1, cappedP99FrameIntervalMs: 16.7 }));
  const ones = Array<number>(9).fill(1);
  const candidate = row(ones);
  const result = pairedBrowserGate({
    a: row(ones), b: row(ones), c: row(ones), d: row([1.2, 1.2, 1.2, 1.2, 0.9, 1, 1, 1, 1]), candidate,
  }, 'candidate');
  assert.equal(result.validation.verdict, 'tie');
  assert.equal(result.validation.medianRatio, 1 / 1.2);
  assert.equal(result.margin, null);
  assert.equal(result.passed, false);
});

test('3D calibration validates C/D independently of the A/B denominator', () => {
  const metric = FRAME_METRICS.find(metric => metric.id === 'engine-cpu')!;
  const row = (engine: string, value: number): GateRun[] => Array.from({ length: 5 }, (_, rep) => ({
    engine, rep, ok: true, mode: 'capped', scene: 'static10k', width: 1920, height: 1080, cpu: { engine: { mean: value } },
  }));
  const base = [...row('zorza', 1), ...row('zorza-aa1', 1.01), ...row('zorza-aa2', 2)];
  const accepted = calibrateGateMargins([...base, ...row('zorza-aa3', 2.01)], 'independent', () => [metric]);
  assert.equal(accepted.margins.aaProtocol, 'independent-cd');
  assert.equal(accepted.report.status, 'pass');
  assert.equal(calibrateGateMargins([...base, ...row('zorza-aa3', 1)], 'invalid', () => [metric]).report.status, 'fail');
});
