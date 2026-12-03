import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { World2D, boxShape2D, circleShape2D } from '../../src/physics2d/index.ts';

test('active 2D contacts reuse their steady-state storage', t => {
  const world = new World2D({ maxBodies: 12, maxColliders: 12, maxContacts: 32, maxEvents: 16, sleepDelay: 0 });
  const floor = world.createBody({ type: 'static', position: [0, -0.5] });
  world.createCollider(floor, { shape: boxShape2D(8, 1) });
  const circle = circleShape2D(0.5);
  for (let i = 0; i < 6; i++) {
    world.createCollider(world.createBody({ position: [i - 2.5, 0.5] }), { shape: circle });
  }
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  for (let i = 0; i < 25_000; i++) world.stepFixed();
  gc();
  gc();
  const steps = 30_000, before = process.memoryUsage().heapUsed;
  for (let i = 0; i < steps; i++) world.stepFixed();
  const bytesPerStep = (process.memoryUsage().heapUsed - before) / steps;
  t.diagnostic(`heap growth ${bytesPerStep.toFixed(3)} B/tick before GC`);
  assert.ok(world.stats.contacts >= 6);
  assert.ok(bytesPerStep < 8, `steady-state heap grew ${bytesPerStep.toFixed(3)} B/tick`);
});
