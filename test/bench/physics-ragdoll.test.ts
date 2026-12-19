import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ragdollReport, ragdollSampler } from '../../bench/physics/ragdoll-gate.ts';
import { buildPhysicsScene, type PBody } from '../../bench/physics/scenes.ts';

test('a capsule that returns above the floor before sampling still counts once', () => {
  const scene = buildPhysicsScene('ragdolls');
  scene.bodies = [{ dynamic: true, mass: 1, shape: { kind: 'capsule', hh: 0.2, r: 0.05 }, p: [0, 1, 0], q: [0, 0, 0, 1] }];
  scene.joints = [];
  let step = 0;
  const { stats, observe } = ragdollSampler(scene, {
    pose(_, out) {
      // Same centre, different upper support. Only the horizontal capsule clears the plane.
      const horizontal = step === 7 || step === 8;
      out.set([0, step <= 8 ? -0.1 : 1, 0, 0, 0, horizontal ? Math.SQRT1_2 : 0, horizontal ? Math.SQRT1_2 : 1]);
    },
  });
  for (step = 1; step <= 900; step++) {
    observe();
    assert.equal(stats.floor, step < 7 ? 0 : 1);
    assert.equal(stats.samples, Math.max(0, Math.floor((step - 600) / 10)));
  }
});

test('the late peak excludes linked pairs and survives a clear final step', () => {
  const scene = buildPhysicsScene('ragdolls');
  scene.bodies = [0, 1, 2].map<PBody>(() => ({
    dynamic: true, mass: 1, shape: { kind: 'box', hx: 0.5, hy: 0.5, hz: 0.5 }, p: [0, 1, 0], q: [0, 0, 0, 1],
  }));
  scene.joints = [{ a: 0, b: 1, anchor: [0, 1, 0], noContact: true }];
  let step = 0;
  const { stats, observe } = ragdollSampler(scene, {
    pose(i, out) { out.set([i < 2 ? 0 : step === 610 ? 0.75 : 2, 1, 0, 0, 0, 0, 1]); },
  });
  for (step = 1; step <= 900; step++) observe();
  assert.equal(stats.sampledMm, 250);
  assert.equal(stats.endMm, 0);
});

test('only an explicit six-seed check judges medians and the worst floor loss', () => {
  const rows = [6, 5, 4, 3, 2, 1].map(seed => ({
    seed, revision: 'a'.repeat(40), node: process.version, hash: '0123abcd', complete: true,
    steps: 900, dynamicBodies: 440, samples: 30, awake: 40, floor: 0,
    gapMm: seed <= 4 ? 2.275 : 8, endMm: 0.0499, sampledMm: 0.1054,
    swing: 0.000177, twist: 0.000171, peakSwing: 0.2, peakTwist: 0.3,
  }));
  const report = ragdollReport(rows);
  assert.ok(report.complete && !('pass' in report));
  assert.ok(report.metrics.every(m => !('limit' in m) && !('pass' in m)));
  assert.equal(ragdollReport(rows, true).pass, true);
  rows[0].floor = 1;
  assert.equal(ragdollReport(rows, true).pass, false);
  rows[0].floor = 0;
  rows[2].gapMm += 0.001;
  assert.equal(ragdollReport(rows, true).pass, false);
  assert.throws(() => ragdollReport(rows.slice(1)), /one run/);
  assert.throws(() => ragdollReport([...rows.slice(1), rows[1]]), /one run/);
  assert.throws(() => ragdollReport([{ ...rows[0], samples: 29 }, ...rows.slice(1)]), /incomplete/);
  assert.throws(() => ragdollReport([{ ...rows[0], revision: 'b'.repeat(40) }, ...rows.slice(1)]), /mixed/);
});
