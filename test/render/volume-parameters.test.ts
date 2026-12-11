import assert from 'node:assert/strict';
import { test } from 'node:test';
import { volumeMarchRect, type VolumeFrame } from '../../src/render/volume-parameters.ts';

test('volume march scissor covers composite and history taps at odd render sizes', () => {
  for (const divisor of [2, 4]) {
    const frame: VolumeFrame = {
      uniform: new Float32Array(0), fullWidth: 449, fullHeight: 253,
      marchWidth: Math.ceil(449 / divisor), marchHeight: Math.ceil(253 / divisor),
      ambient: false, ditherSeed: 0, steps: 40, lightSteps: 4, near: 0.1,
    };
    for (const [left, top, width, height] of [[0, 0, 13, 30], [11, 33, 115, 121], [391, 210, 58, 43]]) {
      const out = new Int32Array(4);
      volumeMarchRect(out, Int32Array.of(left, top, width, height), frame);
      for (const [start, count, full, coarse, axis] of [
        [left, width, frame.fullWidth, frame.marchWidth, 0],
        [top, height, frame.fullHeight, frame.marchHeight, 1],
      ]) {
        assert.ok(out[axis] >= 0);
        assert.ok(out[axis] + out[axis + 2] <= coarse);
        for (let i = start; i < start + count; i++) {
          const p = (i + 0.5) * coarse / full - 0.5;
          const tent = Math.floor(p), center = Math.floor(p + 0.5);
          for (const tap of [tent, tent + 1, center - 1, center, center + 1]) {
            const target = Math.max(0, Math.min(coarse - 1, tap));
            assert.ok(target >= out[axis] && target < out[axis] + out[axis + 2]);
          }
        }
      }
    }
  }
});
