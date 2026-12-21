// Verdicts of the paired benchmark (tools/bench/ab-verdict.ts) with hand-worked figures: an injected slowdown, an
// unchanged build, a noisy series, a missing timer, a software adapter and unmatched inputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nearestRank, noiseOf, pairedDeltas, spread } from '../../tools/bench/ab-stats.ts';
import {
  inputProblems, judgeChange, judgeLimit, overallVerdict, runMetric, worstVerdict, EXIT_CODE, type RunSample,
} from '../../tools/bench/ab-verdict.ts';
import { INPUTS, pairs, sample } from './ab-fixtures.ts';

/** Nearest rank from its definition, in integers: the smallest sample with at least p % of samples at or below it. */
const byDefinition = (values: number[], p: number): number =>
  Math.min(...values.filter(x => values.filter(v => v <= x).length * 100 >= p * values.length));

test('p50, p95 and p99 agree with an independent nearest-rank computation', () => {
  let state = 12345;
  const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
  for (const n of [1, 2, 20, 30, 99, 100, 101, 300]) {
    const values = Array.from({ length: n }, () => Math.round(random() * 500) / 10);
    for (const p of [50, 95, 99]) assert.equal(nearestRank(values, p), byDefinition(values, p), `p${p} of ${n}`);
  }
  // 1..100: the rank is the percentage itself. 1..20: ranks 10, 19, 20.
  const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => n - i);
  assert.deepEqual([50, 95, 99].map(p => nearestRank(upTo(100), p)), [50, 95, 99]);
  assert.deepEqual([50, 95, 99].map(p => nearestRank(upTo(20), p)), [10, 19, 20]);
  assert.ok(Number.isNaN(nearestRank([], 95)));
});

test('paired deltas, their dispersion and the A/A noise', () => {
  const d = pairedDeltas([10, 10, 10, 10, null, 0], [11, 9, 10, 12, 5, 3]);
  assert.deepEqual(d.map(p => p.delta), [1, -1, 0, 2]);
  assert.deepEqual(d.map(p => p.ratio), [0.1, -0.1, 0, 0.2]);
  const s = spread(d.map(p => p.delta));
  assert.deepEqual([s.median, s.mean, s.min, s.max, s.mad], [0.5, 0.5, -1, 2, 1]);
  assert.ok(Math.abs(s.stdev - Math.sqrt((0.25 + 2.25 + 0.25 + 2.25) / 3)) < 1e-12);
  assert.deepEqual(noiseOf(d), { ratio: 0.2, delta: 2, pairs: 4 });
  assert.equal(noiseOf([]), null);
});

const QUIET = { ratio: 0.01, delta: 0.05, pairs: 5 };

test('an injected slowdown fails; an unchanged build passes the budget and is inconclusive without one', () => {
  const slow = pairs([5, 5.02, 4.98, 5.01, 5], [6, 6.02, 5.97, 6.01, 6]);
  const failed = judgeChange('cpuP95Ms', slow, QUIET, 0.03);
  assert.equal(failed.verdict, 'fail');
  assert.equal(failed.change, 'slower');
  assert.equal(failed.baseline, 5);
  assert.equal(failed.candidate, 6);
  assert.equal(overallVerdict([failed], []), 'fail');
  assert.equal(judgeChange('cpuP95Ms', slow, QUIET, null).verdict, 'fail');

  const same = pairs([5, 5.02, 4.98, 5.01, 5], [5.01, 5, 5, 4.99, 5.02]);
  const budget = judgeChange('cpuP95Ms', same, QUIET, 0.03);
  assert.equal(budget.verdict, 'pass');
  assert.equal(budget.change, 'within-noise');
  assert.equal(overallVerdict([budget], []), 'pass');
  const experiment = judgeChange('cpuP95Ms', same, QUIET, null);
  assert.equal(experiment.verdict, 'inconclusive');
  assert.match(experiment.detail, /change within noise/);
  assert.equal(overallVerdict([experiment], []), 'inconclusive');

  const faster = judgeChange('cpuP95Ms', pairs([5, 5, 5, 5, 5], [4, 4, 4, 4, 4.1]), QUIET, null);
  assert.deepEqual([faster.verdict, faster.change], ['pass', 'faster']);
});

test('a noisy series is inconclusive, not a pass or a fail', () => {
  const noisy = pairs([5, 5, 5, 5, 5], [6.5, 4, 5.6, 4.4, 5.1]);
  assert.equal(judgeChange('cpuP95Ms', noisy, { ratio: 0.25, delta: 1, pairs: 5 }, 0.03).verdict, 'inconclusive');
  assert.equal(judgeChange('cpuP95Ms', noisy, { ratio: 0.25, delta: 1, pairs: 5 }, null).verdict, 'inconclusive');
  // Identical results under noise larger than the allowance cannot show that a 3 % breach is absent.
  const flat = pairs([5, 5, 5, 5, 5], [5, 5, 5, 5, 5]);
  assert.equal(judgeChange('cpuP95Ms', flat, { ratio: 0.25, delta: 1, pairs: 5 }, 0.03).verdict, 'inconclusive');
  // An absolute limit the runs straddle.
  assert.equal(judgeLimit('cpuP95Ms', 5.1, noisy).verdict, 'inconclusive');
  assert.equal(judgeLimit('cpuP95Ms', 7, noisy).verdict, 'pass');
  assert.equal(judgeLimit('cpuP95Ms', 3, noisy).verdict, 'fail');
});

