// The cross-engine runner and analysis as the release qualification uses them: Zorza against an older checkout at
// another resolution, cold loads, state outside a cleaned clone, a deadline per part and a reused WebGL probe.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyse, batchName, batchRows, missingLaunches, modesOf, parseBatchName, runStatus,
  type BatchRecords, type CrossBackend, type CrossParams, type LaunchRecord, type RowLayout,
} from '../../tools/bench/cross-engine.ts';

const runner = fileURLToPath(new URL('../../tools/bench/cross-engine.sh', import.meta.url));
const sha = '2'.repeat(40);
const HARDWARE_GL = 'ANGLE (AMD, Vulkan 1.4.318 (AMD Radeon AI Pro R9700 (RADV GFX1201)), radv)';

const VERSIONS: RowLayout = {
  webgpu: { controls: { a: 'zorza', b: 'zorza-aa1', c: 'zorza-aa2', d: 'zorza-aa3' }, competitors: ['v071'], floor: ['null'] },
  webgl2: {
    controls: { a: 'zorza-webgl2', b: 'zorza-aa1:backend=webgl2', c: 'zorza-aa2:backend=webgl2', d: 'zorza-aa3:backend=webgl2' },
    competitors: ['v071:backend=webgl2'], floor: [],
  },
};
// tools/bench.ts loads cold scenes with rows that carry no parameter, or a named checkout's backend.
const COLD: RowLayout = {
  webgpu: { controls: { a: 'zorza', b: 'aab', c: 'aac', d: 'aad' }, competitors: ['v071'], floor: [] },
  webgl2: { controls: { a: 'zorza-webgl2', b: 'aab:backend=webgl2', c: 'aac:backend=webgl2', d: 'aad:backend=webgl2' },
    competitors: ['v071:backend=webgl2'], floor: [] },
};

test('rows, modes and the missing plan follow the run layout', () => {
  assert.deepEqual(batchRows('webgpu', 0, [], VERSIONS), ['null', 'zorza', 'zorza-aa1', 'zorza-aa2', 'zorza-aa3', 'v071']);
  assert.deepEqual(batchRows('webgpu', 1, [], VERSIONS).slice(-1), ['null']);
  assert.deepEqual(modesOf('load'), ['cold']);
  assert.deepEqual(modesOf('static10k:merge=0'), ['capped', 'uncapped']);
  const plan = missingLaunches([], 0, 'load', 'webgl2', [], 'h3', COLD);
  assert.deepEqual(plan.cold, batchRows('webgl2', 0, [], COLD));
  assert.deepEqual([plan.both, plan.capped, plan.uncapped], [[], [], []]);
  const kept = plan.cold.map(engine => coldRecord(engine, 'webgl2', 0, 900));
  const id = parseBatchName(batchName('cold', 0, 'webgl2', 'load', 1))!;
  assert.deepEqual(missingLaunches([{ id, records: kept }], 0, 'load', 'webgl2', [], 'h3', COLD).cold, []);
  const params: CrossParams = { run: 'cold', commit: sha, scenes: ['load'], reps: 1, backends: ['webgl2'], extra: [], webglProfile: 'h3', rows: COLD };
  assert.deepEqual(runStatus(params, [{ id, records: kept }]), { required: 5, kept: 5, given: 0, missing: [] });
});

function frameRecord(engine: string, backend: CrossBackend, mode: 'capped' | 'uncapped', cost: number, size: [number, number]): LaunchRecord {
  return {
    engine, scene: 'static10k', width: size[0], height: size[1], mode, rep: 0, ok: true, dirty: [],
    engineHash: engine.startsWith('v071') ? 'build-071' : 'build-072', ...(engine.startsWith('v071') ? { engineTree: 'v071' } : {}),
    chrome: { version: 'Chrome/158.0.8127.107', flags: [`--window-size=${size[0]},${size[1]}`, '--use-angle=vulkan', ...(mode === 'uncapped' ? ['--disable-gpu-vsync'] : [])] },
    strictReference: { cpu: 3, gpu: 0.05 }, calibrationStart: { cpuMs: [3], gpuMs: [0.05] }, calibrationEnd: { cpuMs: [3], gpuMs: [0.05] },
    background: { loadavg: [0.5, 0.5, 0.5] }, startedAt: '2026-12-17T01:00:00.000Z',
    infoAtStart: { backend, ...(backend === 'webgl2' ? { glRenderer: HARDWARE_GL } : {}) },
    cpu: { engine: { mean: cost }, update: { mean: 0.01 } }, gpu: { busy: { p50: cost } },
    intervals: { msPerFrame: mode === 'capped' ? 16.667 : cost, p99: mode === 'capped' ? 16.7 : cost, dropped: 0 },
  };
}

