import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acquire, createIndexPool, release, reset } from '../../src/core/pool.ts';
import { createClock, tick } from '../../src/core/clock.ts';
import { linearToSrgb, pbrNeutral, srgbToLinear } from '../../src/core/math/color.ts';
import { assert as check, EngineError } from '../../src/core/assert.ts';

test('index pool: acquire, release, reuse, full', () => {
  const p = createIndexPool(3);
  assert.deepEqual([acquire(p), acquire(p), acquire(p)], [0, 1, 2]);
  assert.equal(acquire(p), -1);
  release(p, 1);
  release(p, 1); // double release is ignored
  assert.equal(p.count, 2);
  assert.equal(acquire(p), 1);
  release(p, 7); // out of range is ignored
  reset(p);
  assert.equal(p.count, 0);
  assert.equal(acquire(p), 0);
});

test('clock: fixed mode is driven by frame count only', () => {
  const c = createClock(1 / 60);
  tick(c, 1000); tick(c, 1003); tick(c, 1500);
  assert.equal(c.frame, 3);
  assert.equal(c.time, 3 / 60);
  assert.equal(c.dt, 1 / 60);
  assert.equal(c.frameMs, 497);
});

test('clock: real-time mode clamps long stalls', () => {
  const c = createClock(0, 0.1);
  tick(c, 0); tick(c, 16); tick(c, 5016);
  assert.equal(c.dt, 0.1);
  assert.ok(Math.abs(c.time - 0.116) < 1e-9);
});

test('colour: sRGB round trip and PBR Neutral properties', () => {
  for (let i = 0; i <= 255; i++) assert.ok(Math.abs(linearToSrgb(srgbToLinear(i / 255)) - i / 255) < 1e-9);
  const out = new Float32Array(3);
  // below the compression threshold the curve only subtracts the toe offset
  pbrNeutral(out, 0.5, 0.4, 0.3);
  assert.ok(Math.abs(out[0] - 0.46) < 1e-6 && Math.abs(out[2] - 0.26) < 1e-6);
  // highlights compress towards 1 and never exceed it; hue order is kept
  let prev = 0;
  for (const v of [0.8, 1, 2, 4, 16, 1000]) {
    pbrNeutral(out, v, v * 0.5, v * 0.25);
    assert.ok(out[0] <= 1 && out[0] > prev);
    assert.ok(out[0] >= out[1] && out[1] >= out[2]);
    prev = out[0];
  }
  pbrNeutral(out, 0, 0, 0);
  assert.deepEqual(Array.from(out), [0, 0, 0]);
});

test('assert: throws EngineError', () => {
  assert.throws(() => check(false, 'boom'), EngineError);
  assert.doesNotThrow(() => check(1, 'fine'));
});
