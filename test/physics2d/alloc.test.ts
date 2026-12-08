import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { World2D, boxShape2D, circleShape2D } from '../../src/physics2d/index.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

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

test('stacks of boxes and a mixed pile step without allocating', () => {
  // Boxes resting on boxes make two-point manifolds, which the circles above never do: there the block solve runs,
  // and V8 inlining it into solve once left the speed and impulse helpers as calls whose doubles were boxed,
  // 3-11 kB a step (v0.5.2 included).
  const world = new World2D({ maxBodies: 128, maxColliders: 128, maxContacts: 512, maxEvents: 64, sleepDelay: 0 });
  world.createCollider(world.createBody({ type: 'static', position: [0, -0.5] }), { shape: boxShape2D(40, 1) });
  const box = boxShape2D(1, 1), small = boxShape2D(0.6, 0.4), ball = circleShape2D(0.3);
  for (let c = 0; c < 6; c++) for (let k = 0; k < 8; k++) world.createCollider(world.createBody({ position: [c * 3 - 7.5, 0.5 + k * 1.02] }), { shape: box });
  for (let i = 0; i < 40; i++) world.createCollider(world.createBody({ position: [10 + (i % 5) * 0.7, 0.5 + Math.floor(i / 5) * 0.6] }), { shape: i % 3 === 0 ? ball : small });
  checkFrameAllocations('box stacks and a pile', (steps) => { for (let i = 0; i < steps; i++) world.stepFixed(); }, 8, { frames: 2000 });
  assert.ok(world.stats.contacts >= 100, `${world.stats.contacts} contacts`);
});
