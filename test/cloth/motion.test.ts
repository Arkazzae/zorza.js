import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClothDef } from '../../src/cloth/cloth.ts';
import { fabrics } from '../../src/cloth/fabric.ts';
import { createClothWorld } from '../../src/cloth/simulation.ts';
import { EngineError } from '../../src/core/assert.ts';

const dt = 1 / 60;
const sheet = (more: Partial<ClothDef> = {}): ClothDef => ({ columns: 5, rows: 5, width: 1, height: 1, fabric: fabrics.cotton, ...more });
function near(a: number, b: number): void { assert.ok(Math.abs(a - b) < 1e-10, `${a} instead of ${b}`); }
function point(p: Float64Array, i: number, x: number, y: number, z: number): void {
  near(p[i * 3], x); near(p[i * 3 + 1], y); near(p[i * 3 + 2], z);
}

test('a point released from a fully pinned row takes part in the next sweep', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ pins: Array.from({ length: 25 }, (_, i) => i) }));
  const { fine } = cloth, p = fine.positions;
  cloth.unpin(22);
  p[22 * 3 + 2] = 0.12;
  fine.pull(0, false);
  assert.ok(p[22 * 3 + 2] < 0.12);
  point(p, 21, -0.25, -1, 0);
  point(p, 23, 0.25, -1, 0);
  cloth.movePin(22, 0, -1, 0.1);
  world.step(dt);
  point(p, 22, 0, -1, 0.1);
});

test('a moving rail wakes a resting sheet, pulling the pins over one fixed step', () => {
  const world = createClothWorld({ gravity: [0, 0, 0] }), cloth = world.add(sheet()), { fine } = cloth;
  for (let k = 0; k < 150; k++) world.step(dt);
  assert.ok(cloth.sleeping);
  cloth.setFrame([0, 0, 0], [0, 0, 0, -2]);
  assert.ok(cloth.sleeping, 'the same turn leaves a resting cloth alone');
  const owner = [0, 0, 0.06];
  cloth.setFrame(owner);
  owner[2] = 4;
  assert.ok(!cloth.sleeping);
  assert.equal(world.step(dt / 2), 0);
  point(fine.positions, 0, -0.5, 0, 0);
  world.step(dt);
  point(fine.stepStart, 0, -0.5, 0, 0);
  point(cloth.shown, 0, -0.5, 0, 0.03);
  point(fine.positions, 0, -0.5, 0, 0.06);
  point(fine.velocity, 0, 0, 0, 0.06 / dt);
  point(fine.home, 24, 0.5, -1, 0.06);
  assert.ok(fine.positions[74] < 0.03, 'the hem lags behind');
  world.step(dt);
  point(fine.velocity, 0, 0, 0, 0);
});

test('a jump carries a deformed sheet and rotates its speed with no kick or old picture', () => {
  const world = createClothWorld({ gravity: [0, 0, 0] }), cloth = world.add(sheet({ position: [1, 2, 3] })), { fine } = cloth;
  fine.positions.set([2, 2.5, 3.2], 72);
  fine.velocity.set([1, 2, 3], 72);
  cloth.teleport([8, 5, 1], [0, 0, 1, 1]);
  point(fine.positions, 24, 7.5, 6, 1.2);
  point(fine.velocity, 24, -2, 1, 3);
  assert.deepEqual(fine.stepStart, fine.positions);
  assert.deepEqual(cloth.shown, fine.positions);
  assert.ok(cloth.posed);
  cloth.teleport([9, 5, 1]);
  point(fine.positions, 24, 8.5, 6, 1.2);
  cloth.reset();
  point(cloth.shown, 24, 10, 5.5, 1);
  assert.ok(fine.velocity.every((v) => v === 0));
  assert.deepEqual(fine.positions, fine.home);
  assert.deepEqual(cloth.coarse!.positions, cloth.coarse!.home);
});

test('a long move or turn skips the sweep, also on the coarse net', () => {
  for (const detail of ['fine', 'coarse'] as const) {
    const world = createClothWorld({ gravity: [0, 0, 0] }), cloth = world.add(sheet({ detail, teleportDistance: 0.1 }));
    const net = cloth.net!;
    assert.equal(cloth.detail, detail);
    cloth.setFrame([0.11, 0, 0]);
    world.step(dt);
    point(net.stepStart, net.count - 1, 0.61, -1, 0);
    point(cloth.shown, 24, 0.61, -1, 0);
    cloth.setFrame([0.11, 0, 0], [0, 2, 0, 0]);
    world.step(dt);
    point(cloth.shown, 24, -0.39, -1, 0);
    assert.ok(cloth.speed < 1e-8);
  }
});