test('a missing timer and too few samples are incomplete, never a zero cost', () => {
  const runs = pairs([5, 5, 5, 5, 5], [5, 5, 5, 5, 5]).map(r => ({ ...r, frames: { ...r.frames!, gpu: null } }));
  assert.equal(runMetric(runs[0], 'gpuSpanP95Ms'), null);
  for (const result of [judgeLimit('gpuSpanP95Ms', 12, runs), judgeChange('gpuSpanP95Ms', runs, QUIET, 0.03)]) {
    assert.equal(result.verdict, 'incomplete');
    assert.equal(result.candidate, null);
    assert.match(result.detail, /missing gpuSpanP95Ms .*no timer/);
    assert.equal(overallVerdict([result, judgeLimit('cpuP95Ms', 10, runs)], []), 'incomplete');
  }
  // A window that lost most of its GPU samples is no measurement either.
  const half: RunSample = { ...runs[0], frames: { ...runs[0].frames!, gpu: Array.from({ length: 49 }, () => 1) } };
  assert.equal(runMetric(half, 'gpuSpanP95Ms'), null);

  const four = pairs([5, 5, 5, 5], [5, 5, 5, 5]);
  assert.equal(judgeChange('cpuP95Ms', four, QUIET, 0.03).verdict, 'incomplete');
  assert.equal(judgeLimit('cpuP95Ms', 10, four).verdict, 'incomplete');
  const noEstimate = judgeChange('cpuP95Ms', pairs([5, 5, 5, 5, 5], [9, 9, 9, 9, 9]), null, 0.03);
  assert.equal(noEstimate.verdict, 'incomplete');
  assert.match(noEstimate.detail, /A\/A noise/);
});

test('counters are exact: one run over a limit fails', () => {
  const runs = pairs([5, 5, 5, 5, 5], [5, 5, 5, 5, 5]);
  runs[3].counts!.gpuErrors = 1;
  assert.equal(judgeLimit('gpuErrors', 0, runs).verdict, 'fail');
  assert.equal(judgeLimit('lateCompiles', 0, runs).verdict, 'pass');
  assert.equal(judgeLimit('drawCallsMax', 399, runs).verdict, 'fail');
  assert.equal(judgeLimit('peakTrackedGpuMiB', 100, runs).verdict, 'pass');
});

test('unmatched inputs, a software adapter and failed runs make the verdict incomplete', () => {
  const runs = pairs([5, 5, 5, 5, 5], [6, 6, 6, 6, 6]);
  const breach = judgeChange('cpuP95Ms', runs, QUIET, 0.03);
  assert.deepEqual(inputProblems(runs, { hardware: true }), []);

  const other = pairs([5, 5, 5, 5, 5], [6, 6, 6, 6, 6], { inputs: { ...INPUTS, browser: 'Chrome/2', width: 1280 } });
  const unmatched = inputProblems(other, { hardware: true });
  assert.ok(unmatched.some(p => p.includes("unmatched input 'browser'")) && unmatched.some(p => p.includes("unmatched input 'width'")));
  assert.equal(overallVerdict([breach], unmatched), 'incomplete');

  const software = pairs([5, 5, 5, 5, 5], [5, 5, 5, 5, 5], { inputs: { ...INPUTS, software: true } });
  assert.ok(inputProblems(software, { hardware: true }).includes('software adapter in a hardware run'));
  assert.ok(!inputProblems(software, { hardware: false }).includes('software adapter in a hardware run'));

  // The experiment's variable differs between the sides and only there.
  const tiers = pairs([5, 5, 5, 5, 5], [6, 6, 6, 6, 6], { inputs: { ...INPUTS, quality: 'low' } });
  assert.deepEqual(inputProblems(tiers, { hardware: true, variable: 'quality' }), []);
  assert.equal(inputProblems(tiers, { hardware: true }).length, 1);
  tiers[0].inputs = { ...INPUTS, quality: 'ultra' };
  assert.ok(inputProblems(tiers, { hardware: true, variable: 'quality' }).some(p => p.includes('within the base runs')));

  const failed: RunSample = { ...sample(5), ok: false, error: 'blank frame', side: 'base', pair: 5, phase: 'ab' };
  assert.deepEqual(inputProblems([...runs, failed], { hardware: true }), ['a base run failed: blank frame']);
});

test('only a complete pass is a success', () => {
  assert.deepEqual([worstVerdict(['pass', 'pass']), worstVerdict(['pass', 'inconclusive']), worstVerdict(['inconclusive', 'incomplete']),
    worstVerdict(['incomplete', 'fail']), worstVerdict([])], ['pass', 'inconclusive', 'incomplete', 'fail', 'incomplete']);
  assert.equal(overallVerdict([], []), 'incomplete');
  assert.equal(EXIT_CODE.pass, 0);
  assert.ok([EXIT_CODE.fail, EXIT_CODE.inconclusive, EXIT_CODE.incomplete].every(code => code !== 0 && code !== 2));
});
