import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClothWorld, type Cloth, type ClothWorld } from '../../src/cloth/index.ts';
import { boxShape, World } from '../../src/physics/index.ts';

function run(world: ClothWorld, seconds: number, each?: (step: number) => void): void {
  for (let i = 0; i < Math.round(seconds * 60); i++) {
    each?.(i);
    world.fixedStep();
  }
}

function finite(cloth: Cloth): boolean {
  return cloth.positions.every(Number.isFinite) && cloth.velocity.every(Number.isFinite);
}

/** The longest edge over its rest length, less 1. */
function stretch(cloth: Cloth): number {
  let worst = 0;
  const { a, b, rest, kind } = cloth.links, p = cloth.positions;
  for (let k = 0; k < a.length; k++) {
    if (kind[k] !== 0) continue;
    const i = a[k] * 3, j = b[k] * 3;
    worst = Math.max(worst, Math.hypot(p[j] - p[i], p[j + 1] - p[i + 1], p[j + 2] - p[i + 2]) / rest[k] - 1);
  }
  return worst;
}

const sheet = { columns: 12, rows: 16, width: 2, height: 2.6, position: [0, 3, 0] } as const;

test('a sheet hung by its top stays where it hangs and keeps its length', () => {
  const world = createClothWorld(), cloth = world.add(sheet);
  run(world, 3);
  assert.ok(finite(cloth));
  const bottom = cloth.positions[15 * 12 * 3 + 1];
  // It hangs from y 3 down over 2.6 m; at most the allowed 2 % longer.
  assert.ok(bottom < 3 - 2.55 && bottom > 3 - 2.6 * 1.021, `bottom at ${bottom}`);
  assert.ok(stretch(cloth) < 0.025, `stretch ${stretch(cloth)}`);
});

test('a free point on a rigid link swings like a pendulum of that length', () => {
  // Two columns of two rows held at the top: the lower points, let go level, fall on a circle of radius 1.
  const points = [-0.5, 0, 0, 0.5, 0, 0, -0.5, 0, 1, 0.5, 0, 1];
  const world = createClothWorld({ substeps: 32, gust: 0 });
  const cloth = world.add({ columns: 2, rows: 2, points, damping: 0, drag: 0, bendCompliance: 1e6, shearCompliance: 1e6 });
  let low = 0, at = 0;
  run(world, 1, i => {
    const y = cloth.positions[7];
    if (y < low) { low = y; at = i / 60; }
    const r = Math.hypot(cloth.positions[7], cloth.positions[8]);
    assert.ok(Math.abs(r - 1) < 0.01, `length ${r}`);
  });
  // From 90° the quarter period is 1.8541 √(L/g) = 0.592 s (the complete elliptic integral K(sin 45°)).
  assert.ok(Math.abs(at - 0.592) < 0.05, `lowest at ${at} s`);
  assert.ok(Math.abs(low + 1) < 0.01);
});

test('a capsule at 6 m/s walks through a curtain, which gives way and closes again', () => {
  const world = createClothWorld(), cloth = world.add(sheet);
  run(world, 2);
  const radius = 0.3, player = world.addCapsule([0, 0.3, -3], [0, 1.7, -3], radius);
  let pushed = 0, z = -3;
  run(world, 1, () => {
    player.set(0, 0.3, z, 0, 1.7, z);
    z += 6 / 60;
    world.fixedStep();
    assert.ok(finite(cloth));
    for (let o = 0; o < cloth.positions.length; o += 3) {
      const x = cloth.positions[o], y = cloth.positions[o + 1], pz = cloth.positions[o + 2];
      const t = Math.min(1, Math.max(0, (y - 0.3) / 1.4));
      const d = Math.hypot(x, y - 0.3 - 1.4 * t, pz - Math.min(z - 6 / 60, 3));
      assert.ok(d > radius - 1e-6, `a point is ${d} m from the axis at z ${z}`);
      pushed = Math.max(pushed, pz);
    }
    assert.ok(stretch(cloth) < 0.3, `stretch ${stretch(cloth)}`);
  });
  assert.ok(pushed > 0.3, `the curtain gave way ${pushed} m`);
  run(world, 6);
  for (let o = 0; o < cloth.positions.length; o += 3) assert.ok(Math.abs(cloth.positions[o + 2]) < 0.25, 'it hangs closed again');
});

test('a thin wall of the physics world stops the points', () => {
  const physics = new World();
  physics.createBody({ type: 'static', position: [0, 1.5, 0.3], shape: boxShape(6, 8, 0.01) });
  const world = createClothWorld({ world: physics, wind: [0, 0, 25], gust: 0 }), cloth = world.add({ ...sheet, drag: 6 });
  run(world, 3, () => {
    for (let o = 2; o < cloth.positions.length; o += 3) assert.ok(cloth.positions[o] < 0.3, `through the wall at z ${cloth.positions[o]}`);
  });
  assert.ok(cloth.positions[15 * 12 * 3 + 2] > 0.25, 'the wind holds it against the wall');
});

test('a dropped sheet comes to rest on a floor of the physics world', () => {
  const physics = new World();
  physics.createBody({ type: 'static', position: [0, -0.5, 0], shape: boxShape(10, 1, 10) });
  const world = createClothWorld({ world: physics });
  // Level, 1 m up, held by nothing.
  const cloth = world.add({ ...sheet, position: [0, 1, 1.3], quaternion: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2], pins: [] });
  run(world, 4);
  for (let o = 1; o < cloth.positions.length; o += 3) assert.ok(cloth.positions[o] > 0.015 && cloth.positions[o] < 0.2, `height ${cloth.positions[o]}`);
});

