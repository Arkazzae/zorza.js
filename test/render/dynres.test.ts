// Dynamic-resolution controller against synthetic GPU-time traces. GPU cost is
// modelled as fixed + per-pixel (scale²) work plus deterministic noise, and
// every measurement arrives LATENCY frames after the frame it timed, tagged
// with that frame's scale, as the timestamp readback does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDynRes, dynResFrame, dynResSample, DYNRES_STEP, type DynResConfig } from '../../src/render/post-dynres.ts';
import { createRng } from '../../src/core/math/scalar.ts';

const LATENCY = 3;

interface Run { scales: number[]; costs: number[]; changes: number[] }

/** Runs `frames` frames; cost(frame, scale) gives the GPU ms of that frame. */
function simulate(cfg: DynResConfig, start: number, frames: number, cost: (frame: number, scale: number) => number): Run {
  const st = createDynRes(start);
  const scales: number[] = [], costs: number[] = [], changes: number[] = [];
  for (let f = 0; f < frames; f++) {
    scales.push(st.scale);
    costs.push(cost(f, st.scale));
    const measured = f - LATENCY;
    if (measured >= 0 && dynResSample(st, cfg, costs[measured], scales[measured])) changes.push(f);
  }
  return { scales, costs, changes };
}

const cfg = (minScale: number, maxScale: number, targetMs: number): DynResConfig => ({ minScale, maxScale, targetMs });

test('converges into the hold band [0.8, 1] × target and stays there', () => {
  const rng = createRng(7);
  // 2 ms fixed + 20 ms × scale² (22 ms at full resolution), ±5 % noise.
  const run = simulate(cfg(0.5, 1, 14), 1, 3000, (_, s) => (2 + 20 * s * s) * (0.95 + 0.1 * rng()));
  const settled = run.changes.filter(f => f > 300);
  assert.equal(settled.length, 0, `no changes after settling (changes at ${run.changes.join(', ')})`);
  const s = run.scales[2999];
  const mean = 2 + 20 * s * s;
  assert.ok(mean <= 14 && mean >= 0.8 * 14 * 0.97, `settled at scale ${s}, ${mean.toFixed(2)} ms`);
  assert.ok(run.changes[0] < 20, 'reacts within a few frames of overload');
  assert.ok(Math.abs(s / DYNRES_STEP - Math.round(s / DYNRES_STEP)) < 1e-6, 'scales are whole steps');
});

test('does not oscillate under heavy noise and single-frame spikes', () => {
  const rng = createRng(11);
  const run = simulate(cfg(0.5, 1, 14), 1, 6000, (f, s) => {
    const spike = f % 97 === 0 ? 2.5 : 1;
    return (1 + 16 * s * s) * (0.8 + 0.4 * rng()) * spike;
  });
  assert.ok(run.changes.length <= 6, `${run.changes.length} changes in 6000 frames`);
  // No A→B→A flip within a second anywhere in the run.
  for (let i = 2; i < run.changes.length; i++) {
    const a = run.scales[run.changes[i - 2]], b = run.scales[run.changes[i]];
    assert.ok(!(a === b && run.changes[i] - run.changes[i - 2] < 60), `flip back at frame ${run.changes[i]}`);
  }
});

test('clamps to the knob bounds', () => {
  const heavy = simulate(cfg(0.6, 0.85, 14), 0.85, 2000, () => 80);
  assert.equal(heavy.scales[1999], 0.6, 'never below minScale');
  assert.ok(heavy.scales.every(s => s >= 0.6 && s <= 0.85));
  const light = simulate(cfg(0.6, 0.85, 14), 0.85, 2000, () => 3);
  assert.equal(light.changes.length, 0, 'already at maxScale with headroom: nothing to do');
  assert.ok(light.scales.every(s => s === 0.85));
});

test('drops under a load step and recovers to full resolution when the load goes away', () => {
  const rng = createRng(3);
  const run = simulate(cfg(0.5, 1, 14), 1, 4000, (f, s) => {
    const heavy = f >= 1000 && f < 2500;
    return (2 + (heavy ? 30 : 6) * s * s) * (0.97 + 0.06 * rng());
  });
  assert.equal(run.scales[999], 1, 'light load: full resolution');
  const low = Math.min(...run.scales.slice(1000, 2500));
  assert.ok(low < 0.75 && low >= 0.5, `heavy load drops the scale (lowest ${low})`);
  const lateHeavy = run.scales[2499];
  assert.ok(2 + 30 * lateHeavy * lateHeavy <= 14, 'in budget before the load ends');
  const back = run.scales.findIndex((s, f) => f >= 2500 && s === 1);
  assert.ok(back > 2500 && back < 2500 + 600, `back at full resolution ${back - 2500} frames after the load ended`);
});

