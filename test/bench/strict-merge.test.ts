import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { foreignCpu, hasMacLoadTelemetry } from '../../tools/bench/machine.ts';
import { collectQuietReference, waitForDirtyRetry } from '../../tools/bench.ts';

test('strict initialization discards noisy reference windows before fixing the baseline', async () => {
  const clean = { best: { cpu: 3, gpu: 5, update: {} } };
  let attempts = 0;
  const waits: string[] = [];
  const result = await collectQuietReference(async () => ++attempts === 1 ? { reason: 'busy GPU' } : clean,
    performance.now() + 30_000, async (reason, remaining) => {
      assert.ok(remaining > 0 && remaining <= 30);
      waits.push(reason);
    });
  assert.equal(result, clean);
  assert.deepEqual(waits, ['busy GPU']);
  assert.equal(attempts, 2);

  const unexpectedWait = async (): Promise<never> => { throw new Error('unexpected retry'); };
  await assert.rejects(collectQuietReference(async () => ({ reason: 'busy CPU' }), 0, unexpectedWait), /busy CPU/);
  assert.equal(await collectQuietReference(async () => clean, 0, unexpectedWait), clean);
  await assert.rejects(collectQuietReference(async () => { throw new Error('lost browser'); },
    performance.now() + 30_000, unexpectedWait), /lost browser/);
});

test('a stop marker during a dirty retry wait leaves the rejected record unsuperseded', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'zorza-dirty-retry-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const marker = join(temp, 'stop');
  const rejected = { ok: true, dirty: ['foreign CPU'], superseded: false };
  const clean = { quiet: true, reasons: [], foreignCores: 0, top: [], idleGpu: 0, limits: null };
  let samples = 0;
  const messages: string[] = [];
  const note = (message: string): void => { messages.push(message); };
  await assert.rejects(waitForDirtyRetry(rejected, 10800, note, marker, async seconds => {
    assert.equal(seconds, 5);
    samples++;
    await writeFile(marker, '');
    return clean;
  }), /Stopped while waiting to retry a dirty launch/);
  assert.deepEqual(rejected, { ok: true, dirty: ['foreign CPU'], superseded: false });
  await assert.rejects(waitForDirtyRetry(rejected, 10800, note, marker, async () => {
    assert.fail('an existing stop marker must prevent another idle sample');
  }), /Stopped while waiting to retry a dirty launch/);
  assert.equal(samples, 1);

  await waitForDirtyRetry(rejected, 10800, note, undefined, async () =>
    ++samples === 2 ? { ...clean, quiet: false, reasons: ['foreign CPU'] } : clean);
  assert.deepEqual(messages, ['waiting for quiet: foreign CPU']);
  assert.equal(samples, 3);
  assert.equal(rejected.superseded, true);
});

test('unreadable process snapshots are missing CPU telemetry, while measured zero is valid', () => {
  const absent = foreignCpu({ at: 0, procs: new Map() }, { at: 1000, procs: new Map() }, 'test');
  assert.equal(hasMacLoadTelemetry(0, absent.cores), false);
  assert.equal(hasMacLoadTelemetry(0, 0), true);
  assert.equal(hasMacLoadTelemetry(-1, 0), false);
});

