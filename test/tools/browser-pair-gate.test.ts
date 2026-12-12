import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controls, pairedBrowserGate } from '../../tools/bench/browser-pair-gate.ts';

function row(values: number[]) {
  return values.map(meanCpuMs => ({ meanCpuMs, firstFrameMs: 1, warmedCpuP99Ms: 1, cappedP99FrameIntervalMs: 16.7 }));
}
const constant = (n: number) => row(Array<number>(9).fill(n));

test('independent controls qualify a within-margin candidate', () => {
  const rows = Object.fromEntries(controls.map(mode => [mode, constant(10)]));
  const result = pairedBrowserGate({ ...rows, candidate: constant(10.3) }, 'candidate');
  assert.equal(result.margin, 0.05);
  assert.equal(result.passed, true);
});

test('a sign-test tie beyond the slowdown margin fails the no-regression gate', () => {
  const rows = Object.fromEntries(controls.map(mode => [mode, constant(10)]));
  const slower = row([12, 12, 12, 12, 12, 10, 10, 10, 10]);
  assert.equal(pairedBrowserGate({ ...rows, candidate: slower }, 'candidate').passed, false);
  assert.equal(pairedBrowserGate({ ...rows, d: slower, candidate: constant(10) }, 'candidate').margin, null);
});
