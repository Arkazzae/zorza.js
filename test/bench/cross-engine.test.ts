import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyse, backendOf, batchName, batchRows, CROSS_ROWS, glRendererProblem, judgeLaunches, MAX_FAILED, missingLaunches, parseBatchName, readBatches, runStatus,
  verdictOf, type BatchRecords, type CrossBackend, type CrossParams, type LaunchRecord,
} from '../../tools/bench/cross-engine.ts';
import { judgePairedRatios } from '../../tools/bench/gate.ts';

const FLAGS = ['--window-size=1920,1080', '--enable-unsafe-webgpu', '--use-angle=vulkan'];
const HARDWARE_GL = 'ANGLE (AMD, Vulkan 1.4.318 (AMD Radeon AI Pro R9700 (RADV GFX1201)), radv)';
const PROBED = { 'three-webgl': HARDWARE_GL, 'babylon-webgl': HARDWARE_GL, 'playcanvas-webgl': HARDWARE_GL };

function launch(engine: string, scene: string, mode: 'capped' | 'uncapped', cost: number, extra: LaunchRecord = {}): LaunchRecord {
  return {
    engine, scene, width: 1920, height: 1080, mode, rep: 0, ok: true, dirty: [], engineHash: 'build-a',
    chrome: { version: 'Chrome/158.0.8127.107', flags: mode === 'capped' ? FLAGS : [...FLAGS, '--disable-gpu-vsync', '--disable-frame-rate-limit'] }, strictReference: { cpu: 3, gpu: 0.05 },
    calibrationStart: { cpuMs: [3, 3.01, 3.02], gpuMs: [0.05, 0.05, 0.05] }, calibrationEnd: { cpuMs: [3, 3, 3], gpuMs: [0.05, 0.05, 0.05] },
    background: { loadavg: [1.5, 1.2, 1] }, machine: { foreignCpu: { cores: 0.1, top: [] }, idleGpuPercent: 3 },
    startedAt: '2026-12-14T20:00:00.000Z',
    infoAtStart: { backend: backendOf(engine), ...(engine.startsWith('zorza') && backendOf(engine) === 'webgl2' ? { glRenderer: HARDWARE_GL } : {}) },
    cpu: { engine: { mean: cost }, update: { mean: 0.01 } }, gpu: { busy: { p50: cost * 2 } },
    intervals: { msPerFrame: mode === 'capped' ? 16.667 : cost * 3, p99: mode === 'capped' ? 16.67 : cost * 5, dropped: 0 },
    ...extra,
  };
}

/** Nine repetitions of one scene and backend. `cost(engine, rep)` gives each launch's engine CPU. */
function nineReps(run: string, scene: string, backend: CrossBackend, cost: (engine: string, rep: number) => number): BatchRecords[] {
  return Array.from({ length: 9 }, (_, rep) => {
    const rows = batchRows(backend, rep);
    const records = (['capped', 'uncapped'] as const).flatMap(mode => rows.map(engine => launch(engine, scene, mode, cost(engine, rep))));
    return { id: parseBatchName(batchName(run, rep, backend, scene, 1))!, records };
  });
}

const params = (overrides: Partial<CrossParams> = {}): CrossParams => ({
  run: 'x', commit: '75dea9ac897b7306f982f4ee5e28b19e1aec0c75', scenes: ['static10k'], reps: 9, backends: ['webgpu'], extra: [], ...overrides,
});
function matchingImages(backend: CrossBackend) {
  return CROSS_ROWS[backend].competitors.filter(engine => !engine.includes(':')).map(engine => ({
    scene: 'static10k', backend, engine, matches: true, evidence: 'look-parity, frames 60/180/420',
  }));
}

/** A small alternating noise, the same for every Zorza control row. */
const noise = (rep: number): number => 1 + (rep % 2 ? 0.01 : -0.01);

