import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measureGpuReference } from '../../bench/harness/calibrate.ts';

test('GPU calibration warms for half a second on-device and grows a short burst', async () => {
  const calls: number[] = [];
  const period = 0.019;
  const result = await measureGpuReference(async burst => {
    calls.push(burst);
    return period * burst;
  }, 5);
  assert.ok(result);
  assert.deepEqual(calls.slice(0, 5), [12, 24, 48, 96, 192]);
  assert.ok(calls.slice(5, -5).every(burst => burst > result.burst));
  assert.ok(calls.slice(5, -5).reduce((ms, burst) => ms + burst * period, 0) >= 500);
  assert.ok(result.warmupMs >= 500);
  assert.deepEqual(result.samplesMs, Array(5).fill(period * result.burst));
  assert.ok(result.samplesMs.every(ms => ms >= 2));
});

test('the reference retries at a uniform burst size when the GPU speeds up after warm-up', async () => {
  let elapsed = 0, earlySamples = 0;
  const result = await measureGpuReference(async burst => {
    const period = elapsed >= 500 && earlySamples++ > 0 ? 0.01 : 0.025;
    const ms = burst * period;
    elapsed += ms;
    return ms;
  }, 5);
  assert.ok(result);
  assert.deepEqual(result.samplesMs, Array(5).fill(result.burst * 0.01));
});

test('unusable timestamp queries do not produce a zero GPU reference', async () => {
  assert.equal(await measureGpuReference(async () => 0, 5), null);
  assert.equal(await measureGpuReference(async () => Infinity, 5), null);
});
