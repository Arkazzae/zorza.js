import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ParamTrack, dbToGain, gainToDb, EXP_FLOOR, SHAPE_EQ_IN, SHAPE_EQ_OUT, SHAPE_LINEAR, SHAPE_EXP, SHAPE_SET, FADE_KNOTS } from '../../src/audio/automation.ts';
import { MockParam } from './mock-context.ts';

/** The unit equal-power shape at x (0..1 rising). */
function eqUnit(shape: number, x: number): number {
  return shape === SHAPE_EQ_IN ? Math.sin(x * Math.PI * 0.5) : 1 - Math.cos(x * Math.PI * 0.5);
}

/** Value of the piecewise-linear equal-power approximation at x in [0, 1]. */
function eqPiecewise(shape: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const f = x * FADE_KNOTS;
  const k = Math.floor(f);
  const a = eqUnit(shape, k / FADE_KNOTS);
  const b = eqUnit(shape, (k + 1) / FADE_KNOTS);
  return a + (b - a) * (f - k);
}

/**
 * Pure value of a ramp shape from (t0, v0) to (t1, v1) at time t, as the Web
 * Audio timeline evaluates the events ParamTrack issues: the oracle the track's
 * own sampling is checked against.
 */
function rampValue(shape: number, t0: number, v0: number, t1: number, v1: number, t: number, floor = EXP_FLOOR): number {
  if (t <= t0) return shape === SHAPE_SET ? (t < t0 ? v0 : v1) : (shape === SHAPE_EXP ? Math.max(v0, floor) : v0);
  if (t >= t1 || t1 <= t0) return v1;
  const x = (t - t0) / (t1 - t0);
  switch (shape) {
    case SHAPE_LINEAR: return v0 + (v1 - v0) * x;
    case SHAPE_EXP: {
      const a = Math.max(v0, floor), b = Math.max(v1, floor);
      return a * Math.pow(b / a, x);
    }
    case SHAPE_EQ_IN:
    case SHAPE_EQ_OUT: return v0 + (v1 - v0) * eqPiecewise(shape, x);
    default: return v1;
  }
}

const near = (a: number, b: number, eps = 1e-9, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

function sweep(track: ParamTrack, param: MockParam, from: number, to: number, eps = 1e-9): void {
  for (let i = 0; i <= 400; i++) {
    const t = from + ((to - from) * i) / 400;
    near(track.valueAt(t), param.at(t), eps, `t=${t}`);
  }
}

test('dB conversions round-trip', () => {
  near(dbToGain(-6.0206), 0.5, 1e-4);
  near(gainToDb(0.25), -12.0412, 1e-3);
  assert.equal(dbToGain(-300), 0);
});

test('linear ramp reaches the target exactly at the end time', () => {
  const p = new MockParam(1);
  const t = new ParamTrack(1);
  t.param = p as unknown as AudioParam;
  t.ramp(0.25, 0.5, 'linear', 1);
  near(t.valueAt(1), 1); near(t.valueAt(1.25), 0.625); near(t.valueAt(1.5), 0.25); near(t.valueAt(9), 0.25);
  sweep(t, p, 0, 3);
});

test('exponential ramp is linear in dB and can end at 0', () => {
  const p = new MockParam(1);
  const t = new ParamTrack(1);
  t.param = p as unknown as AudioParam;
  t.ramp(dbToGain(-20), 1, 'exponential', 0);
  near(gainToDb(t.valueAt(0.5)), -10, 1e-9);
  sweep(t, p, 0, 2);
  t.ramp(0, 1, 'exponential', 2);
  assert.equal(t.valueAt(3), 0);
  assert.equal(p.at(3.0001), 0);
  sweep(t, p, 2, 4, 1e-9);
});

test('equal-power pieces track sin/cos within 0.5 % and match the param', () => {
  for (let i = 0; i <= 100; i++) {
    const x = i / 100;
    near(rampValue(SHAPE_EQ_IN, 0, 0, 1, 1, x), Math.sin(x * Math.PI / 2), 0.005);
    near(rampValue(SHAPE_EQ_OUT, 0, 1, 1, 0, x), Math.cos(x * Math.PI / 2), 0.005);
    // Crossfade keeps power within 1 %.
    const a = rampValue(SHAPE_EQ_IN, 0, 0, 1, 1, x), b = rampValue(SHAPE_EQ_OUT, 0, 1, 1, 0, x);
    near(a * a + b * b, 1, 0.01);
  }
  const p = new MockParam(0);
  const t = new ParamTrack(0);
  t.param = p as unknown as AudioParam;
  t.ramp(1, 2, 'equal-power', 0.5);
  assert.equal(p.calls.filter(c => c.startsWith('lin')).length, FADE_KNOTS);
  sweep(t, p, 0, 3);
});

test('a ramp cut in the middle continues from the exact current value', () => {
  for (const curve of ['linear', 'exponential', 'equal-power'] as const) {
    const p = new MockParam(1);
    const t = new ParamTrack(1);
    t.param = p as unknown as AudioParam;
    t.ramp(0.1, 1, curve, 0);
    const mid = t.valueAt(0.37);
    t.ramp(0.8, 0.5, 'linear', 0.37);
    near(t.valueAt(0.37), mid, 1e-12, curve);
    // The param follows the original curve up to the cut, then the new ramp.
    sweep(t, p, 0, 1.5, 1e-9);
    near(p.at(0.87), 0.8);
  }
});

test('future scheduling keeps the running segment intact (ducking release)', () => {
  const p = new MockParam(1);
  const t = new ParamTrack(1);
  t.param = p as unknown as AudioParam;
  t.ramp(0.25, 0.2, 'exponential', 0);           // attack now
  t.ramp(1, 0.5, 'exponential', 2, 0.05);        // release scheduled later, now = 0.05
  near(t.valueAt(0.1), rampValue(SHAPE_EXP, 0, 1, 0.2, 0.25, 0.1), 1e-12);
  near(t.valueAt(1), 0.25); near(t.valueAt(2.5), 1);
  sweep(t, p, 0, 3);
  // A new voice before the release: hold at 0.25 by cancelling from 1.0.
  t.ramp(0.25, 0.2, 'exponential', 1.0, 1.0);
  near(t.valueAt(2.5), 0.25);
  // The mirror forgets segments that ended before `now`; compare from now on.
  sweep(t, p, 1.0, 3);
});

test('bind rewrites the remaining timeline into a fresh param', () => {
  const t = new ParamTrack(0);
  t.ramp(1, 1, 'linear', 0);
  t.ramp(0, 1, 'equal-power', 3, 0);
  const p = new MockParam(0.5);
  t.bind(p as unknown as AudioParam, 0.4);
  sweep(t, p, 0.4, 5);
  near(p.at(0.4), 0.4);
});

test('shapes have the documented endpoints', () => {
  for (const s of [SHAPE_LINEAR, SHAPE_EXP, SHAPE_EQ_IN, SHAPE_EQ_OUT]) {
    near(rampValue(s, 0, 0.5, 1, 0.75, 1), 0.75);
  }
});