function coldRecord(engine: string, backend: CrossBackend, rep: number, firstFrameMs: number): LaunchRecord {
  return {
    engine, scene: 'load', width: 1920, height: 1080, rep: 0, ok: true, dirty: [], firstFrameMs,
    engineHash: engine.startsWith('v071') ? 'build-071' : 'build-072', ...(engine.startsWith('v071') ? { engineTree: 'v071' } : {}),
    chrome: { version: 'Chrome/158.0.8127.107', flags: ['--window-size=1920,1080', '--use-angle=vulkan'] },
    strictReference: { cpu: 3, gpu: null }, background: { loadavg: [0.5, 0.5, 0.5] }, startedAt: `2026-12-17T01:0${rep}:00.000Z`,
    infoAtStart: { backend, ...(backend === 'webgl2' ? { glRenderer: HARDWARE_GL } : {}) },
  };
}

test('an older checkout is judged at 2560×1664 with its own build, against validated A/A margins', () => {
  const size: [number, number] = [2560, 1664];
  const batches: BatchRecords[] = Array.from({ length: 9 }, (_, rep) => ({
    id: parseBatchName(batchName('v071-2560', rep, 'webgpu', 'static10k', 1))!,
    records: batchRows('webgpu', rep, [], VERSIONS).flatMap(engine => (['capped', 'uncapped'] as const).map(mode =>
      frameRecord(engine, 'webgpu', mode, engine === 'v071' ? 1.3 : engine === 'null' ? 0.01 : 1 + (rep % 3) * 0.001, size))),
  }));
  const params: CrossParams = { run: 'v071-2560', commit: sha, scenes: ['static10k'], reps: 9, backends: ['webgpu'], extra: [], rows: VERSIONS, res: '2560x1664' };
  const result = analyse(params, batches, { quality: [{ scene: 'static10k', backend: 'webgpu', engine: 'v071', matches: true, evidence: 'look parity' }] });
  assert.equal(result.launches.refused, 0, JSON.stringify(result.notes.filter(n => n.refused.length).slice(0, 2)));
  const cpu = result.comparisons.find(c => c.metric === 'engine-cpu' && c.competitor === 'v071')!;
  assert.equal(cpu.verdict, 'ahead');
  assert.equal(result.comparisons.filter(c => c.competitor !== 'v071').length, 0);
  // The same records at the standard size are refused: a run keeps one resolution.
  const standard = analyse({ ...params, res: undefined }, batches);
  assert.equal(standard.launches.kept, 0);
  assert.ok(standard.notes[0].refused.some(r => r.includes('1920×1080')));
  // A row that changes build within the run is refused, whichever checkout it comes from.
  const mixed = batches.map((b, i) => (i ? b : { ...b, records: b.records.map(r => (r.engine === 'v071' ? { ...r, engineHash: 'other' } : r)) }));
  assert.ok(analyse(params, mixed).notes.some(n => n.engine === 'v071' && n.refused.some(r => r.startsWith('build other'))));
});

test('cold loads pair one launch per row and repetition on the first frame', () => {
  const batches: BatchRecords[] = Array.from({ length: 9 }, (_, rep) => ({
    id: parseBatchName(batchName('cold', rep, 'webgl2', 'load', 1))!,
    records: batchRows('webgl2', rep, [], COLD).map(engine => coldRecord(engine, 'webgl2', rep, engine.startsWith('v071') ? 1200 : 1000 + rep)),
  }));
  const params: CrossParams = { run: 'cold', commit: sha, scenes: ['load'], reps: 9, backends: ['webgl2'], extra: [], webglProfile: 'h3', rows: COLD };
  const result = analyse(params, batches, { quality: [{ scene: 'load', backend: 'webgl2', engine: 'v071:backend=webgl2', matches: true, evidence: 'first frame' }] });
  assert.equal(result.launches.refused, 0, JSON.stringify(result.notes.find(n => n.refused.length)));
  assert.deepEqual(result.controls.map(c => c.metric), ['first-frame']);
  assert.notEqual(result.controls[0].margin, null);
  const [comparison] = result.comparisons;
  assert.equal(comparison.metric, 'first-frame');
  assert.equal(comparison.verdict, 'ahead');
  assert.equal(comparison.pairs, 9);
});