test('merging benchmarks preserves the fixed calibration of each strict source', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'zorza-strict-merge-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await cp(new URL('../../tools', import.meta.url), join(cwd, 'tools'), { recursive: true });
  // The PNG encoder shares the pack's portable CRC-32. Keep its source imports at their usual paths.
  for (const file of ['src/asset/pack-format.ts', 'src/asset/pack-codec.ts', 'src/asset/pack-toc.ts', 'src/asset/pack-clip-codec.ts', 'src/asset/pack-toc-check.ts', 'src/core/errors-link.ts', 'src/core/math/round-step.ts', 'src/core/math/octahedral.ts']) {
    await cp(new URL(`../../${file}`, import.meta.url), join(cwd, file));
  }
  for (const name of ['three', '@babylonjs/core', '@babylonjs/loaders', 'playcanvas', 'esbuild']) {
    const dir = join(cwd, 'bench/.vendor/node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ version: 'test' }));
  }
  const runs = join(cwd, 'bench/.runs');
  const merged = join(runs, 'merged/render');
  const save = async (name: string, rows: object[], archived = false) => {
    const dir = archived ? join(cwd, 'bench/results/raw', name) : join(runs, name, 'render/raw');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'runs.json'), JSON.stringify(rows));
  };
  const row = (scene: string, reference: number, measured: number) => ({
    engine: 'zorza', scene, mode: 'capped', width: 1920, height: 1080, ok: true, rep: 0,
    strictReference: { cpu: reference, gpu: reference },
    calibrationStart: { cpuMs: [measured], gpuMs: [measured] }, calibrationEnd: { cpuMs: [measured], gpuMs: [measured] },
    cpu: { engine: { mean: 1 } }, machine: { platform: 'darwin', foreignCpu: { cores: 0.1, top: [] }, idleGpuPercent: 0 }, background: { loadavg: [1] },
  });
  const merge = (sources: string, ...args: string[]) =>
    spawnSync(process.execPath, ['tools/bench.ts', '--merge', sources, '--out', 'merged', ...args], { cwd, encoding: 'utf8' });

  await save('a', [row('static10k', 2, 2.1)]);
  await save('b', [row('lights500', 1, 1.05)], true);
  const clean = merge('a,b', '--strict');
  assert.equal(clean.status, 0, clean.stderr);
  const report = JSON.parse(await readFile(join(merged, 'report.json'), 'utf8'));
  assert.deepEqual(report.runs.map((r: { dirty: string[] }) => r.dirty), [[], []]);

  const cold = { ...row('load', 2, 2), engine: 'base:backend=webgl2', mode: undefined, firstFrameMs: 125,
    info: { glRenderer: 'ANGLE (Apple, Metal)' } };
  await save('cold-gl', [cold]);
  assert.equal(merge('cold-gl', '--strict').status, 0);
  const missingProbe = merge('cold-gl', '--strict', '--webgl-profile', 'hardware');
  assert.equal(missingProbe.status, 2);
  assert.match(missingProbe.stderr, /WebGL renderer not on record/);
  await save('cold-gl', [{ ...cold, infoAtStart: { glRenderer: 'llvmpipe' } }]);
  assert.equal(merge('cold-gl', '--strict', '--webgl-profile', 'hardware').status, 2);
  const base = { ...cold, engineTree: 'base', engineHash: 'published', infoAtStart: cold.info };
  await save('cold-gl', [base, { ...cold, engine: 'zorza-webgl2', engineHash: 'candidate', infoAtStart: cold.info }]);
  assert.equal(merge('cold-gl', '--strict', '--webgl-profile', 'hardware').status, 0);
  const coldReport = JSON.parse(await readFile(join(merged, 'report.json'), 'utf8'));
  assert.equal(coldReport.meta.referenceEngine, 'zorza-webgl2');
  assert.equal(coldReport.meta.perEngine[base.engine].tree, 'base');
  assert.deepEqual(coldReport.meta.perEngine[base.engine].engineHash, ['published']);
  assert.equal(coldReport.aggregated['load|1920x1080|' + base.engine].firstFrameMs.n, 1);
  assert.equal(coldReport.aggregated['load|1920x1080|zorza-webgl2'].firstFrameMs.n, 1);

  const controls = Array.from({ length: 5 }, (_, rep) => ['zorza', 'zorza-aa1', 'zorza-aa2']
    .map(engine => ({ ...row('static10k', 1, 1), engine, rep }))).flat();
  await save('drift', [...controls, { ...row('static10k', 1, 1.2), engine: 'null' }]);
  const dirty = merge('drift', '--strict', '--gate', 'calibrate', '--gate-columns', 'engine-cpu');
  assert.equal(dirty.status, 2, dirty.stderr);
  assert.match(dirty.stderr, /1 failed or dirty launches/);
  const margins = JSON.parse(await readFile(join(merged, 'gate-margins.json'), 'utf8'));
  assert.equal(margins.validated, false);

  await save('stream-tail', [{
    ...row('stream', 1, 1), mode: 'uncapped',
    streaming: { ready: 16, window: { expected: 16, seen: 2 } },
  }]);
  assert.equal(merge('stream-tail').status, 0);
  const streamReport = JSON.parse(await readFile(join(merged, 'report.json'), 'utf8'));
  assert.deepEqual(streamReport.runs[0].dirty, ['stream displayed 2/16 tiles during the measured windows']);
  assert.equal(merge('stream-tail', '--strict').status, 2);

  const mac = row('static10k', 1, 1);
  await save('missing-telemetry', [
    { ...mac, machine: { ...mac.machine, idleGpuPercent: null } },
    { ...mac, scene: 'lights500', machine: { ...mac.machine, foreignCpu: undefined } },
    { ...mac, scene: 'stream', machine: undefined, calibrationStart: undefined, calibrationEnd: undefined },
  ]);
  const missing = merge('missing-telemetry', '--strict', '--gate', 'calibrate', '--gate-platform', 'darwin');
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /3 failed or dirty launches/);
  const missingReport = JSON.parse(await readFile(join(merged, 'report.json'), 'utf8'));
  for (const launch of missingReport.runs) {
    assert.ok(launch.dirty.includes('missing Mac idle GPU or foreign CPU telemetry'));
  }

  await save('foreign-platform', [{ ...mac, machine: { ...mac.machine, platform: 'linux' } }]);
  assert.equal(merge('foreign-platform', '--strict', '--gate', 'calibrate', '--gate-platform', 'darwin').status, 2);

  const { strictReference: _reference, ...oldRow } = row('static10k', 1, 1);
  await save('legacy', [oldRow]);
  const legacy = merge('legacy', '--strict');
  assert.equal(legacy.status, 2);
  assert.match(legacy.stderr, /missing quiet calibration/);
  assert.equal(merge('legacy').status, 0);
});
