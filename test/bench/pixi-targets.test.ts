import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstSubmission } from '../../bench/render2d/pixi-targets/windows.ts';
import { inspect, reference } from '../../bench/render2d/pixi-targets/fixture.ts';
import { readTargetWindow, summarizeTargets, targetPlan, type TargetRow } from '../../tools/bench/pixi-targets-series.ts';
import { inspectMasks } from '../../tools/bench/pixi-targets.ts';

const request = { backend: 'webgpu', scene: 'layer', space: 'linear', mode: 'gpu', paints: 1, controls: true };

test('first submission counts async setup only in first use and skips layer diagnostics', async () => {
  let clock = 100;
  const calls: unknown[][] = [];
  const adapter = {
    draw(phase: number, verify = false) {
      calls.push([phase, verify]);
      clock += verify ? 50 : 3;
    },
  };
  const result = await firstSubmission(async () => {
    await Promise.resolve();
    clock += 7;
    return { adapter };
  }, () => clock);
  assert.deepEqual(calls, [[0, false]]);
  assert.equal(result.firstDrawMs, 3);
  assert.equal(result.firstUseMs, 10);
});

test('primary colours distinguish encoded blending from linear blending in both scenes', () => {
  for (const direct of [true, false]) for (const phase of [0, 1]) {
    const expected = reference(phase, direct);
    assert(inspect(expected.linear, expected, 'linear').matches);
    assert(inspect(expected.encoded, expected, 'encoded').matches);
    assert(!inspect(expected.encoded, expected, 'linear').matches);
    assert(!inspect(expected.linear, expected, 'encoded').matches);
    const broken = expected.linear.slice();
    broken[3] = 255 - broken[3];
    assert(!inspect(broken, expected, 'linear').matches);
  }
});

test('one GPU query window covers every target and presentation pass', () => {
  for (const scene of ['layer', 'layer-batched', 'canvas']) for (const space of ['linear', 'native', 'unorm']) {
    for (const entry of targetPlan({ ...request, scene, space, controls: false })) {
      const n = scene === 'canvas' ? 1 : 2;
      const count = entry.engine === 'zorza' ? 2 * n : n + Number(space !== 'native');
      const data = {
        first: { name: entry.engine, firstDrawMs: 1, firstUseMs: 2 }, parity: true,
        gpu: { name: entry.engine, warmup: 16, samples: 48, paints: 1, metric: 'passBusyMs',
          ms: Array(48).fill(1), counts: Array(48).fill(count), spans: Array(48).fill(1), sums: Array(48).fill(1),
          first: { frame: 0, passes: Array(count).fill({ kind: 'render' }) } },
      };
      assert.equal(readTargetWindow(data, entry)?.ms, 1);
      assert.throws(() => readTargetWindow({ ...data, cpu: {} }, entry));
      assert.throws(() => readTargetWindow({ ...data, parity: false }, entry));
      data.gpu.first.passes.pop();
      data.gpu.counts.fill(count - 1);
      assert.throws(() => readTargetWindow(data, entry));
    }
  }
});

test('CPU and frame samples stay separate, with enough samples to compute the frame p99', () => {
  const cpu = targetPlan({ ...request, mode: 'cpu', paints: 32 })[0];
  const base = { parity: true, first: { name: cpu.engine, firstDrawMs: 1, firstUseMs: 4 } };
  const raw = Array(48).fill({ zorza: 0.1, pixi: 0.15 });
  const stats = { ...base, cpu: { warmup: 16, samples: 48, paints: 32, raw } };
  assert.deepEqual(readTargetWindow(stats, cpu), { zorza: 100, pixi: 150 });
  raw.pop();
  assert.throws(() => readTargetWindow(stats, cpu));
  const frame = targetPlan({ ...request, mode: 'frames', controls: false })[0];
  const intervals = [...Array(118).fill(1), 2, 3];
  const measured = { ...base, api: { zorza: { draws: 5 } }, frames: { draws: Array(136).fill(5), warmup: 16, samples: 120, intervals } };
  assert.equal(readTargetWindow(measured, frame)?.p99Ms, 2);
  measured.frames.draws[100]--;
  assert.throws(() => readTargetWindow(measured, frame));
  measured.frames.draws[100]++;
  intervals.pop();
  assert.throws(() => readTargetWindow(measured, frame));
});

test('nine independent A/A groups reject mixed images, stale receipts, missing work and reordered launches', () => {
  for (const mode of ['cpu', 'gpu']) {
    const q = { ...request, mode, paints: mode === 'cpu' ? 32 : 1 };
    const rows: TargetRow[] = targetPlan(q).map((entry, i) => ({
      entry, sha256: (i + 1).toString(16).padStart(64, '0'), parity: true,
      identity: { renderer: 'AMD', draws: 5 }, window: mode === 'cpu' ? { zorza: 1, pixi: 2 }
        : { metric: 'passBusyMs', ms: entry.engine === 'pixi' ? 2 : 1 },
    }));
    assert.equal(rows.length, mode === 'gpu' ? 45 : 36);
    assert(summarizeTargets(q, rows).verdict);
    assert.throws(() => summarizeTargets({ ...q, scene: 'layer-batched' }, rows), /launch order/);
    assert.throws(() => summarizeTargets(q, rows.slice(1)));
    assert.throws(() => summarizeTargets(q, [...rows].reverse()));
    for (const patch of [{ parity: false }, { sha256: rows[0].sha256 }, { identity: { draws: 4 } }, { window: null }]) {
      const copy = structuredClone(rows);
      Object.assign(copy[2], patch);
      assert.throws(() => summarizeTargets(q, copy));
    }
  }
});

test('mask diagnostics reject a scaled mismatch, partial coverage or a texture upload', () => {
  const stats = {
    backend: 'webgl2', pixi: '8.23.0', scaled: true, checksDone: true, passed: 30, failed: 0, errors: [],
    checks: Array.from({ length: 30 }, () => ({ pass: true })), renderers: ['same', 'same'],
    comparisons: Array.from({ length: 12 }, () => ({ differences: 0, zorzaErrors: 0, pixiErrors: 0 })),
    api: Array.from({ length: 8 }, () => ({ textureBytes: 0, draws: 1 })),
  };
  const report = { ok: true, gpuErrors: { count: 0 }, exceptions: [], stats };
  assert.equal(inspectMasks(report, 'webgl2', true).renderer, 'same');
  assert.throws(() => inspectMasks(report, 'webgl2', false));
  stats.comparisons[11].zorzaErrors = 1;
  assert.throws(() => inspectMasks(report, 'webgl2', true));
  stats.comparisons[11].zorzaErrors = 0;
  stats.api[7].textureBytes = 1;
  assert.throws(() => inspectMasks(report, 'webgl2', true));
  stats.api[7].textureBytes = 0;
  stats.comparisons.pop();
  assert.throws(() => inspectMasks(report, 'webgl2', true));
});
