// Mirrored AudioParam automation.
//
// Every gain, frequency and fade the engine drives goes through a ParamTrack:
// it schedules sample-accurate events on the AudioParam and keeps an exact
// JavaScript model of the same timeline. The model answers "what is the value
// at time t" without reading `param.value` (which lags and is wrong for
// future times), so the engine can:
//   - cancel a ramp in the middle and continue from the exact current value on
//     every browser (a portable cancelAndHoldAtTime),
//   - estimate audibility for voice stealing and virtualisation,
//   - move a voice's fade state to another channel (virtual voices),
//   - be tested in Node against a mocked AudioParam.
//
// Only setValueAtTime, linearRampToValueAtTime and exponentialRampToValueAtTime
// are used. Equal-power fades are issued as FADE_KNOTS linear pieces instead of
// setValueCurveAtTime, because curves cannot be truncated or overlapped
// (setValueAtTime inside a curve throws) and the pieces are within 0.5 % of
// the true sine.

export type Curve = 'linear' | 'exponential' | 'equal-power';

export const SHAPE_SET = 0;
export const SHAPE_LINEAR = 1;
export const SHAPE_EXP = 2;
export const SHAPE_EQ_IN = 3;   // rising equal-power: a + (b − a)·sin(xπ/2)
export const SHAPE_EQ_OUT = 4;  // falling equal-power: b + (a − b)·cos(xπ/2)

/** Linear pieces per equal-power fade. */
export const FADE_KNOTS = 16;
/** Default floor for exponential ramps (−80 dB): exponential ramps cannot reach 0. */
export const EXP_FLOOR = 1e-4;
const MAX_SEGMENTS = 8;

export function dbToGain(db: number): number {
  return db <= -200 ? 0 : Math.pow(10, db / 20);
}

export function gainToDb(gain: number): number {
  return gain <= 1e-10 ? -200 : 20 * Math.log10(gain);
}

export function curveShape(curve: Curve, from: number, to: number): number {
  if (curve === 'linear') return SHAPE_LINEAR;
  if (curve === 'exponential') return SHAPE_EXP;
  return to >= from ? SHAPE_EQ_IN : SHAPE_EQ_OUT;
}

