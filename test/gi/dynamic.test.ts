import { test } from 'node:test';
import assert from 'node:assert/strict';
import { box } from '../../src/asset/primitives.ts';
import { createDiffuseGi, createDynamicDiffuseGi, type DiffuseGiOptions, type DynamicDiffuseGi } from '../../src/gi/index.ts';

const light = { kind: 'point', position: [-10, 1, 1], intensity: 3, range: 2 } as const;
const right = { ...light, position: [10, 1, 1] };
const sun = { kind: 'directional', direction: [0, -1, 0], intensity: 3 } as const;
const floor = { ...box(30, 0.1, 5), position: [0, -0.05, 0], albedo: [0.9, 0.9, 0.9] };
const shutter = { ...box(5, 0.1, 5), position: [40, 7, 0], albedo: [0, 0, 0] };
const options: DiffuseGiOptions = {
  bounds: { min: [-10, 0.5, 0], max: [10, 0.7, 0.5] }, size: [11, 2, 2],
  maxRayDistance: 2, raysPerProbe: 64, lights: [light], meshes: [floor, shutter],
};

function finish(gi: DynamicDiffuseGi, reference: DiffuseGiOptions) {
  while (gi.pendingProbes) {
    const pending = gi.pendingProbes, step = gi.update(3);
    assert.equal(step.count, Math.min(3, pending));
    assert.equal(step.count, step.changed);
    assert.equal(step.complete, gi.pendingProbes === 0);
    assert.ok(step.rays <= step.count * gi.raysPerProbe * (1 + reference.lights.length));
  }
  assert.deepEqual(gi.grid, createDiffuseGi(reference).bake());
}

test('finite light movement retains clean neighbours and reports each discarded probe exactly once', () => {
  for (const stale of ['dark', 'keep'] as const) {
    const gi = createDynamicDiffuseGi({ ...options, stale });
    const grid = gi.bake(), before = grid.irradiance.slice();
    assert.ok(before[9] > 0);
    gi.setLight(0, right);
    assert.equal(gi.isProbeValid(0), false);
    assert.equal(gi.isProbeValid(5), true);
    assert.equal(gi.isProbeValid(10), false);
    const step = gi.update(0);
    assert.equal(step.count, 0);
    assert.equal(step.rays, 0);
    if (stale === 'dark') {
      assert.equal(grid.irradiance[9], 0);
      assert.equal(step.changed, gi.pendingProbes);
      assert.ok(step.rangeCount > 1);
      const reported: number[] = [];
      for (let r = 0; r < step.rangeCount; r++) {
        for (let i = 0; i < step.counts[r]; i++) reported.push(step.starts[r] + i);
      }
      assert.deepEqual(reported, Array.from({ length: 44 }, (_, i) => i).filter(i => !gi.isProbeValid(i)));
    } else {
      assert.deepEqual(grid.irradiance, before);
      assert.equal(step.changed, 0);
    }
    assert.equal(gi.update(0), step);
    assert.equal(step.changed, 0);
    finish(gi, { ...options, lights: [right] });
  }
});

test('old and new blocker poses affect shadow rays beyond the primary distance, including directional light', () => {
  for (const source of [sun, { ...light, range: 12, position: [-10, 10, 0] }]) {
    const scene = { ...options, lights: [source] };
    const gi = createDynamicDiffuseGi(scene);
    const open = gi.bake().irradiance[9];
    const closed = { ...shutter, position: [-10, 7, 0] };
    gi.setMeshTransform(1, closed.position);
    assert.ok(gi.pendingProbes > 0 && gi.pendingProbes < 44);
    finish(gi, { ...scene, meshes: [floor, closed] });
    assert.ok(gi.grid.irradiance[9] < open);
    gi.setMeshTransform(1, shutter.position);
    assert.ok(gi.pendingProbes > 0 && gi.pendingProbes < 44);
    finish(gi, scene);
  }
});

test('budget applies to the first update and repeated invalidation cannot starve the far end of the grid', () => {
  const gi = createDynamicDiffuseGi({ ...options, lights: [sun] });
  assert.equal(gi.pendingProbes, 44);
  for (let p = 0; p < 44; p++) {
    gi.setLight(0, { ...sun, intensity: p });
    const step = gi.update(1);
    assert.equal(step.count, 1);
    assert.equal(step.starts[0], p);
    assert.ok(step.rays <= 2 * gi.raysPerProbe);
    assert.equal(gi.isProbeValid(p), true);
  }
  gi.setLight(0, light);
  finish(gi, options);
});

test('repeated translations and rotations converge after pose history wraps during a partial solve', () => {
  const gi = createDynamicDiffuseGi(options);
  gi.bake();
  const rotation = [0, 0, Math.sin(0.65), Math.cos(0.65)];
  for (let i = 0; i < 21; i++) {
    gi.setMeshTransform(1, [i - 10, 1, 0], i % 2 ? [0, 0, 0, 1] : rotation);
    gi.update(1);
  }
  finish(gi, { ...options, meshes: [floor, { ...shutter, position: [10, 1, 0], rotation }] });
});

test('unchanged, rejected and irrelevant edits leave valid probes alone, full bake clears pending uploads', () => {
  const gi = createDynamicDiffuseGi({ ...options, stale: 'dark' });
  gi.bake();
  gi.setLight(0, light);
  gi.setMeshTransform(1, shutter.position);
  gi.setMeshTransform(1, [-10, 7, 0]);
  assert.throws(() => gi.setLight(0, { ...light, intensity: -1 }));
  assert.throws(() => gi.update(-1));
  assert.throws(() => gi.isProbeValid(44));
  assert.throws(() => createDynamicDiffuseGi({ ...options, stale: 'invalid' as 'keep' }));
  assert.equal(gi.pendingProbes, 0);
  assert.equal(gi.update().changed, 0);
  gi.setLight(0, right);
  assert.ok(gi.pendingProbes > 0);
  gi.bake();
  assert.equal(gi.pendingProbes, 0);
  assert.equal(gi.update().rangeCount, 0);
});