// The real runner with host tools and Chrome replaced, as in cross-engine-runner.test.ts.
function host(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bench-qualify-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const clone = join(root, 'clone'), stateRoot = join(root, 'state');
  const dependencies: Record<string, string> = {};
  for (const name of ['three', '@babylonjs/core', '@babylonjs/loaders', 'playcanvas', 'esbuild']) {
    dependencies[name] = '1.0.0';
    const dir = join(clone, 'bench/.vendor/node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: dependencies[name] }));
  }
  writeFileSync(join(clone, 'bench/vendor-package.json'), JSON.stringify({ dependencies }));
  const setup = join(root, 'env.sh');
  writeFileSync(setup, `
CHROME_FLAGS=--use-angle=vulkan
git() { case "$1" in rev-parse) echo "${sha}" ;; status|cat-file) ;; *) return 1 ;; esac; }
flock() { if [ "$1" != -n ]; then shift; "$@"; fi; }
date() { echo 1000; }
sha256sum() { :; }
google-chrome-stable() { echo mock; }
pgrep() { return 1; }
pkill() { return 1; }
stat() { echo 0; }
node() {
  if [ "$1" = --input-type=module ]; then echo quiet
  elif [ "$1" = tools/bench.ts ]; then echo "$*" >> ${JSON.stringify(join(root, 'calls'))}
  else command node "$@"; fi
}
timeout() {
  echo "$*" >> ${JSON.stringify(join(root, 'calls'))}
  case " $* " in
    *" --probe "*) echo "bench: WebGL renderer: ${HARDWARE_GL}"; return 0 ;;
  esac
  while [ "$1" != --out ]; do shift; done
  mkdir -p "bench/.runs/$2/render/raw"
  echo "$RAW" > "bench/.runs/$2/render/raw/runs.json"
  return 0
}
`);
  const rowsFile = join(root, 'rows.json');
  return {
    root, rowsFile, state: (name: string) => join(stateRoot, 'runs', name),
    calls: () => (existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') : []),
    run: (args: string[], env: Record<string, string>) => spawnSync(runner, args, {
      cwd: clone, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, XC_HOME: root, XC_CLONE: clone, XC_ENV: setup, XC_TMP: join(root, 'tmp'), XC_STATE: stateRoot, ...env },
    }),
  };
}

test('a version run keeps its state outside the clone, builds the checkouts and passes resolution and rows', { skip: process.platform === 'win32' }, t => {
  const h = host(t);
  writeFileSync(h.rowsFile, JSON.stringify(VERSIONS));
  const rows = batchRows('webgpu', 0, [], VERSIONS);
  const raw = rows.flatMap(engine => ['capped', 'uncapped'].map(mode => ({ engine, mode, scene: 'static10k', ok: true, dirty: [] })));
  const env = { RAW: JSON.stringify(raw), XC_RES: '2560x1664', XC_ROWS_FILE: h.rowsFile, XC_TREES: 'v071=/checkouts/v071' };
  const args = ['run', '--name', 'v071-2560', '--commit', sha, '--backends', 'webgpu', '--reps', '1', '--scenes', 'static10k'];
  const first = h.run(args, env);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.match(readFileSync(join(h.state('v071-2560'), 'DONE'), 'utf8'), /status: complete/);
  const params = JSON.parse(readFileSync(join(h.state('v071-2560'), 'params.json'), 'utf8'));
  assert.deepEqual([params.res, params.rows, params.trees], ['2560x1664', VERSIONS, ['v071=/checkouts/v071']]);
  const [build, batch] = h.calls();
  assert.match(build, /--build-only --zorza-tree v071=\/checkouts\/v071$/);
  assert.match(batch, new RegExp(`--engines ${rows.join(',')} --res 2560x1664 .* --zorza-tree v071=/checkouts/v071`));
  assert.equal(readFileSync(join(h.root, 'state/built-commit'), 'utf8').trim(), `${sha} v071=/checkouts/v071`);
  // Other trees are another build and another run.
  const moved = h.run(args, { ...env, XC_TREES: 'v071=/elsewhere' });
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /other parameters/);
});

