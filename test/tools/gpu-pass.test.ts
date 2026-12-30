import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BROWSER_DID_NOT_START } from '../../tools/cdp.ts';
import { chromeReadbackStatus, outcomeOf } from '../../tools/gpu-pass.ts';
import { GPU_CASES, planGpuPass } from '../../tools/gpu-pass-cases.ts';

test('GPU case ids are unique and refer to existing pages and typed prepare scripts', () => {
  const keys = new Set<string>();
  for (const entry of GPU_CASES) {
    assert.match(entry.id, /^[\w-]+$/);
    assert.ok(!keys.has(entry.id), entry.id);
    assert.ok(existsSync(new URL(`../../${entry.page}`, import.meta.url)), entry.page);
    keys.add(entry.id);
    if (entry.prepare) {
      assert.match(entry.prepare[0], /^bench\/gen\/[\w-]+\.ts$/);
      assert.ok(existsSync(new URL(`../../${entry.prepare[0]}`, import.meta.url)), entry.prepare[0]);
    }
  }
  assert.throws(() => planGpuPass(['missing']), /Unknown GPU case/);
  assert.throws(() => planGpuPass(['viewer'], true), /No GPU cases/);
});

test('an exact GPU case id does not also select an unrelated page with the same name', () => {
  const pages = (id: string) => planGpuPass([id]).map(run => run.page);
  assert.deepEqual(pages('devtools-check'), Array(2).fill('examples/profiler-check/devtools.html'));
  assert.deepEqual(pages('shader-replay'), Array(2).fill('examples/devtools-check/index.html'));
});

test('release coverage fixes backend choices and independently schedules exercised feature variants', () => {
  const plan = planGpuPass();
  const actual = (id: string) => plan.filter(run => run.id === id).map(run => [run.backend, run.params]);
  const both = (id: string, params = '') => assert.deepEqual(actual(id),
    ['webgpu', 'webgl2'].map(backend => [backend, params + (params ? '&' : '') + 'backend=' + backend]), id);
  for (const flag of ['shadow', 'locals', 'glass', 'fade', 'thin', 'churn', 'taa']) both('volume-' + flag, flag + '=1');
  assert.deepEqual(actual('volume-sdr'), [['webgl2', 'sdr=1&backend=webgl2']]);
  assert.deepEqual(actual('startup-probe-check'), [['webgpu', 'backend=webgpu']]);
  assert.deepEqual(actual('post-check'), [['auto', '']]);
  both('safe-area-check');
  both('canvas-size-check');
  both('labels-check');
  both('screen-stack-check');
  both('stretch-hook-check');
  both('parallax-check');
  both('tessellation-check');
  both('refraction-check');
  both('volume-light-check');
  both('weather-check');
  both('water-check');
  both('confluence-check');
  both('cluster-gi-check');
  both('cluster-stream-check');
  both('frame-debugger-check');
  both('diagnostic-views-check');
  both('flight-temporal', 'native=1&width=1920');
  both('flight-panel', 'panel=1');
  both('devtools-check', 'overhead=0');
  both('shader-replay');
  both('2d-target-loss', 'loss=1');
  both('2d-target-churn', 'churn=1');
  both('2d-target-layers', 'layers=1');
  both('2d-hook-disabled', 'disabled=1');
  both('2d-worlds-seams', 'fixture=1');
  both('2d-worlds-artillery', 'world=artillery&exercise=1');
  both('weather-map-orthographic', 'exercise=1&projection=orthographic');
  both('gi-room', 'mode=gi');
  both('gi-crossing');
  both('gi-worker-check');
  both('authored-scene-check');
  both('variants-check');
  both('gi-response');
  assert.deepEqual(actual('gi-receiver-limited'), [['webgl2', 'limited=1&backend=webgl2']]);
  assert.equal(planGpuPass(['volume-check']).length, 17);
  assert.equal(planGpuPass(['volume-shadow']).length, 2);
  assert.equal(planGpuPass(['rooms-check'])[0].prepare?.[0], 'bench/gen/rooms-check.ts');
  assert.ok(plan.every(run => Number.isSafeInteger(run.timeout) && run.timeout > 0));
});