test('rows rotate by repetition and batch names round-trip', () => {
  const rows = batchRows('webgpu', 0);
  assert.deepEqual(rows.slice(0, 5), ['null', 'zorza', 'zorza-aa1', 'zorza-aa2', 'zorza-aa3']);
  assert.equal(rows.length, 9);
  assert.deepEqual(batchRows('webgpu', 2), [...rows.slice(2), ...rows.slice(0, 2)]);
  assert.deepEqual(batchRows('webgl2', 0, ['playcanvas-webgpu:instancing=x', 'playcanvas-webgl:instancing=x']).slice(-1), ['playcanvas-webgl:instancing=x']);
  assert.equal(backendOf('zorza-aa1:backend=webgl2'), 'webgl2');
  assert.equal(backendOf('babylon-webgpu:snapshot=fast'), 'webgpu');
  const name = batchName('xc-75dea9ac', 4, 'webgl2', 'static10k:merge=0', 2);
  assert.equal(name, 'xc-75dea9ac--r4--webgl2--static10k_merge_0--p2');
  assert.deepEqual(parseBatchName(name), { name, run: 'xc-75dea9ac', rep: 4, backend: 'webgl2', slug: 'static10k_merge_0', part: 2 });
  assert.throws(() => batchName('a--b', 0, 'webgpu', 'static10k', 1));
});

test('the planner asks only for launches the protocol has not kept, and gives up on repeated failures', () => {
  const id = parseBatchName(batchName('x', 0, 'webgpu', 'static10k', 1))!;
  const rows = batchRows('webgpu', 0);
  const records = rows.flatMap(engine => [launch(engine, 'static10k', 'capped', 1), launch(engine, 'static10k', 'uncapped', 1)]);
  records.find(r => r.engine === 'three-webgpu' && r.mode === 'uncapped')!.dirty = ['other processes used 3 CPU cores'];
  records.find(r => r.engine === 'zorza-aa2' && r.mode === 'capped')!.superseded = true;
  const failed = { ok: false, error: 'blank frame\nstack' };
  Object.assign(records.find(r => r.engine === 'playcanvas-webgpu' && r.mode === 'capped')!, failed);
  const batches: BatchRecords[] = [{ id, records }];
  let plan = missingLaunches(batches, 0, 'static10k', 'webgpu');
  assert.deepEqual([plan.both, plan.capped, plan.uncapped], [[], ['zorza-aa2', 'playcanvas-webgpu'], ['three-webgpu']]);
  assert.deepEqual([plan.parts, plan.next], [1, 2]);
  // A batch that recorded nothing (it stopped before its first launch) does not count as an attempt.
  batches.push({ id: parseBatchName(batchName('x', 0, 'webgpu', 'static10k', 2))!, records: [] });
  batches.push({ id: parseBatchName(batchName('x', 0, 'webgpu', 'static10k', 3))!, records: [launch('playcanvas-webgpu', 'static10k', 'capped', 1, failed)] });
  plan = missingLaunches(batches, 0, 'static10k', 'webgpu');
  assert.deepEqual([plan.parts, plan.next], [2, 4]);
  assert.deepEqual(plan.capped, ['zorza-aa2']);
  assert.equal(plan.given.length, 1);
  assert.match(plan.given[0].reason, new RegExp(`^${MAX_FAILED} failed launches: blank frame$`));
  // Another scene's batches never fill this cell.
  assert.equal(missingLaunches(batches, 0, 'lights500', 'webgpu').both.length, rows.length);
  const status = runStatus(params({ reps: 1 }), batches);
  assert.equal(status.required, rows.length * 2);
  assert.equal(status.kept, rows.length * 2 - 3);
  assert.equal(status.missing.length, 3);
});

