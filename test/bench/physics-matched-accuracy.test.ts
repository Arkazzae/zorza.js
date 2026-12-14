import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeWorkPerSceneStep, stepStatistics, withinAccuracy } from '../../bench/physics/matched.ts';
import { measureOverlaps } from '../../bench/physics/overlap.ts';
import type { RunResult } from '../../bench/physics/runner.ts';

const reference = {
  engine: 'jolt', scene: 'test', seed: 1, settings: {}, effective: {}, supported: true, complete: true, steps: 4, dynamicBodies: 1,
  lastSpawnStep: 0, firstImpact: 1, lastImpact: 1, asleepFrom: 3, restFrom: 3, awakeAtEnd: 0,
  finalMaxLinear: 0, finalMaxAngular: 0, checks: {}, peakJointGapMm: 10, hash: 'test',
  overlapsAtEnd: measureOverlaps([], []), overlapsAtStart: measureOverlaps([], []),
  lost: { throughFloor: 0, sunkIntoFloor: 0, throughWall: 0, overWall: 0, fellOff: 0 },
};

test('accuracy rejects excess depth, overlap pairs, escape, and joint separation independently', () => {
  assert.equal(withinAccuracy(reference, reference), true);
  assert.equal(withinAccuracy({ ...reference, peakJointGapMm: 10.11 }, reference), false);
  assert.equal(withinAccuracy({ ...reference, peakJointGapMm: null }, reference), false);
  assert.equal(withinAccuracy({ ...reference, lost: { ...reference.lost, overWall: 1 } }, reference), false);
  assert.equal(withinAccuracy({ ...reference, checks: { lostThroughFloor: 1 } }, reference), false);
  const overlaps = reference.overlapsAtEnd;
  assert.equal(withinAccuracy({ ...reference, overlapsAtEnd: { ...overlaps, maxDepth: 0.00011 } }, reference), false);
  assert.equal(withinAccuracy({ ...reference, overlapsAtEnd: { ...overlaps, over: { ...overlaps.over, '0.1mm': 1 } } }, reference), false);
});

test('analysis and timing must use the same trajectory, and step one is reported separately', () => {
  const timing: RunResult = {
    ...reference, version: 'test', stepMs: [12, 4, 6, 2], rayMs: null, rayHits: 0, buildMs: 99, firstStepMs: 12,
  };
  const analysis = { hash: timing.hash, firstImpact: 1, allAsleep: [0, 0, 0, 1] };
  const m = stepStatistics(timing, analysis);
  assert.deepEqual([m.meanMs, m.firstMs, m.meanAfterFirstMs], [6, 12, 4]);
  assert.deepEqual([m.activeSteps, m.activeMedianMs, m.activeP95Ms, m.settledMedianMs], [2, 4, 6, 2]);
  assert.throws(() => stepStatistics(timing, { ...analysis, hash: 'different' }), /diverged/);
});

test('candidate work accounts for how long the bodies remain active', () => {
  const settles = { steps: 120, narrow: 6_000, visits: 6_000, passes: 0 };
  const staysAwake = { steps: 600, narrow: 12_000, visits: 12_000, passes: 0 };
  assert.ok((settles.narrow + settles.visits) / settles.steps > (staysAwake.narrow + staysAwake.visits) / staysAwake.steps);
  assert.ok(activeWorkPerSceneStep(settles, 600) < activeWorkPerSceneStep(staysAwake, 600));
});

test('equal lateral losses qualify even when the final escape categories differ', () => {
  const overWall = { ...reference, lost: { ...reference.lost, overWall: 1 } };
  assert.equal(withinAccuracy({ ...reference, lost: { ...reference.lost, fellOff: 1 } }, overWall), true);
  assert.equal(withinAccuracy({ ...reference, lost: { ...reference.lost, fellOff: 1, throughWall: 1 } }, overWall), false);
  assert.equal(withinAccuracy({ ...reference, lost: { ...reference.lost, throughFloor: 1 } }, overWall), false);
});

test('ray accuracy includes nearest-hit distance as well as whether a hit was reported', () => {
  const ray = { tested: 25, maxErrorMm: 0.01, hitMismatches: 0 };
  const measured = { ...reference, rayAccuracy: ray };
  assert.equal(withinAccuracy(measured, measured), true);
  assert.equal(withinAccuracy(reference, measured), false);
  assert.equal(withinAccuracy({ ...measured, rayAccuracy: { ...ray, maxErrorMm: 0.101 } }, measured), false);
  assert.equal(withinAccuracy({ ...measured, rayAccuracy: { ...ray, hitMismatches: 1 } }, measured), false);
});
