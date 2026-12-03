import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindChurn, checkChurnFrame, CHURN_COUNT, CHURN_PER_FRAME, churnId, packedChurn } from '../../bench/shared/churn.ts';
import { buildScene } from '../../bench/shared/scenes.ts';

test('S8 removes live draw rows, replaces their handles and restores an earlier frame', async () => {
  const scene = await buildScene('churn');
  const spec = scene.churn!;
  const matrices = new Float32Array(CHURN_COUNT * 16);
  let drawCount = 0, smallestDraw = CHURN_COUNT, uploads = 0;
  const backend = packedChurn(matrices, () => drawCount, count => {
    drawCount = count;
    smallestDraw = Math.min(smallestDraw, count);
  }, (first, count) => {
    assert.ok(first >= 0 && first + count <= CHURN_COUNT && count > 0);
    uploads++;
  });
  const driver = bindChurn(spec, backend);
  driver.sync(0);
  checkChurnFrame(driver.stats(), 0);
  smallestDraw = drawCount;
  driver.sync(1);
  assert.equal(smallestDraw, CHURN_COUNT - CHURN_PER_FRAME);
  assert.equal(backend.isAlive(0), false);
  assert.equal(backend.isAlive(CHURN_COUNT), true);
  assert.equal(backend.isAlive(CHURN_PER_FRAME), true);
  checkChurnFrame(driver.stats(), 1);
  const positions = () => {
    const poses: string[] = [];
    for (let row = 0; row < drawCount; row++) {
      const base = row * 16;
      poses.push(`${matrices[base]}:${matrices[base + 12]}:${matrices[base + 13]}:${matrices[base + 14]}`);
    }
    return poses.sort();
  };
  const original = positions();
  for (let frame = 2; frame <= 31; frame++) driver.sync(frame);
  assert.notDeepEqual(positions(), original);
  assert.equal(backend.isAlive(churnId(31, 0)), true);
  assert.equal(backend.isAlive(churnId(1, 0)), false);
  driver.sync(1);
  checkChurnFrame(driver.stats(), 1, true);
  assert.deepEqual(positions(), original);
  assert.equal(backend.isAlive(churnId(31, 0)), false);
  assert.equal(backend.isAlive(churnId(1, 0)), true);
  assert.equal(uploads, 33);
  driver.sync(1);
  assert.equal(uploads, 33);
  assert.equal(driver.stats().forwardSteps, 31);
});

test('S8 rejects overwriting a live handle in place', async () => {
  const spec = (await buildScene('churn')).churn!;
  let drawCount = 0;
  const driver = bindChurn(spec, {
    spawn() { return drawCount++; },
    despawn() { return true; },
    isAlive: handle => handle < drawCount,
    liveCount: () => drawCount,
  });
  driver.sync(0);
  assert.throws(() => driver.sync(1), /was not removed/);
});