test('launches are refused for the harness verdict, a slow reference against the whole run, and a changed set-up', () => {
  const id = parseBatchName(batchName('x', 0, 'webgpu', 'static10k', 1))!;
  const second = parseBatchName(batchName('x', 1, 'webgpu', 'static10k', 1))!;
  const slow = { calibrationEnd: { cpuMs: [3.4, 3.4, 3.4], gpuMs: [0.05, 0.05, 0.05] } };
  const batches: BatchRecords[] = [
    { id, records: [launch('zorza', 'static10k', 'capped', 1), launch('zorza-aa1', 'static10k', 'capped', 1, { dirty: ['GPU 30 % busy before the launch'] })] },
    // This batch's own reference was slow, so tools/bench.ts kept the launch; the run's quieter reference refuses it.
    { id: second, records: [
      launch('zorza', 'static10k', 'capped', 1, { ...slow, strictReference: { cpu: 3.4, gpu: 0.05 } }),
      launch('three-webgpu', 'static10k', 'capped', 1, { engineHash: 'build-b' }),
      launch('babylon-webgpu', 'static10k', 'capped', 1, { chrome: { version: 'Chrome/158.0.8127.107', flags: [...FLAGS, '--use-gl=angle'] } }),
      launch('playcanvas-webgpu', 'static10k', 'capped', 1, { background: { loadavg: [30, 20, 10] } }),
      launch('zorza-aa2', 'static10k', 'uncapped', 1, { ok: false, error: 'device lost' }),
    ] },
  ];
  const notes = judgeLaunches(batches, { flagLoad: 12 });
  const reasons = (engine: string, rep: number): string[] => notes.find(n => n.engine === engine && n.rep === rep)!.refused;
  assert.deepEqual(reasons('zorza', 0), []);
  assert.deepEqual(reasons('zorza-aa1', 0), ['dirty: GPU 30 % busy before the launch']);
  assert.deepEqual(reasons('zorza', 1), ['CPU reference 13 % slower than the run\'s quiet reference']);
  assert.match(reasons('three-webgpu', 1)[0], /^build build-b is not the run's build-a$/);
  assert.deepEqual(reasons('babylon-webgpu', 1), ['browser flags differ from the backend\'s other launches in this mode']);
  assert.deepEqual(reasons('zorza-aa2', 1), ['failed: device lost']);
  assert.deepEqual(reasons('playcanvas-webgpu', 1), []);
  assert.equal(notes.find(n => n.engine === 'playcanvas-webgpu')!.highLoad, true);
  assert.equal(notes.find(n => n.engine === 'playcanvas-webgpu')!.load1, 30);
  assert.deepEqual(judgeLaunches(batches, { maxLoad: 12 }).find(n => n.engine === 'playcanvas-webgpu')!.refused, ['host load 30 above 12']);
  // Two kept launches of one row in one repetition leave the repetition without a pair, as in gate.ts.
  batches[0].records.push(launch('zorza', 'static10k', 'capped', 1.1));
  assert.deepEqual(judgeLaunches(batches).filter(n => n.engine === 'zorza' && n.rep === 0).map(n => n.refused), [
    ['more than one kept launch for this repetition'], ['more than one kept launch for this repetition'],
  ]);
});

test('nine clean pairs give ahead, behind and tie verdicts against a validated A/A margin', () => {
  const cost = (engine: string, rep: number): number => {
    if (engine.startsWith('zorza') || engine === 'null') return 0.1 * noise(rep);
    if (engine.startsWith('three-')) return 0.3; // three times Zorza's cost
    if (engine === 'babylon-webgpu') return 0.05; // half
    if (engine === 'playcanvas-webgpu') return 0.1 * (rep % 2 ? 0.99 : 1.01); // within noise
    return rep < 7 ? 0.08 : 0.2; // seven pairs below Zorza beyond the margin, two above
  };
  const result = analyse(params(), nineReps('x', 'static10k', 'webgpu', cost), { quality: matchingImages('webgpu') });
  const verdict = (metric: string, competitor: string) => result.comparisons.find(c => c.metric === metric && c.competitor === competitor)!;
  const control = result.controls.find(c => c.metric === 'engine-cpu')!;
  assert.equal(control.calibrated, 0.05);
  assert.equal(control.margin, 0.05);
  assert.equal(control.validation.verdict, 'tie');
  assert.equal(control.replay.verdict, 'tie');
  assert.equal(verdict('engine-cpu', 'three-webgpu').verdict, 'ahead');
  assert.equal(verdict('engine-cpu', 'three-webgpu').favourZorza, 9);
  assert.equal(verdict('engine-cpu', 'babylon-webgpu').verdict, 'behind');
  assert.equal(verdict('engine-cpu', 'babylon-webgpu').favourCompetitor, 9);
  assert.equal(verdict('engine-cpu', 'playcanvas-webgpu').verdict, 'tie within margin');
  assert.equal(verdict('engine-cpu', 'playcanvas-webgpu').note, null);
  const fast = verdict('engine-cpu', 'babylon-webgpu:snapshot=fast');
  assert.equal(fast.verdict, 'undecided');
  assert.match(fast.note!, /matching image quality is unverified/);
  assert.deepEqual([fast.favourZorza, fast.favourCompetitor, fast.pairs], [2, 7, 9]);
  // Every capped p99 is the 60 Hz interval and no frame dropped: equal pairs, a tie.
  assert.equal(verdict('frame-p99', 'three-webgpu').equal, 9);
  assert.equal(verdict('dropped', 'babylon-webgpu').verdict, 'tie within margin');
  assert.equal(verdict('gpu-busy', 'three-webgpu').verdict, 'ahead');
  assert.equal(result.launches.refused, 0);
  // The WebGL 2 rows have no GPU timer: no GPU busy comparison there.
  const glBatches = nineReps('x', 'static10k', 'webgl2', cost);
  const gl = analyse(params({ backends: ['webgl2'] }), glBatches, { renderers: PROBED, quality: matchingImages('webgl2') });
  assert.equal(gl.comparisons.some(c => c.metric === 'gpu-busy'), false);
  assert.equal(gl.comparisons.find(c => c.metric === 'engine-cpu' && c.competitor === 'three-webgl')!.verdict, 'ahead');
  // A competitor's WebGL launch counts only with a hardware renderer on record.
  const software = analyse(params({ backends: ['webgl2'] }), glBatches, { quality: matchingImages('webgl2'), renderers: { ...PROBED, 'three-webgl': 'ANGLE (Mesa, llvmpipe (LLVM 19.1.1 256 bits))' } });
  assert.equal(software.comparisons.find(c => c.metric === 'engine-cpu' && c.competitor === 'three-webgl')!.verdict, 'undecided');
  assert.match(software.notes.find(n => n.engine === 'three-webgl')!.refused[0], /^software WebGL \(ANGLE \(Mesa, llvmpipe/);
  const unverified = judgeLaunches(glBatches, { renderers: {} });
  assert.deepEqual(unverified.find(n => n.engine === 'babylon-webgl')!.refused, ['WebGL renderer not on record']);
  assert.deepEqual(unverified.find(n => n.engine === 'zorza-aa2:backend=webgl2')!.refused, []);
});

test('a missing pair or a failed A/A control leaves the comparison undecided, never tied', () => {
  const cost = (engine: string, rep: number): number => (engine === 'three-webgpu' ? 0.3 : 0.1 * noise(rep));
  const batches = nineReps('x', 'static10k', 'webgpu', cost);
  batches[4].records.find(r => r.engine === 'three-webgpu' && r.mode === 'capped')!.dirty = ['other processes used 4 CPU cores'];
  let comparison = analyse(params(), batches).comparisons.find(c => c.metric === 'engine-cpu' && c.competitor === 'three-webgpu')!;
  assert.equal(comparison.verdict, 'undecided');
  assert.equal(comparison.pairs, 8);
  assert.equal(comparison.ratios[4], null);
  assert.equal(comparison.note, '8 of 9 clean pairs');
  // C and D disagree by a fifth in every repetition: their median leaves the band, so no margin is validated.
  const split = nineReps('x', 'static10k', 'webgpu', (engine, rep) => (engine === 'zorza-aa3' ? 0.12 : cost(engine, rep)));
  const result = analyse(params(), split);
  const control = result.controls.find(c => c.metric === 'engine-cpu')!;
  assert.equal(control.calibrated, 0.05);
  assert.equal(control.validation.verdict, 'win');
  assert.equal(control.margin, null);
  comparison = result.comparisons.find(c => c.metric === 'engine-cpu' && c.competitor === 'three-webgpu')!;
  assert.equal(comparison.verdict, 'undecided');
  assert.equal(comparison.note, 'the A/A controls did not validate a margin');
  assert.equal(comparison.favourZorza, 9);
});

test('verdict names follow gate.ts', () => {
  assert.deepEqual(verdictOf(judgePairedRatios(Array(9).fill(1.2), 0.05, 9), 0.05, 9), { verdict: 'ahead', note: null });
  const short = judgePairedRatios([1.2, 1.2, 1.2, 1.2, 1.2, 1.2, 1.2, 0.9, 0.9], 0.05, 9);
  assert.deepEqual(verdictOf(short, 0.05, 9), { verdict: 'tie within margin', note: 'median favours Zorza beyond the margin, in 7 of 9 pairs' });
  assert.equal(CROSS_ROWS.webgl2.controls.a, 'zorza-webgl2');
});

test('the command line plans, reports status and writes the analysis from a run directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cross-engine-'));
  try {
    const state = join(dir, 'state'), runs = join(dir, 'runs');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'params.json'), JSON.stringify(params({ run: 'cli' })));
    for (const batch of nineReps('cli', 'static10k', 'webgpu', engine => (engine === 'three-webgpu' ? 0.3 : 0.1))) {
      mkdirSync(join(runs, batch.id.name, 'render', 'raw'), { recursive: true });
      writeFileSync(join(runs, batch.id.name, 'render', 'raw', 'runs.json'), JSON.stringify(batch.records));
      writeFileSync(join(runs, batch.id.name, 'commit'), params().commit + '\n');
    }
    const tool = fileURLToPath(new URL('../../tools/bench/cross-engine.ts', import.meta.url));
    const run = (...args: string[]) => spawnSync(process.execPath, [tool, ...args, '--state', state, '--runs', runs], { encoding: 'utf8' });
    assert.equal(run('missing', '--rep', '3', '--scene', 'static10k', '--backend', 'webgpu').stdout, 'parts 1 2\n');
    assert.equal(run('missing', '--rep', '3', '--scene', 'static10k', '--backend', 'webgl2').stdout.split('\n')[1].split(' ')[0], 'both');
    assert.equal(run('status').stdout.split('\n')[0], '162/162 launches kept, 0 given up, 0 missing');
    const diagnostic = run('analyse', '--json', join(dir, 'diagnostic.json'));
    assert.equal(diagnostic.status, 0, diagnostic.stderr);
    const rows = JSON.parse(readFileSync(join(dir, 'diagnostic.json'), 'utf8')).comparisons;
    assert.ok(rows.some((c: { protocol: string }) => c.protocol === 'win'));
    assert.ok(rows.every((c: { verdict: string }) => c.verdict === 'undecided'));
    const images = (commit: string) => writeFileSync(join(state, 'quality.json'), JSON.stringify({ commit, rows: matchingImages('webgpu') }));
    images('wrong-commit');
    assert.match(run('analyse').stderr, /must name the measured commit/);
    images(params().commit);
    const analysed = run('analyse', '--json', join(dir, 'out.json'), '--markdown', join(dir, 'out.md'));
    assert.equal(analysed.status, 0, analysed.stderr);
    const json = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
    assert.equal(json.comparisons.find((c: { metric: string; competitor: string }) => c.metric === 'engine-cpu' && c.competitor === 'three-webgpu').verdict, 'ahead');
    const markdown = readFileSync(join(dir, 'out.md'), 'utf8');
    assert.match(markdown, /\| static10k \| three\.js \| 0\.1 \| 0\.3 \| 3× \| 9 \/ 0 \/ 0 of 9 \| 5\.0 % \| ahead \|/);
    assert.match(markdown, /## Comparisons behind, tied or undecided\n\n- WebGPU static10k, engine cpu, capped against Babylon\.js: \*\*tie within margin\*\*/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('software, masked and absent renderer labels cannot qualify a WebGL pair', () => {
  for (const gl of ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)', 'Microsoft Basic Render Driver', 'lavapipe']) {
    assert.match(glRendererProblem(gl)!, /^software WebGL/);
  }
  for (const gl of ['WebKit WebGL', 'ANGLE', '', null]) assert.equal(glRendererProblem(gl), 'WebGL renderer not on record');
  assert.equal(glRendererProblem(HARDWARE_GL), null);
});

