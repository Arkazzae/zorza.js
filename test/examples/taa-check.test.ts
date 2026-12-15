import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { expectViewFrame } from '../../examples/taa-check/view-history.ts';
import { taaJitter } from '../../src/render/taa-math.ts';

const rect = { x: 0, y: 0, width: 160, height: 240 };

function sample(age: number) {
  const offset = new Float32Array(2);
  taaJitter(age, offset);
  return { historyFrames: age, jitterX: offset[0], jitterY: offset[1], renderWidth: rect.width, renderHeight: rect.height };
}

test('TAA check requires an actual resolve in each half, including the first frame after a cut', () => {
  const left = sample(0), right = sample(16);
  const views = {
    rects: [rect, { ...rect, x: rect.width }],
    framesSince: (i: number) => i ? 17 : 1,
    temporal: (i: number) => i ? right : left,
  };
  expectViewFrame(views, 0, 1);
  expectViewFrame(views, 1, 17);
  // A cut after two whole jitter cycles has the same offsets as an uninterrupted view.
  assert.equal(left.jitterY, right.jitterY);
  assert.throws(() => expectViewFrame({ ...views, temporal: () => left }, 1, 17), /expected TAA age 16/);
  assert.throws(() => expectViewFrame({ ...views, temporal: () => right }, 0, 1), /expected TAA age 0/);
  assert.throws(() => expectViewFrame({ ...views, temporal: () => null }, 0, 1), /expected TAA/);
  assert.throws(() => expectViewFrame(views, 1, 16), /drew 17 frames/);
  assert.throws(() => expectViewFrame(views, 0, 1, false), /unexpectedly/);
  expectViewFrame({ ...views, temporal: () => null }, 0, 1, false);
  left.jitterY = 0;
  assert.throws(() => expectViewFrame(views, 0, 1), /expected TAA/);
  right.renderWidth *= 2;
  assert.throws(() => expectViewFrame(views, 1, 17), /expected TAA/);
});

test('a pending pixel check cannot hide a case that threw', async (t) => {
  const env = globalThis as Record<string, unknown>;
  const old = Object.getOwnPropertyDescriptor(env, 'location');
  Object.defineProperty(env, 'location', { configurable: true, value: new URL('http://localhost/?report=1') });
  t.after(() => {
    if (old) Object.defineProperty(env, 'location', old);
    else delete env.location;
  });
  const page = await import('../../examples/shared/temporal-page.ts');
  const { harness, check } = await import('../../examples/lifecycle/harness.ts');
  page.pending({ match: 'trail', reason: 'known pixel limitation' });
  t.mock.method(console, 'warn', () => {});
  check('trail pixels', false, { trails: 1 });
  await page.runCase('trail', async () => { throw new Error('test failure'); });
  page.finish();
  assert.equal(harness.stats.failed, 1);
  assert.deepEqual(harness.stats.pending, [{ name: 'trail pixels', reason: 'known pixel limitation', pass: false, trails: 1 }]);
});
