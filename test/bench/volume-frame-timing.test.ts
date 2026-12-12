import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cappedSamples, warmedFrameTiming } from '../../bench/volume/frame-timing.ts';

test('volume pacing window excludes the first callback and records every interval', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'requestAnimationFrame', original);
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
  });
  let now = 1000, request = 0;
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (callback: FrameRequestCallback) => {
    request++;
    now += request === 2 ? 40 : 16;
    queueMicrotask(() => callback(now));
    return request;
  } });
  const painted: number[] = [];
  const report = await warmedFrameTiming(frame => { painted.push(frame); });
  assert.equal(report.cappedSamples, cappedSamples);
  assert.deepEqual(painted, Array.from({ length: cappedSamples + 1 }, (_, frame) => frame));
  assert.equal(report.cappedP99FrameIntervalMs, 40);
  assert.ok(report.warmedCpuP99Ms >= 0);
});