test('held points take their pose over the step, and a teleport takes the cloth along', () => {
  const world = createClothWorld(), cloth = world.add(sheet);
  run(world, 3);
  const shape = Array.from(cloth.positions);
  cloth.setFrame([100, 3, -50]);
  run(world, 1 / 60);
  for (let o = 0; o < shape.length; o += 3) {
    assert.ok(Math.abs(cloth.positions[o] - shape[o] - 100) < 0.01 && Math.abs(cloth.positions[o + 2] - shape[o + 2] + 50) < 0.01);
  }
  assert.ok(stretch(cloth) < 0.025);
  // A rail that slides 1 m in a second pulls its cloth.
  run(world, 10);
  assert.ok(cloth.sleeping);
  const hem = cloth.positions[15 * 12 * 3];
  run(world, 0.15, i => cloth.setFrame([100 + (i + 1) / 60, 3, -50]));
  assert.ok(Math.abs(cloth.positions[0] - (100.15 - 1)) < 1e-9);
  assert.ok(cloth.positions[15 * 12 * 3] - hem < 0.1, `the hem trails: it moved ${cloth.positions[15 * 12 * 3] - hem}`);
  cloth.movePin(0, 101, 3, -50);
  run(world, 1 / 60);
  assert.ok(Math.abs(cloth.positions[0] - 101) < 1e-9);
});

test('a resting cloth sleeps without a jump, wakes for a capsule, and wind keeps it awake', () => {
  const world = createClothWorld(), cloth = world.add(sheet);
  let before: number[] = [];
  for (let i = 0; i < 600 && !cloth.sleeping; i++) {
    before = Array.from(cloth.positions);
    world.fixedStep();
  }
  assert.ok(cloth.sleeping);
  assert.ok(before.every((v, i) => Math.abs(v - cloth.positions[i]) < 0.001));
  const resting = Array.from(cloth.positions);
  run(world, 1);
  assert.deepEqual(Array.from(cloth.positions), resting);
  world.addCapsule([0, 1, -1], [0, 1, -1], 0.2);
  world.fixedStep();
  run(world, 3);
  assert.ok(cloth.sleeping, 'a capsule at rest beside it does not keep it awake');
  world.setWind(0, 0, 1);
  run(world, 5);
  assert.ok(!cloth.sleeping);
});

test('an inactive cloth is left as it is and does not jump when it is active again', () => {
  const world = createClothWorld({ wind: [0, 0, 3] }), cloth = world.add(sheet);
  run(world, 1);
  cloth.active = false;
  const frozen = Array.from(cloth.positions);
  cloth.setFrame([0.2, 3, 0]);
  run(world, 1);
  assert.deepEqual(Array.from(cloth.positions), frozen);
  cloth.active = true;
  for (let o = 0; o < frozen.length; o += 3) assert.ok(Math.abs(cloth.positions[o] - frozen[o] - 0.2) < 1e-9);
  world.fixedStep();
  for (let o = 0; o < frozen.length; o += 3) assert.ok(Math.abs(cloth.positions[o] - frozen[o] - 0.2) < 0.05);
});

test('bad input is refused with its name and number', () => {
  const world = createClothWorld();
  assert.throws(() => world.add({ columns: 17, rows: 16, width: 1, height: 1 }), /17 × 16 is 272 points; a net holds at most 256/);
  assert.throws(() => world.add({ columns: 1, rows: 4, width: 1, height: 1 }), /columns: an integer of 2 or more, got 1/);
  assert.throws(() => world.add({ columns: 4, rows: 4 }), /width and height above 0, or points/);
  assert.throws(() => world.add({ columns: 4, rows: 4, points: [0, 0, 0] }), /points has 3 numbers, expected 48/);
  assert.throws(() => world.add({ columns: 4, rows: 4, width: 1, height: 1, pins: [16] }), /point 16 is not in 0 to 15/);
  assert.throws(() => world.add({ columns: 4, rows: 4, width: 1, height: 1, maxStretch: 0.5 }), /maxStretch/);
  assert.throws(() => world.addCapsule([0, 0, NaN], [0, 0, 0], 1), /addCapsule: a\[2\] is not finite/);
  assert.throws(() => world.setWind(NaN, 0, 0), /setWind/);
  assert.equal(world.cloths.length, 0);
});

test('a cloth and a capsule that are removed are gone', () => {
  const world = createClothWorld(), cloth = world.add(sheet), capsule = world.addCapsule([0, 1, 0], [0, 1, 0], 0.5);
  cloth.remove();
  capsule.remove();
  assert.equal(world.cloths.length, 0);
  world.fixedStep();
});

test('turning a cloth off and on without moving it changes no bit', () => {
  const world = createClothWorld({ wind: [0, 0, 3] }), cloth = world.add({ ...sheet, quaternion: [0, 0.3, 0, 0.95] });
  run(world, 1);
  const before = Array.from(cloth.positions);
  cloth.active = false;
  cloth.active = true;
  assert.deepEqual(Array.from(cloth.positions), before);
});
