import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgePileGate } from '../../bench/physics2d/gate.ts';

const quality = { ok: true, dropped: 0 };
const timing = (meanMs: number) => ({ meanMs, medianMs: meanMs, p95Ms: meanMs });
const rows = [
  { engine: 'zorza', version: 'test', iterations: 32, quality, timedQuality: quality, timing: Array.from({ length: 9 }, () => timing(1)) },
  { engine: 'rapier', version: 'test', iterations: 4, quality, timedQuality: quality, timing: Array.from({ length: 9 }, () => timing(1.2)) },
];
const control = { calibration: [1, 1, 1, 1, 1], validation: [1, 1, 1, 1, 1] };
const scene = { name: 'pile' as const, rows, control };

test('the pile gate requires correctness with sleep disabled during timing', () => {
  const broken = { ...rows[0], timedQuality: { ok: false, dropped: 0 } };
  assert.equal(judgePileGate({ ...scene, rows: [broken, rows[1]] }).verdict, 'quality-fail');
});

test('the pile gate requires a validated A/A margin and nine timed pairs', () => {
  assert.equal(judgePileGate(scene).verdict, 'win');
  assert.equal(judgePileGate({ ...scene, control: { ...control, validation: [1, 1, 1, 1, 1.15] } }).verdict, 'incomplete');
  const shorter = { ...rows[0], timing: rows[0].timing.slice(1) };
  assert.equal(judgePileGate({ ...scene, rows: [shorter, rows[1]] }).verdict, 'incomplete');
});
