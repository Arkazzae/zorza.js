import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness } from '../../examples/lifecycle/harness.ts';
import { order, pathFrames, recovery, recoveryFrames, Samples, summary } from '../../examples/upscale-check/cost-measures.ts';
import type { Options, Run } from '../../examples/upscale-check/main.ts';
import { runTrack } from '../../examples/upscale-check/track-run.ts';
import { createCamera } from '../../src/scene-contract/camera.ts';

test('cost windows use the original frame IDs, including late arrivals, and leave holes in the cut trace', () => {
  const samples = new Samples(), gpuMs = { total: 0, main: 0 };
  for (const [id, ms] of [[0, 100], [1, 21], [3, 10], [4, 30], [5, 6], [6, 8], [5, 40], [8, 11], [7, 4], [10, 7]]) {
    gpuMs.total = ms; gpuMs.main = ms - 1;
    samples.record({ gpuSampleFrame: id, gpuMs });
  }
  const row = samples.report(1, 3, 5, 7, 8);
  assert.equal(row.firstGpuMs, 21);
  assert.equal(row.firstTemporalGpuMs, 10);
  assert.equal(row.ms, 6);
  assert.equal(row.mainMs, 5);
  assert.equal(row.p95Ms, 8);
  assert.equal(row.samples, 3);
  assert.deepEqual(row.afterCutGpuMs.slice(0, 3), [11, null, 7]);
  const missing = new Samples().report(1, 2, 3, 6, 7);
  assert.equal(missing.ms, null);
  assert.equal(missing.firstTemporalGpuMs, null);
});

test('one lucky picture does not establish recovery, and a missing recovery has no invented time', () => {
  const values = new Array<number>(recoveryFrames).fill(10);
  values.splice(0, 6, 20, 9, 20, 11, 10, 10);
  const result = recovery(values);
  assert.equal(result.settled, 10);
  assert.equal(result.framesToRecover, 3);
  assert.equal(result.msAt60Hz, 50);
  assert.equal(recovery(values.fill(10)).framesToRecover, 0);
  const unstable = recovery(values.map((_, i) => i % 3 === 0 ? 20 : 10));
  assert.equal(unstable.framesToRecover, null);
  assert.equal(unstable.msAt60Hz, null);
  assert.throws(() => recovery(values.slice(1)), /incomplete/);
  assert.throws(() => recovery(values.fill(NaN)), /incomplete/);
});

test('five alternating pairs establish shading load and a 15% saving outside repeat noise', () => {
  const rows = Array.from({ length: 5 }, (_, pair) => order(pair).map(mode => ({
    pair, mode, samples: 70, ms: mode === 'upscaled' ? 7 : mode === 'repeat' ? 10.1 : mode === 'unlitControl' ? 3 : 10,
    mainMs: mode === 'unlitControl' ? 2 : 8, firstFrameMs: 100 + pair, firstTemporalMs: 200 + pair,
    firstGpuMs: pair ? 12 : null, firstTemporalGpuMs: 10, afterCutGpuMs: [5],
  }))).flat();
  const result = summary(rows);
  assert.equal(result.verdict, 'met');
  assert.equal(result.native.firstFrameMs, 102);
  assert.equal(result.temporal.firstTemporalMs, 202);
  assert.deepEqual(result.native.firstGpu, { ms: 12, samples: 4 });
  assert.equal(summary(rows.map(r => r.mode === 'upscaled' ? { ...r, ms: 8.55 } : r)).verdict, 'inconclusive');
  assert.equal(summary(rows.map(r => r.mode === 'upscaled' ? { ...r, ms: 9 } : r)).verdict, 'missed');
  assert.equal(summary(rows.map(r => ({ ...r, mainMs: 2 }))).verdict, 'not shading-bound');
  assert.equal(summary(rows.map(r => ({ ...r, samples: 0, ms: null }))).verdict, 'incomplete');
  assert.throws(() => summary(rows.slice(1)), /incomplete/);
  assert.throws(() => summary(rows.toReversed()), /misordered/);
});

test('the timed path runs whole cycles, matches native controls, and never reads a pixel', async t => {
  let now = 0, closed = 0, cuts = 0;
  t.mock.method(Date, 'now', () => now += 10);
  const settings: Options[] = [];
  const start = async (o: Options): Promise<Run> => {
    settings.push(o);
    const scale = o.scale!, camera = createCamera(), upscaler = o.upscaler ? { active: false } : null;
    const s = {
      frame: 0, gpuSampleFrame: 0, gpuMs: { total: 0, main: 0 }, cpuMs: { total: 1 }, taa: { historyFrames: 0, jitterY: 0 },
      width: 1920, height: 1080, renderWidth: 1920 * scale, renderHeight: 1080 * scale, msaa: 1, timestampQuery: true,
    };
    let age = 0;
    return {
      engine: { backend: 'webgpu', stats: s, cut() { cuts++; age = 0; } },
      scene: { add: () => ({ position: { set() {} } }) }, camera, upscaler, reports: [],
      async step() {
        s.frame++;
        if (s.frame > 1) {
          if (upscaler) upscaler.active = true;
          s.taa.historyFrames = age++;
          s.taa.jitterY = 0.1;
        }
        s.gpuSampleFrame = Math.max(0, s.frame - 3);
        s.gpuMs.total = !o.lights ? 2 : upscaler ? 6 : 10;
        s.gpuMs.main = s.gpuMs.total - 1;
      },
      read() { throw new Error('timed pixel capture'); },
      close() { closed++; },
    } as unknown as Run;
  };
  await runTrack(start, 'webgpu', 'gallery', 'cost');
  assert.equal(closed, 20);
  assert.equal(cuts, 20);
  assert.deepEqual(settings.slice(0, 8).map(o => [o.lights, o.scale]), [
    [48, 1], [48, 2 / 3], [48, 1], [0, 1], [0, 1], [48, 2 / 3], [48, 1], [48, 1],
  ]);
  assert.ok(settings.every(o => o.set!.taa !== o.upscaler && o.set!.dynamicResolution === false));
  const rows = harness.stats.rows as { first: number; active: number; samples: number; afterCutGpuMs: number[] }[];
  assert.ok(rows.every(r => r.first === 1 && r.active === 2 && r.samples === pathFrames && r.afterCutGpuMs.every(ms => ms > 0)));
  await assert.rejects(runTrack(start, 'webgl2', 'gallery', 'cost'), /WebGPU/);
  await assert.rejects(runTrack(start, 'webgpu', 'misspelled', 'cost'), /track=/);
});
