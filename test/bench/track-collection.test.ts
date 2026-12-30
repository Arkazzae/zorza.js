import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collection, jobs, type Job } from '../../bench/tracks/collection.ts';
import { order } from '../../examples/upscale-check/cost-measures.ts';

const common = {
  error: null, passed: true, checks: [{ pass: true }], backend: 'webgpu', size: 1, browser: 'Chrome/158.0.0.0',
  adapter: { vendor: 'apple', architecture: 'test', description: '', fallback: false },
};
function depth(job: Job) {
  return { ...common, track: job.track, mode: 'occlusion', compare: {
    frames: 120, msaa: job.msaa, samplesCompared: 62_208_000 * job.msaa!, nearer: 0, farther: 0, samplesNearer: 0, samplesFarther: 0, missing: 0,
  } };
}

function rows(job: Job, gpu = true) {
  const absent = { samples: 0, median: null, p95: null };
  return job.series!.map(name => {
    const ms = name === 'repeat' ? 10.1 : name === 'visible' ? 5 : name === 'tree' ? 8 : 10;
    const spread = { samples: 360, median: ms, p95: ms + 1 };
    const scaled = ['scaled', 'scaled-visible', 'upscaled', 'combined'].includes(name);
    return { ...common, track: job.track, mode: 'timed', case: name, paced: true, uncapped: true, timed: {
      scale: scaled ? 2 / 3 : 1, msaa: 1, width: 1920, height: 1080, renderWidth: scaled ? 1280 : 1920, renderHeight: scaled ? 720 : 1080,
      hierarchy: name === 'tree' || name === 'flat' ? name : 'auto', upscaler: name === 'upscaled' || name === 'combined',
      occlusion: ['visible', 'scaled-visible', 'combined'].includes(name) ? { active: true } : null,
      window: [500, 3500], cpuMs: spread, intervalMs: spread, gpuAvailable: gpu, gpuMs: gpu ? spread : absent, afterCutMs: absent, cuts: 6,
    } };
  });
}

test('all suites cover both depth sample counts, five alternating rounds and both light tracks', () => {
  assert.equal(jobs('all').length, 39);
  assert.throws(() => jobs('other'), /suite/);
  const rounds = jobs('timed').filter(j => j.track === 'interior');
  assert.equal(rounds.length, 5);
  for (let i = 1; i < rounds.length; i++) assert.deepEqual(rounds[i].series, [...rounds[i - 1].series!].reverse());
  for (const gpu of [true, false]) {
    const c = collection(true);
    for (const j of rounds) c.accept(j, rows(j, gpu));
    const r = c.report().timed.interior;
    assert.equal(r.cpuMs.fasterControl, 'tree');
    assert.equal(r.cpuMs.maxNoisePct, 1);
    assert.equal(r.intervalMs.visibility?.medianChangePct, -37.5);
    assert.equal(r.cpuMs.bothVsNative?.result, 'inconclusive');
    assert.equal(r.gpuMs?.visibility?.result ?? null, gpu ? 'faster' : null);
  }
  assert.deepEqual(jobs('lights').map(j => j.id), ['gallery-cost', 'gallery-recovery', 'rotunda-cost', 'rotunda-recovery']);
});

test('reject incomplete samples, reordered rows, changed input sizes and silent fallback', () => {
  const job = jobs('timed')[0];
  const check = (v: unknown[]) => collection(true).accept(job, v);
  assert.throws(() => check(rows(job).slice(1)), /missing/);
  assert.throws(() => check(rows(job).reverse()), /expected paced/);
  const bad = rows(job);
  bad[1].timed.renderWidth = 1280;
  assert.throws(() => check(bad), /settings/);
  const partial = rows(job, false);
  partial[0].timed.gpuAvailable = true;
  assert.throws(() => check(partial), /sample count/);
  const c = collection(false);
  c.accept(job, rows(job));
  assert.throws(() => c.report(), /incomplete/);
  const j = jobs('depth')[0], first = depth(j);
  assert.throws(() => c.accept(j, [{ ...first, browser: 'Chrome/159.1' }]), /changed at city100k-depth-1: .*Chrome\/158.*Chrome\/159/);
  const adapter = { ...common.adapter, architecture: 'different' };
  assert.throws(() => c.accept(j, [{ ...first, adapter }]), /changed at city100k-depth-1: .*"test".*"different"/);
  assert.throws(() => collection(false).accept(j, [{ ...first, adapter: { ...common.adapter, fallback: true } }]), /hardware/);
  assert.throws(() => collection(true).accept(j, [{ ...first, adapter: { ...common.adapter, vendor: 'other' } }]), /Apple/);
  first.compare.samplesFarther++;
  assert.throws(() => c.accept(j, [first]), /depth/);
});

test('lighting without timestamps keeps CPU and intervals, and still needs all 20 rows and 48 recovery frames', () => {
  const c = collection(true), [cost, recovery] = jobs('lights');
  const rows = Array.from({ length: 5 }, (_, pair) => order(pair).map(mode => ({
    mode, pair, timestampQuery: false, samples: 0, ms: null, mainMs: null, firstFrameMs: 200, firstTemporalMs: 210,
    firstGpuMs: null, firstTemporalGpuMs: null, afterCutGpuMs: Array(48).fill(null), cpuMs: 3, intervalMs: 6,
  }))).flat();
  const stats = { rows, checksDone: true, track: 'gallery', bench: 'cost', backend: 'webgpu', msaa: 1, width: 1920, height: 1080 };
  const page = { ...common, ok: true, stats, uncapped: true };
  c.accept(cost, [page]);
  const result = c.report().lights[cost.id] as { gpu: unknown; modes: { native: unknown } };
  assert.equal(result.gpu, null);
  assert.deepEqual(result.modes.native, { cpuMs: 3, intervalMs: 6 });
  rows.pop();
  assert.throws(() => c.accept(cost, [page]), /incomplete/);
  const before = { errors: Array(47).fill(1) };
  assert.throws(() => c.accept(recovery, [{ ...page, stats: { ...stats, bench: 'recovery', native: before, upscaled: before } }]), /incomplete/);
});

test('offline audit requires every tagged batch from a single run and checks the recorded platform', () => {
  const out = mkdtempSync(join(tmpdir(), 'track-audit-'));
  const check = () => spawnSync(process.execPath, ['bench/tracks/collect.ts', '--apple', '--check', '--out', out], { encoding: 'utf8' });
  try {
    mkdirSync(join(out, 'raw'));
    const host = { platform: 'linux', cpu: 'fixture', revision: 'a'.repeat(40) };
    const meta = () => writeFileSync(join(out, 'run.json'), JSON.stringify({ host, suite: 'depth', id: 'test', apple: true }));
    meta();
    assert.match(check().stderr, /macOS/);
    host.platform = 'darwin';
    meta();
    assert.match(check().stderr, /missing .*depth-1/);
    function save(job: Job, run: string) {
      writeFileSync(join(out, 'raw', job.id + '.json'), JSON.stringify({ job, run, revision: host.revision, rows: [depth(job)] }));
    }
    for (const job of jobs('depth')) save(job, 'test');
    const result = check();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).depth['interior-depth-4'], 248_832_000);
    save(jobs('depth')[0], 'another');
    assert.match(check().stderr, /wrong batch/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