/** The unit equal-power shape at knot k of FADE_KNOTS (0..1 rising). */
function eqUnit(shape: number, x: number): number {
  // Rising: sin(xπ/2) from 0 to 1. Falling: 1 − cos(xπ/2) so that
  // v = b + (a − b)·cos(xπ/2) = a + (b − a)·(1 − cos(xπ/2)).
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
 * Audio timeline evaluates the events this module issues. Used by tests and by
 * code that needs a curve without a track.
 */
export function rampValue(shape: number, t0: number, v0: number, t1: number, v1: number, t: number, floor = EXP_FLOOR): number {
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

/**
 * One AudioParam (or none: a voice that is virtual keeps its fade state in a
 * detached track) plus the mirror of everything scheduled on it.
 */
export class ParamTrack {
  param: AudioParam | null = null;
  /** Value before the first segment. */
  base: number;
  readonly floor: number;
  n = 0;
  readonly t0 = new Float64Array(MAX_SEGMENTS);
  readonly t1 = new Float64Array(MAX_SEGMENTS);
  readonly v0 = new Float64Array(MAX_SEGMENTS);
  readonly v1 = new Float64Array(MAX_SEGMENTS);
  /** Truncation time (a later operation cut the segment); Infinity when whole. */
  readonly cut = new Float64Array(MAX_SEGMENTS);
  readonly shape = new Uint8Array(MAX_SEGMENTS);

  constructor(initial: number, floor = EXP_FLOOR) {
    this.base = initial;
    this.floor = floor;
  }

  private segEnd(i: number): number {
    return Math.min(this.t1[i], this.cut[i]);
  }

  private segValue(i: number, t: number): number {
    const s = this.shape[i];
    if (s === SHAPE_SET) return this.v1[i];
    const te = this.segEnd(i);
    const tt = t > te ? te : t;
    if (s === SHAPE_EXP && this.v1[i] === 0 && tt >= this.t1[i]) return 0;
    return rampValue(s, this.t0[i], this.v0[i], this.t1[i], this.v1[i], tt, this.floor);
  }

  /** Result of the last sample(). */
  current = 0.5;

  /** Value of the scheduled timeline at time t. */
  valueAt(t: number): number {
    this.sample(t);
    return this.current;
  }

  /**
   * Writes the value at time t into `current`. The per-frame paths use this
   * form: a double returned from a call V8 does not inline is boxed in a new
   * HeapNumber, a double stored in a field is updated in place.
   */
  sample(t: number): void {
    let i = this.n - 1;
    while (i >= 0 && this.t0[i] > t) i--;
    if (i < 0) this.current = this.base; else this.sampleSeg(i, t);
  }

  /** Writes segment i's value at time t (clamped to its end or cut) into `current`. */
  private sampleSeg(i: number, t: number): void {
    const s = this.shape[i], v1 = this.v1[i];
    if (s === SHAPE_SET) { this.current = v1; return; }
    const t0 = this.t0[i], t1 = this.t1[i], c = this.cut[i];
    const te = t1 < c ? t1 : c;
    const tt = t > te ? te : t;
    const fl = this.floor, v0 = this.v0[i];
    if (tt >= t1 || t1 <= t0) { this.current = s === SHAPE_EXP && v1 === 0 ? 0 : v1; return; }
    if (tt <= t0) { this.current = s === SHAPE_EXP ? (v0 > fl ? v0 : fl) : v0; return; }
    const x = (tt - t0) / (t1 - t0);
    if (s === SHAPE_LINEAR) { this.current = v0 + (v1 - v0) * x; return; }
    if (s === SHAPE_EXP) {
      const a = v0 > fl ? v0 : fl, b = v1 > fl ? v1 : fl;
      this.current = a * Math.pow(b / a, x);
      return;
    }
    // Equal-power: linear interpolation between the knots that were issued.
    const f = x * FADE_KNOTS, k = Math.floor(f);
    const q0 = k / FADE_KNOTS, q1 = (k + 1) / FADE_KNOTS, h = Math.PI * 0.5;
    const u0 = s === SHAPE_EQ_IN ? Math.sin(q0 * h) : 1 - Math.cos(q0 * h);
    const u1 = s === SHAPE_EQ_IN ? Math.sin(q1 * h) : 1 - Math.cos(q1 * h);
    this.current = v0 + (v1 - v0) * (u0 + (u1 - u0) * (f - k));
  }

  /** Value once everything scheduled has finished. */
  finalValue(): number {
    return this.n === 0 ? this.base : this.segValue(this.n - 1, Infinity);
  }

  /** Time at which the last scheduled change completes (−Infinity when idle). */
  endTime(): number {
    return this.n === 0 ? -Infinity : this.segEnd(this.n - 1);
  }

  /** Drops segments that are entirely before `now`. */
  prune(now: number): void {
    // Segments never overlap, so once segment 0 has ended its end value is
    // what holds until segment 1 (if any) begins.
    while (this.n > 0 && (this.t1[0] < this.cut[0] ? this.t1[0] : this.cut[0]) <= now) {
      this.sampleSeg(0, Infinity);
      this.base = this.current;
      this.shift();
    }
  }

  private shift(): void {
    for (let i = 1; i < this.n; i++) {
      this.t0[i - 1] = this.t0[i]; this.t1[i - 1] = this.t1[i];
      this.v0[i - 1] = this.v0[i]; this.v1[i - 1] = this.v1[i];
      this.cut[i - 1] = this.cut[i]; this.shape[i - 1] = this.shape[i];
    }
    this.n--;
  }

  /**
   * Cancels everything at or after `at`, keeping the value the timeline had
   * at `at`, which is left in `current`. `now` (the context time) defaults to `at`;
   * pass it when `at` is in the future.
   */
  hold(at: number, now = at): void {
    // Pruning with a future `at` would lose segments that are still running now.
    this.prune(now < at ? now : at);
    this.sample(at);
    const v = this.current;
    // Drop segments that start at or after `at`.
    while (this.n > 0 && this.t0[this.n - 1] >= at) this.n--;
    let cutIndex = -1;
    if (this.n > 0) {
      const i = this.n - 1;
      if (this.shape[i] !== SHAPE_SET && (this.t1[i] < this.cut[i] ? this.t1[i] : this.cut[i]) > at) { this.cut[i] = at; cutIndex = i; }
    }
    const p = this.param;
    if (p) {
      p.cancelScheduledValues(at);
      if (cutIndex >= 0) {
        // The ramp event that spanned `at` was removed; end it exactly at `at`.
        // For linear, exponential and the linear pieces of an equal-power fade
        // this reproduces the original curve up to `at`.
        if (this.shape[cutIndex] === SHAPE_EXP) p.exponentialRampToValueAtTime(Math.max(v, this.floor), at);
        else p.linearRampToValueAtTime(v, at);
      }
      p.setValueAtTime(v, at);
    }
    // `current` keeps the held value for the caller (no boxed return).
    this.current = v;
  }

  /** Sets the value at `at`, cancelling later automation. */
  set(value: number, at: number, now = at): void {
    this.hold(at, now);
    this.push(at, at, value, value, SHAPE_SET);
    if (this.param) this.param.setValueAtTime(value, at);
  }

  /**
   * Ramps from the timeline's value at `at` to `target` over `duration`
   * seconds. Cancels later automation first.
   */
  ramp(target: number, duration: number, curve: Curve, at: number, now = at): void {
    if (!(duration > 0)) { this.set(target, at, now); return; }
    this.hold(at, now);
    const from = this.current;
    const shape = curveShape(curve, from, target);
    this.push(at, at + duration, from, target, shape);
    if (this.param) this.issue(this.n - 1, at);
  }

  private push(t0: number, t1: number, v0: number, v1: number, shape: number): void {
    if (this.n === MAX_SEGMENTS) {
      // Collapse the oldest segment into the base value. Only reachable when
      // a caller schedules more than MAX_SEGMENTS changes ahead of time.
      this.base = this.segValue(0, Infinity);
      this.shift();
    }
    const i = this.n++;
    this.t0[i] = t0; this.t1[i] = t1; this.v0[i] = v0; this.v1[i] = v1;
    this.cut[i] = Infinity; this.shape[i] = shape;
  }

  /** Issues segment i on the param from time `from` (inside or at its start). */
  private issue(i: number, from: number): void {
    const p = this.param!;
    const s = this.shape[i];
    const t0 = this.t0[i], t1 = this.t1[i], c = this.cut[i];
    const end = t1 < c ? t1 : c;
    if (s === SHAPE_SET) { p.setValueAtTime(this.v1[i], from > t0 ? from : t0); return; }
    const start = from > t0 ? from : t0;
    this.sampleSeg(i, end);
    const vEnd = this.current;
    if (start >= end) { p.setValueAtTime(vEnd, start); return; }
    this.sampleSeg(i, start);
    const vStart = this.current;
    const fl = this.floor;
    if (s === SHAPE_LINEAR) {
      p.setValueAtTime(vStart, start);
      p.linearRampToValueAtTime(vEnd, end);
    } else if (s === SHAPE_EXP) {
      p.setValueAtTime(vStart > fl ? vStart : fl, start);
      const whole = end >= t1, v1 = this.v1[i];
      const target = whole ? v1 : vEnd;
      p.exponentialRampToValueAtTime(target > fl ? target : fl, end);
      if (whole && v1 === 0) p.setValueAtTime(0, end);
    } else {
      p.setValueAtTime(vStart, start);
      const d = t1 - t0, v0 = this.v0[i], v1 = this.v1[i];
      for (let k = 1; k <= FADE_KNOTS; k++) {
        const tk = t0 + (d * k) / FADE_KNOTS;
        if (tk <= start) continue;
        if (tk >= end) { p.linearRampToValueAtTime(vEnd, end); break; }
        p.linearRampToValueAtTime(v0 + (v1 - v0) * eqUnit(s, k / FADE_KNOTS), tk);
      }
    }
  }

  /**
   * Attaches a param and writes the timeline into it from `now` on: used when a
   * channel is (re)bound to a voice whose fade state lives in this track.
   */
  bind(param: AudioParam, at: number): void {
    // Events before `at` stay: a channel taken over from a stolen voice keeps
    // that voice's declick ramp, which ends just before `at`.
    this.param = param;
    param.cancelScheduledValues(at);
    param.setValueAtTime(this.valueAt(at), at);
    for (let i = 0; i < this.n; i++) {
      if (this.segEnd(i) <= at && this.shape[i] !== SHAPE_SET) continue;
      if (this.shape[i] === SHAPE_SET && this.t0[i] <= at) continue;
      this.issue(i, at);
    }
  }

  unbind(): void {
    this.param = null;
  }

  /** Forgets all automation and sets a plain value (param untouched unless `at` is given). */
  reset(value: number, at = -1): void {
    this.n = 0;
    this.base = value;
    if (this.param && at >= 0) {
      this.param.cancelScheduledValues(0);
      this.param.setValueAtTime(value, at);
    }
  }
}