test('a deadline ends a part before a batch that would not fit, and the same command resumes', { skip: process.platform === 'win32' }, t => {
  const h = host(t);
  const rows = batchRows('webgpu', 0);
  const raw = rows.flatMap(engine => ['capped', 'uncapped'].map(mode => ({ engine, mode, scene: 'static10k', ok: true, dirty: [] })));
  const args = ['run', '--name', 'parts', '--commit', sha, '--backends', 'webgpu', '--reps', '1', '--scenes', 'static10k'];
  const stopped = h.run(args, { RAW: JSON.stringify(raw), XC_DEADLINE: '1500', XC_BATCH_ESTIMATE: '600' });
  assert.equal(stopped.status, 0, stopped.stderr + stopped.stdout);
  assert.match(readFileSync(join(h.state('parts'), 'DONE'), 'utf8'), /status: stopped/);
  assert.equal(h.calls().filter(c => c.includes('--engines')).length, 0);
  const resumed = h.run(args, { RAW: JSON.stringify(raw), XC_DEADLINE: '1700', XC_BATCH_ESTIMATE: '600' });
  assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
  assert.match(readFileSync(join(h.state('parts'), 'DONE'), 'utf8'), /status: complete/);
  assert.equal(h.calls().filter(c => c.includes('--engines')).length, 1);
});

test('cold rows run one launch each, and a probed run skips the probe on its parts', { skip: process.platform === 'win32' }, t => {
  const h = host(t);
  writeFileSync(h.rowsFile, JSON.stringify(COLD));
  const rows = batchRows('webgl2', 0, [], COLD);
  const raw = rows.map(engine => ({ engine, scene: 'load', ok: true, dirty: [], infoAtStart: { glRenderer: HARDWARE_GL } }));
  const env = { RAW: JSON.stringify(raw), XC_ROWS_FILE: h.rowsFile, XC_GL_PROFILE: 'h3', XC_TREES: 'aab=/c aac=/c aad=/c v071=/o' };
  const probe = h.run(['probe', '--name', 'cold', '--commit', sha, '--backends', 'webgl2', '--reps', '1', '--scenes', 'load'], env);
  assert.equal(probe.status, 0, probe.stderr + probe.stdout);
  assert.equal(h.calls().filter(c => c.includes('--probe')).length, rows.length);
  assert.ok(existsSync(join(h.state('cold'), 'probed')));
  const part = h.run(['run', '--name', 'cold', '--commit', sha, '--backends', 'webgl2', '--reps', '1', '--scenes', 'load'], { ...env, XC_REPROBE: '0' });
  assert.equal(part.status, 0, part.stderr + part.stdout);
  assert.equal(h.calls().filter(c => c.includes('--probe')).length, rows.length, 'no second probe');
  const batches = h.calls().filter(c => c.includes('--engines'));
  assert.equal(batches.length, 1);
  assert.match(batches[0], /--load-reps 1/);
  assert.doesNotMatch(batches[0], /--capped-only|--uncapped-only/);
  assert.match(readFileSync(join(h.state('cold'), 'DONE'), 'utf8'), /status: complete/);
});

test('a run of uncapped launches alone plans and judges only the uncapped metrics', () => {
  const plan = missingLaunches([], 0, 'static10k', 'webgpu', [], undefined, VERSIONS, ['uncapped']);
  assert.deepEqual([plan.both, plan.capped, plan.uncapped], [[], [], batchRows('webgpu', 0, [], VERSIONS)]);
  const size: [number, number] = [2560, 1664];
  const batches: BatchRecords[] = Array.from({ length: 9 }, (_, rep) => ({
    id: parseBatchName(batchName('v071-2560u', rep, 'webgpu', 'static10k', 1))!,
    records: batchRows('webgpu', rep, [], VERSIONS).map(engine => frameRecord(engine, 'webgpu', 'uncapped', engine === 'v071' ? 0.8 : 1, size)),
  }));
  const params: CrossParams = { run: 'v071-2560u', commit: sha, scenes: ['static10k'], reps: 9, backends: ['webgpu'], extra: [],
    rows: VERSIONS, res: '2560x1664', modes: ['uncapped'] };
  assert.deepEqual(runStatus(params, batches), { required: 54, kept: 54, given: 0, missing: [] });
  const result = analyse(params, batches, { quality: [{ scene: 'static10k', backend: 'webgpu', engine: 'v071', matches: true, evidence: 'look parity' }] });
  assert.deepEqual(result.controls.map(c => c.metric), ['gpu-busy', 'frame-time']);
  assert.deepEqual(result.comparisons.map(c => c.verdict), ['behind', 'behind']);
});