test('a timing win needs matching images for this scene, backend and engine, including stock rows', () => {
  for (const backend of ['webgl2', 'webgpu'] as const) {
    const engine = CROSS_ROWS[backend].competitors[0];
    const batches = nineReps('x', 'static10k', backend, row => row === engine ? 0.3 : 0.1);
    const row = { scene: 'static10k', backend, engine, matches: true, evidence: 'look-parity, frames 60/180/420' };
    const analyseRow = (quality: typeof row[]) => analyse(params({ backends: [backend] }), batches, { renderers: PROBED, quality })
      .comparisons.find(c => c.metric === 'engine-cpu' && c.competitor === engine)!;
    for (const quality of [[], [{ ...row, engine: 'unrelated' }], [{ ...row, scene: 'instances100k' }],
      [{ ...row, backend: backend === 'webgpu' ? 'webgl2' as const : 'webgpu' as const }]]) {
      const result = analyseRow(quality);
      assert.equal(result.protocol, 'win');
      assert.equal(result.verdict, 'undecided');
      assert.match(result.note!, /matching image quality is unverified/);
    }
    assert.equal(analyseRow([row]).verdict, 'ahead');
    assert.equal(analyseRow([row, { ...row, matches: false }]).verdict, 'undecided');
  }
});

test('a clean paired timing stays diagnostic when image quality differs', () => {
  const col = { scene: 'static10k', backend: 'webgpu' as const, engine: 'three-webgpu', matches: false, evidence: 'frame 180' };
  const batches = nineReps('x', col.scene, col.backend, engine => engine === col.engine ? 0.3 : 0.1);
  const comparison = analyse(params(), batches, { quality: [col] }).comparisons.find(c => c.metric === 'engine-cpu' && c.competitor === col.engine)!;
  assert.equal(comparison.pairs, 9);
  assert.equal(comparison.verdict, 'undecided');
  assert.match(comparison.note!, /image quality differs.*frame 180/);
});

