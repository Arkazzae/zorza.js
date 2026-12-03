import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildScene, frameArrays } from '../../bench/shared/scenes.ts';

test('animblend evaluates independent 60-joint characters reproducibly at any frame', async () => {
  const scene = await buildScene('animblend');
  assert.ok(scene.skinned);
  assert.equal(scene.skinned.count, 300);
  assert.equal(scene.skinned.jointCount, 60);
  const arrays = frameArrays(scene);
  const rotations = arrays.jointRotations;
  assert.equal(rotations.length, 300 * 60 * 4);
  scene.update(0, arrays);
  // The first actor starts entirely on sway. The override leaves the root alone.
  assert.ok(Math.abs(rotations[0] - Math.sin(0.35 * 0.06)) < 1e-6);
  assert.equal(rotations[1], 0);
  assert.equal(rotations[2], 0);
  const top = 59 * 4;
  const swayAngle = 0.5 * 0.06 * Math.sin(59 * 0.31);
  const swayTilt = 0.35 * 0.06 * Math.cos(59 * 0.19);
  const swayTopZ = Math.sin(swayAngle) * Math.cos(swayTilt);
  assert.ok(Math.abs(rotations[top + 2] - swayTopZ) > 0.005);

  scene.update(180, arrays);
  const first = rotations.slice();
  assert.notDeepEqual(first.subarray(0, 60 * 4), first.subarray(60 * 4, 120 * 4));
  for (let i = 0; i < first.length; i += 4) {
    assert.ok(Math.abs(Math.hypot(first[i], first[i + 1], first[i + 2], first[i + 3]) - 1) < 1e-6);
  }
  scene.update(420, arrays);
  assert.notDeepEqual(rotations, first);
  scene.update(60, arrays);
  scene.update(180, arrays);
  assert.deepEqual(rotations, first);
});