test('ignores samples rendered at a scale it has already left', () => {
  const st = createDynRes(1);
  const c = cfg(0.5, 1, 14);
  for (let i = 0; i < 10; i++) dynResSample(st, c, 40, 1);
  const after = st.scale;
  assert.ok(after < 1, 'stepped down on real over-budget samples');
  for (let i = 0; i < 100; i++) assert.equal(dynResSample(st, c, 40, 1), false, 'stale samples (old scale) do nothing');
  assert.equal(st.scale, after);
});

test('frame-time fallback: steps down on missed refreshes, probes upward with exponential back-off', () => {
  // 60 Hz display: a frame takes one refresh when GPU work fits, two when it does not.
  const c = cfg(0.5, 1, 14);
  const st = createDynRes(1);
  const scales: number[] = [];
  let changes = 0;
  for (let f = 0; f < 20000; f++) {
    const gpu = 24 * st.scale * st.scale; // over 16.7 ms above scale ≈ 0.83
    const interval = gpu <= 16.67 ? 16.67 : 33.33;
    if (dynResFrame(st, c, interval)) changes++;
    scales.push(st.scale);
  }
  const last = scales.slice(-2000);
  assert.ok(Math.max(...last) <= 0.9 && Math.min(...last) >= 0.7, `hovers near the largest scale that fits (${Math.min(...last)}–${Math.max(...last)})`);
  assert.ok(changes < 40, `${changes} changes in 20000 frames: back-off keeps probes rare`);
  const missing = last.filter(s => 24 * s * s > 16.67).length;
  assert.ok(missing / last.length < 0.05, 'over-budget scales are visited only briefly');
});

test('frame-time fallback recovers full resolution after the load goes away', () => {
  const c = cfg(0.5, 1, 14);
  const st = createDynRes(1);
  let recoveredAt = -1;
  for (let f = 0; f < 30000; f++) {
    const gpu = (f < 10000 ? 24 : 8) * st.scale * st.scale;
    dynResFrame(st, c, gpu <= 16.67 ? 16.67 : 33.33);
    if (f >= 10000 && recoveredAt < 0 && st.scale === 1) recoveredAt = f - 10000;
  }
  assert.ok(recoveredAt >= 0 && recoveredAt < 4000, `recovered ${recoveredAt} frames after the load dropped`);
  assert.equal(st.scale, 1);
});

test('frame-time fallback ignores the odd dropped frame of a busy machine', () => {
  const rng = createRng(5);
  const c = cfg(0.5, 1, 14);
  const st = createDynRes(1);
  let changes = 0;
  for (let f = 0; f < 20000; f++) {
    // Light GPU load; 5 % of frames miss a refresh for unrelated reasons.
    if (dynResFrame(st, c, rng() < 0.05 ? 33.33 : 16.67)) changes++;
  }
  assert.equal(changes, 0);
  assert.equal(st.scale, 1);
});

test('the scale climbs again after a level has loaded, with and without GPU timings', () => {
  // Five seconds of 100 ms frames, then a light level: 6 ms of GPU work at full size, 60 frames a second.
  const c = cfg(0.5, 1, 14);
  const timed = createDynRes(1), untimed = createDynRes(1);
  for (let f = 0; f < 50; f++) { dynResSample(timed, c, 100, timed.scale); dynResFrame(untimed, c, 100); }
  assert.deepEqual([timed.scale < 1, untimed.scale < 1], [true, true]);
  let timedAfter = -1, untimedAfter = -1;
  for (let f = 0; f < 3000; f++) {
    dynResSample(timed, c, 6 * timed.scale * timed.scale, timed.scale);
    dynResFrame(untimed, c, 16.67);
    if (timedAfter < 0 && timed.scale === 1) timedAfter = f;
    if (untimedAfter < 0 && untimed.scale === 1) untimedAfter = f;
  }
  assert.ok(timedAfter >= 0 && timedAfter < 300, `full again after ${timedAfter} samples`);
  // Without timings only probes find headroom: five steps of 120 clean frames each, and the block the load left.
  assert.ok(untimedAfter >= 0 && untimedAfter < 1500, `full again after ${untimedAfter} frames`);
});
