import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qualificationSettings, qualifyConfiguration } from '../../bench/physics/qualification.ts';
import type { Settings } from '../../bench/physics/runner.ts';

const passed = { version: 'test', supported: true, checks: { pass: true }, effective: { substeps: 4 }, hash: '0123' };

test('physics qualification requires both stacks and the CCD scene to pass', () => {
  const settings = { substeps: 4 };
  const good = qualifyConfiguration(settings, () => passed);
  assert.equal(good.eligible, true);
  assert.deepEqual(good.trials.map(t => t.scene), ['cylinderstack20', 'boxstack10', 'disc-ccd']);
  assert.deepEqual(good.trials[0].outcome, { status: 'pass', version: 'test', checks: passed.checks, effective: passed.effective, hash: '0123' });

  const bad = qualifyConfiguration(settings, scene => scene === 'cylinderstack20'
    ? { ...passed, checks: { pass: false } }
    : scene === 'boxstack10' ? { error: 'adapter failed' } : { ...passed, supported: false, note: 'no CCD' });
  assert.equal(bad.eligible, false);
  assert.deepEqual(bad.trials.map(t => t.outcome.status), ['fail', 'error', 'unsupported']);
  for (const failed of good.trials) {
    assert.equal(qualifyConfiguration(settings, scene => scene === failed.scene ? { ...passed, checks: {} } : passed).eligible, false);
  }
});

test('qualification keeps the default first and deduplicates equivalent requests', () => {
  const earlier: Settings[] = [{}, { pgs: 8, iterations: 16, lengthUnit: 0.01 }];
  for (const engine of ['rapier', 'rapier-simd']) {
    const settings = qualificationSettings(engine, earlier);
    assert.deepEqual(settings.slice(0, 2), earlier);
    assert.equal(settings.length, 28);
  }
  assert.deepEqual(qualificationSettings('cannon', [{ iterations: 5 }]), [{}]);
});