test('the worker examples use origin mode, and the two-room game plain mode, where its canvas may take DOM focus', () => {
  const cases = planGpuPass().filter(run => run.mode !== undefined);
  assert.deepEqual(cases.map(({ id, backend, mode }) => [id, backend, mode]), [
    ['fetch-pack-check', 'auto', 'origin'],
    ['pack-worker-check-origin', 'auto', 'origin'],
    ['gi-worker-check', 'webgpu', 'origin'],
    ['gi-worker-check', 'webgl2', 'origin'],
    ['gpu-rays-check', 'webgpu', 'origin'],
    ['gpu-rays-check', 'webgl2', 'origin'],
    ['gi-path-check', 'webgpu', 'origin'],
    ['gi-path-check', 'webgl2', 'origin'],
    ['gi-bake-check', 'webgpu', 'origin'],
    ['gi-bake-check', 'webgl2', 'origin'],
    ['gi-probe-check', 'webgpu', 'origin'],
    ['gi-probe-check', 'webgl2', 'origin'],
    ['authored-scene-check', 'webgpu', 'origin'],
    ['authored-scene-check', 'webgl2', 'origin'],
    ['two-rooms-check', 'webgpu', 'plain'],
    ['two-rooms-check', 'webgl2', 'plain'],
  ]);
  // Asking for the page runs it in both frames.
  assert.deepEqual(planGpuPass(['pack-worker-check']).map(({ page, mode }) => [page, mode]), [
    ['examples/pack-worker-check/index.html', undefined], ['examples/pack-worker-check/index.html', 'origin'],
  ]);
  const dryRun = (mode?: string): string[] => execFileSync(process.execPath, [
    'tools/gpu-pass.ts', '--dry-run', '--only', 'gi-worker-check,gi-receiver',
    ...(mode ? ['--mode', mode] : []),
  ], { cwd: new URL('../../', import.meta.url), encoding: 'utf8' }).trim().split('\n');
  for (const [defaultMode, lines] of [['opaque', dryRun()], ['plain', dryRun('plain')]] as const) {
    for (const backend of ['webgpu', 'webgl2']) {
      assert.ok(lines.some(line => line.startsWith(`gi-worker-check examples/gi-worker-check/index.html ${backend} `)
        && line.endsWith(' mode origin')));
      assert.ok(lines.some(line => line.startsWith(`gi-receiver bench/gi/receiver/index.html ${backend} `)
        && line.endsWith(` mode ${defaultMode}`)));
    }
  }
});

test('portable browser smoke requires both backends across 2D and 3D feature checks', () => {
  const plan = planGpuPass(undefined, true);
  assert.deepEqual([...new Set(plan.map(run => run.id))], [
    '2d-check', '2d-shape-check', '2d-data-check', '2d-hook-check', '2d-image-check', 'safe-area-check', 'volume-check', 'gi-receiver',
  ]);
  assert.equal(plan.filter(run => run.backend === 'webgpu').length, 8);
  assert.equal(plan.filter(run => run.backend === 'webgl2').length, 8);
});