test('a captured point follows its owner, including after a reset, and release updates both sets of paths', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ pins: [], position: [1, 2, 3], quaternion: [0, 0, 1, 1] }));
  const { fine, coarse } = cloth;
  fine.positions.set([2, 2.5, 3.25], 72);
  cloth.pin(24);
  assert.ok(fine.hold.every((i) => i === 24));
  assert.ok(coarse!.hold.every((i) => i === 8));
  cloth.setFrame([3, 5, 8], [0, 0, 0, 1]);
  cloth.reset();
  point(fine.positions, 24, 3.5, 4, 8.25);
  point(coarse!.positions, 8, 3.5, 4, 8.25);
  cloth.unpin(24);
  for (const net of [fine, coarse!]) {
    assert.ok(net.hold.every((i) => i === -1));
    assert.ok(net.reach.every((d) => d === Infinity));
  }
  point(fine.home, 24, 3.5, 4, 8);
  cloth.reset();
  world.step(dt);
  assert.ok(fine.positions[73] < 4);
});

test('moving an unheld point pins it and detail changes cannot lose an attachment', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ detail: 'coarse', pins: 'corners' }));
  cloth.movePin(12, 0, -0.5, 0.02);
  world.step(dt);
  point(cloth.coarse!.positions, 4, 0, -0.5, 0.02);
  assert.equal(cloth.detail, 'coarse');
  cloth.movePin(11, -0.25, -0.5, 0.01);
  cloth.setDetail('coarse');
  assert.equal(cloth.detail, 'fine');
  assert.equal(cloth.least, cloth.fine);
  world.step(dt);
  point(cloth.fine.positions, 11, -0.25, -0.5, 0.01);
  point(cloth.fine.positions, 12, 0, -0.5, 0.02);
  cloth.unpin(11);
  cloth.setDetail('coarse');
  assert.equal(cloth.least, cloth.coarse);
  cloth.teleport([7, 0, 0]);
  point(cloth.shown, 12, 7, -0.5, 0.02);
  world.step(0);
  assert.ok(cloth.posed);
  point(cloth.shown, 12, 7, -0.5, 0.02);
});

test('a paused sheet follows on resuming, a still one on the next step', () => {
  const world = createClothWorld(), cloth = world.add(sheet({ detail: 'still' }));
  cloth.setFrame([0, 1, 0]);
  world.step(dt);
  point(cloth.shown, 24, 0.5, 0, 0);
  near(cloth.bounds[4], 1);
  cloth.setDetail('fine');
  cloth.running = false;
  cloth.setFrame([0.03, 1, 0]);
  world.step(dt);
  point(cloth.shown, 24, 0.5, 0, 0);
  cloth.running = true;
  point(cloth.shown, 24, 0.53, 0, 0);
  assert.ok(cloth.fine.velocity.every((v) => v === 0));
});

test('bad pin, frame and teleport inputs fail before changing the sheet', () => {
  const world = createClothWorld();
  for (const teleportDistance of [Infinity, NaN, -1, 1e7]) assert.throws(() => world.add(sheet({ teleportDistance })), EngineError);
  const cloth = world.add(sheet()), before = cloth.shown.slice();
  for (const i of [-1, 0.1, 25, NaN]) {
    assert.throws(() => cloth.pin(i), EngineError);
    assert.throws(() => cloth.unpin(i), EngineError);
    assert.throws(() => cloth.movePin(i, 0, 0, 0), EngineError);
  }
  assert.throws(() => cloth.movePin(9, 0, NaN, 0), EngineError);
  assert.throws(() => cloth.teleport([0, 1, Infinity]), EngineError);
  assert.throws(() => cloth.setFrame([1, 2, 3], [0, 0, 0, 0]), EngineError);
  assert.throws(() => cloth.setFrame([1, 2, 3], [0, 0, 0, NaN]), EngineError);
  cloth.reset();
  assert.deepEqual(cloth.shown, before);
  assert.equal(cloth.fine.weight[9], 1);
});

test('changing detail before a pending jump applies the new owner exactly once', () => {
  const world = createClothWorld({ gravity: [0, 0, 0] }), cloth = world.add(sheet({ detail: 'still' }));
  cloth.setFrame([10, 0, 0]);
  cloth.setDetail('coarse');
  world.step(dt);
  point(cloth.coarse!.stepStart, 8, 10.5, -1, 0);
  point(cloth.shown, 24, 10.5, -1, 0);
  cloth.setFrame([20, 0, 0]);
  cloth.setDetail('fine');
  world.step(dt);
  point(cloth.shown, 24, 20.5, -1, 0);
});

test('both nets replay a turning and sliding owner exactly with a moving pin', () => {
  function run(half: boolean): Float64Array {
    const world = createClothWorld(), cloth = world.add(sheet({ pins: 'corners' }));
    for (let k = 0; k < 120; k++) {
      if (k === 40) cloth.setDetail('coarse');
      if (k === 80) cloth.setDetail('fine');
      cloth.setFrame([k / 600, 0, 0], [0, k / 240, 0, 1]);
      cloth.movePin(0, -0.5 + k / 600, 0, k / 1200);
      if (half) { world.step(dt / 2); world.step(dt / 2); }
      else world.step(dt);
    }
    assert.ok(cloth.fine.positions.every(Number.isFinite));
    return cloth.fine.positions;
  }
  assert.deepEqual(run(true), run(false));
});