test('a different commit and a truncated batch never count as completed launches on resume', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cross-resume-'));
  try {
    for (let part = 1; part <= 4; part++) {
      const batch = join(dir, batchName('x', 0, 'webgpu', 'static10k', part));
      mkdirSync(join(batch, 'render', 'raw'), { recursive: true });
      const row = launch('three-webgpu', 'static10k', 'capped', 0.1);
      if (part !== 3) writeFileSync(join(batch, 'commit'), part === 1 ? 'older' : 'current');
      writeFileSync(join(batch, 'render', 'raw', 'runs.json'), part === 4 ? '[{' : JSON.stringify([row]));
    }
    const batches = readBatches(dir, 'x', 'current');
    assert.deepEqual(batches.map(row => row.records.length), [0, 1, 0, 0]);
    const resume = missingLaunches(batches, 0, 'static10k', 'webgpu');
    assert.deepEqual([resume.parts, resume.next], [1, 5]);
    assert.ok(resume.uncapped.includes('three-webgpu'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the h3 profile requires the actual Vulkan renderer on every launch, even after a working probe', () => {
  const config = params({ backends: ['webgl2'], webglProfile: 'h3' });
  const batches = nineReps('x', 'static10k', 'webgl2', engine => engine === 'three-webgl' ? 0.3 : 0.1);
  for (const b of batches) for (const row of b.records) row.infoAtStart.glRenderer = HARDWARE_GL;
  assert.equal(runStatus(config, batches).kept, 126);
  assert.equal(analyse(config, batches).launches.kept, 126);
  const rows = batches[0].records;
  const renderer = (engine: string, value: string | null) => {
    rows.find(r => r.engine === engine && r.mode === 'capped')!.infoAtStart.glRenderer = value;
  };
  renderer('three-webgl', null);
  renderer('playcanvas-webgl', 'ANGLE (Mesa, llvmpipe)');
  renderer('zorza-aa2:backend=webgl2', 'ANGLE (AMD, R9700, OpenGL)');
  renderer('babylon-webgl', 'ANGLE (AMD, Vulkan RADV, GFX1100)');
  assert.equal(runStatus(config, batches).kept, 122);
  const report = analyse(config, batches, { renderers: PROBED });
  assert.equal(report.launches.kept, 122);
  assert.match(report.notes.find(n => n.engine === 'three-webgl')!.refused.join(), /not on record/);
  assert.match(report.notes.find(n => n.engine === 'playcanvas-webgl')!.refused.join(), /software WebGL/);
  assert.equal(report.comparisons.find(c => c.competitor === 'three-webgl' && c.metric === 'engine-cpu')!.verdict, 'undecided');
  assert.equal(glRendererProblem('ANGLE (Apple, Metal)', 'hardware'), null);
});