test('a successful report still fails when the process failed or a different backend started', () => {
  const temp = mkdtempSync(join(tmpdir(), 'zorza-gpu-report-'));
  try {
    const path = join(temp, 'report.json'), [run] = planGpuPass(['2d-shape-check']);
    writeFileSync(path, JSON.stringify({ ok: true, stats: { backend: 'webgl2' } }));
    assert.match(outcomeOf(run, path, 0).error, /requested webgpu, started webgl2/);
    assert.equal(outcomeOf(run, path, 0).ok, false);
    writeFileSync(path, JSON.stringify({ ok: true, backend: { selected: 'webgpu' } }));
    assert.equal(outcomeOf(run, path, 1).ok, false);
    assert.equal(outcomeOf(run, path, 0).ok, true);
    assert.equal(outcomeOf(run, path + '.missing', 0).ok, false);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('a Chrome that did not start is its own outcome, not a failed check, and its start time is kept', () => {
  const temp = mkdtempSync(join(tmpdir(), 'zorza-gpu-report-'));
  try {
    const path = join(temp, 'report.json'), [run] = planGpuPass(['2d-shape-check']);
    writeFileSync(path, JSON.stringify({ ok: false, error: 'Chrome did not start: no DevToolsActivePort\nstderr', chromeStart: { ok: false } }));
    const notStarted = outcomeOf(run, path, BROWSER_DID_NOT_START);
    assert.equal(notStarted.ok, false);
    assert.equal(notStarted.startFailed, true);
    assert.equal(notStarted.error, 'Chrome did not start: no DevToolsActivePort');
    // A shot killed before it wrote a report still says what its exit status means.
    assert.equal(outcomeOf(run, path + '.missing', BROWSER_DID_NOT_START).startFailed, true);
    assert.equal(outcomeOf(run, path + '.missing', 1).startFailed, false);
    writeFileSync(path, JSON.stringify({ ok: true, backend: { selected: 'webgpu' }, chrome: { start: { ms: 1234, attempts: [{ ok: false }, { ok: true }] } } }));
    assert.deepEqual(outcomeOf(run, path, 0).chromeStart, { ms: 1234, attempts: 2 });
    assert.equal(outcomeOf(run, path, 0).startFailed, false);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('Firefox waits for a verified fixture backend and rejects page errors', async () => {
  const { checkedFirefoxFrame } = await import('../../tools/firefox-smoke.ts');
  assert.equal(checkedFirefoxFrame(null, 'webgpu'), undefined);
  assert.equal(checkedFirefoxFrame({ ready: false }, 'webgpu'), undefined);
  assert.throws(() => checkedFirefoxFrame({ ready: true, backend: 'webgl2', frame: 2 }, 'webgpu'), /requested webgpu, started webgl2/);
  assert.throws(() => checkedFirefoxFrame({ ready: false, error: 'Compile failed' }, 'webgl2'), /Compile failed/);
  assert.throws(() => checkedFirefoxFrame({ ready: true, backend: 'webgl2' }, 'webgl2'), /did not report a frame/);
  assert.equal(checkedFirefoxFrame({ ready: true, backend: 'webgpu', frame: 3 }, 'webgpu'), 3);
});

test('only an independent blank canvas result with a valid GPU copy permits the Chrome WebGPU omission', () => {
  const valid = { ok: true, stats: { readback: 'ok' } };
  const blank = JSON.stringify({ ...valid, stats: { readback: 'blank-with-valid-gpu-copy' } });
  assert.equal(chromeReadbackStatus(0, JSON.stringify(valid)), 'ok');
  assert.equal(chromeReadbackStatus(0, blank), 'blank-with-valid-gpu-copy');
  assert.throws(() => chromeReadbackStatus(1, blank), /preflight failed/);
  assert.throws(() => chromeReadbackStatus(0, JSON.stringify({ ok: true, stats: {} })), /preflight failed/);
});

test('explicit GPU and page errors override a successful exit and readback', () => {
  const temp = mkdtempSync(join(tmpdir(), 'zorza-late-gpu-'));
  try {
    const path = join(temp, 'report.json'), [run] = planGpuPass(['hook-check']);
    for (const fields of [
      { gpuErrors: { count: 1, messages: [] } }, { gpuErrors: { count: 0, messages: ['invalid shader'] } },
      { stats: { gpuErrors: ['bad binding'] } }, { stats: { gpuErrors: 1 } }, { error: 'late page error' },
    ]) {
      const report = { ok: true, ...fields, stats: { readback: 'blank-with-valid-gpu-copy', ...fields.stats } };
      writeFileSync(path, JSON.stringify(report));
      const result = outcomeOf(run, path, 0);
      assert.equal(result.ok, false, JSON.stringify(report));
      assert.match(result.error, /GPU validation error|late page error/);
      assert.throws(() => chromeReadbackStatus(0, JSON.stringify(report)), /preflight failed/);
    }
    // All hook rows passed before the device reported a validation error.
    writeFileSync(path, JSON.stringify({ ok: true, gpuErrors: { count: 0, messages: [] },
      stats: { rows: [{ pass: true }], errors: ['invalid buffer'] } }));
    assert.equal(outcomeOf(run, path, 0).ok, false);
    assert.match(outcomeOf(run, path, 0).error, /invalid buffer/);
    // A deliberately rejected operation in a named fixture check isn't an uncaptured error.
    const clean = { ok: true, gpuErrors: { count: 0, messages: [] },
      stats: { gpuErrors: [], readback: 'ok', checks: [{ pass: true, error: 'expected refusal' }] } };
    writeFileSync(path, JSON.stringify(clean));
    assert.equal(outcomeOf(run, path, 0).ok, true);
    assert.equal(chromeReadbackStatus(0, JSON.stringify(clean)), 'ok');
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('numeric and named fixture checks report counts and any failure prevents a pass', () => {
  const temp = mkdtempSync(join(tmpdir(), 'zorza-gpu-check-counts-'));
  try {
    const path = join(temp, 'report.json');
    for (const run of planGpuPass(['2d-shape-check'])) {
      for (const [passed, failed] of [[2, 1], [['first', 'second'], ['third']]]) {
        writeFileSync(path, JSON.stringify({ ok: true, backend: run.backend, stats: { passed, failed } }));
        const outcome = outcomeOf(run, path, 0);
        assert.equal(outcome.ok, false);
        assert.equal(outcome.checks, '2/3');
        assert.equal(outcome.error, '1 fixture check failed');
      }
      writeFileSync(path, JSON.stringify({ ok: true, backend: run.backend, stats: { passed: ['first', 'second'], failed: [] } }));
      assert.equal(outcomeOf(run, path, 0).checks, '2/2');
      assert.equal(outcomeOf(run, path, 0).ok, true);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('a remote dry run can plan all compressed variants without a device and validates its timeout and target', () => {
  const script = fileURLToPath(new URL('../../tools/gpu-pass.ts', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [script, '--dry-run', '--only', 'compressed-check', ...args], { encoding: 'utf8' });
  const result = run('--device', 'android:fake-serial', '--case-timeout', '123');
  assert.equal(result.status, 0, result.stderr);
  const cases = result.stdout.trim().split('\n');
  assert.equal(cases.length, 8);
  assert.ok(cases.every(line => line.includes('timeout 123')));
  assert.match(run('--device', 'android', '--cdp', '9222').stderr, /Give either --device or --cdp/);
  assert.match(run('--cdp', '9222', '--browser', 'firefox').stderr, /Remote targets require Chrome/);
  assert.match(run('--case-timeout', '0').stderr, /--case-timeout expects a positive integer in seconds/);
});

test('--backend names the pages that choose their own backend instead of dropping them in silence', () => {
  const script = fileURLToPath(new URL('../../tools/gpu-pass.ts', import.meta.url));
  const run = (only: string) => spawnSync(process.execPath, [script, '--dry-run', '--backend', 'webgl2', '--only', only], { encoding: 'utf8' });
  const mixed = run('hook-check,compressed-check');
  assert.equal(mixed.status, 0, mixed.stderr);
  const lines = mixed.stdout.trim().split('\n');
  assert.deepEqual(lines.filter(line => line.startsWith('SKIP ')),
    ['SKIP hook-check auto: the page chooses its own backend; --backend webgl2 does not select it']);
  assert.ok(lines.some(line => line.startsWith('compressed-check ') && line.includes(' webgl2 ')));
  assert.ok(!lines.some(line => line.startsWith('hook-check ')));
  const none = run('hook-check');
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /empty backend selection\nSKIP hook-check auto/);
});
