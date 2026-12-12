import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isolatedClockSample } from '../../tools/bench/isolated-clock.ts';

test('isolated timing evidence requires a finer clock, all samples and matching statistics', () => {
  const clock = { isolated: true, minimumStepMs: 0.005, increments: 20 };
  const sample = { clock, cpuSamplesMs: Array(72).fill(0.125), frameIntervalsMs: Array(72).fill(17),
    cpuMeanMs: 0.125, cpuP99Ms: 0.125, frameP99Ms: 17 };
  assert.equal(isolatedClockSample(sample), true);
  assert.equal(isolatedClockSample({ ...sample, clock: { ...clock, isolated: false } }), false);
  assert.equal(isolatedClockSample({ ...sample, clock: { ...clock, minimumStepMs: 0.1 } }), false);
  assert.equal(isolatedClockSample({ ...sample, cpuSamplesMs: sample.cpuSamplesMs.slice(0, -1) }), false);
  assert.equal(isolatedClockSample({ ...sample, cpuMeanMs: 0.1 }), false);
});
