import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fabrics } from '../../src/cloth/fabric.ts';
import { createClothWorld, type ClothWorld } from '../../src/cloth/simulation.ts';
import { EngineError } from '../../src/core/assert.ts';
import { boxShape, QueryFilter, type QueryFilterOptions, World } from '../../src/physics/index.ts';

const sheet = { columns: 7, rows: 9, width: 0.6, height: 0.8, clearance: 0, fabric: fabrics.cotton };
const dt = 1 / 60;
function run(world: ClothWorld, n: number): void {
  for (let i = 0; i < n; i++) world.step(dt);
}

test('a fast sheet cannot cross a thin wall, even in one long step from rest', () => {
  const physics = new World();
  physics.createBody({ type: 'static', position: [0, 0, 0.1], shape: boxShape(4, 4, 0.002) });
  const world = createClothWorld({ world: physics, gravity: [0, 0, 0], wind: [0, 0, 100], gust: 0 });
  const cloth = world.add({ ...sheet, pins: [], thickness: 0.01 });
  // The wall starts at z = 0.099 and the net must keep a centimetre from it.
  for (let i = 0; i < 16; i++) {
    if (i === 6) cloth.setDetail('coarse');
    if (i === 12) cloth.setDetail('fine');
    world.step(dt);
    const p = cloth.net!.positions;
    for (let o = 2; o < p.length; o += 3) assert.ok(Math.abs(p[o] - 0.089) < 1e-5, `step ${i} at z = ${p[o]}`);
  }
});

test('a dropped sheet reaches the first floor admitted by the query filter', () => {
  const physics = new World(), shape = boxShape(4, 0.1, 4);
  physics.createBody({ type: 'static', position: [0, 0.75, 0], sensor: true, shape });
  const body = physics.createBody({ type: 'dynamic', position: [0, 0.55, 0], shape });
  physics.createBody({ type: 'static', position: [0, 0.35, 0], shape });
  physics.createBody({ type: 'static', position: [0, 0.15, 0], category: 2, shape });
  const check = (filter: QueryFilterOptions | undefined, top: number) => {
    const world = createClothWorld({ world: physics, filter, floor: 0 });
    const cloth = world.add({ ...sheet, position: [0, 1, 0], quaternion: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2], pins: [] });
    run(world, 90);
    const p = cloth.fine.positions;
    for (let o = 1; o < p.length; o += 3) assert.ok(Math.abs(p[o] - top - cloth.thickness) < 1e-5, `height ${p[o]} over ${top}`);
  };
  check(undefined, 0.4);
  check({ includeSensors: true }, 0.8);
  check({ excludeStatic: true }, 0.6);
  check({ excludeBody: body, excludeStatic: true }, 0);
  const filter = new QueryFilter();
  filter.mask = 2;
  check(filter, 0.2);
  assert.equal(body.position.y, 0.55);
});

test('a kinematic collider moving up to a sleeping sheet wakes it and leaves pins in place', () => {
  const physics = new World();
  const wall = physics.createBody({ type: 'kinematic', position: [0, 0, -4], shape: boxShape(3, 3, 0.1) });
  const world = createClothWorld({ world: physics, gravity: [0, 0, 0] }), cloth = world.add(sheet);
  run(world, 120);
  assert.equal(cloth.posed, false);
  wall.position.set(0, 0, -0.055);
  run(world, 2);
  assert.equal(cloth.posed, true);
  assert.equal(cloth.fine.positions[2], 0);
  assert.ok(cloth.fine.positions.at(-1)! >= cloth.thickness - 0.005 - 1e-6);
});

test('a manual wake discards cached clearance after moving a static wall', () => {
  const physics = new World();
  const wall = physics.createBody({ type: 'static', position: [0, 0, -0.15], shape: boxShape(3, 3, 0.1) });
  const world = createClothWorld({ world: physics, gravity: [0, 0, 0], alternate: false }), cloth = world.add(sheet);
  run(world, 2);
  wall.position.set(0, 0, -0.055);
  world.wake();
  world.step(dt);
  assert.ok(cloth.fine.positions.at(-1)! >= cloth.thickness - 0.005 - 1e-6);
});

test('steady world wind adds to each local wind and wakes a sleeping sheet', () => {
  const world = createClothWorld({ gravity: [0, 0, 0], gust: 0 });
  const a = world.add(sheet), b = world.add({ ...sheet, position: [2, 0, 0] });
  run(world, 120);
  assert.equal(a.posed, false);
  b.wind[2] = -1;
  b.gust = 0;
  world.setWind(0, 0, 1);
  run(world, 60);
  assert.ok(a.posed && a.fine.positions.at(-1)! > 0.05);
  assert.equal(b.fine.positions.at(-1), 0);
  assert.ok(Math.abs(a.drift[2] - 1) < 1e-9);
  assert.equal(b.drift[2], 0);
  assert.equal(b.wind[2], -1);
});

test('seeded wind replays over the same fixed steps and both controls matter', () => {
  const motion = (seed: number, gustFrequency: number, frames: number) => {
    const world = createClothWorld({ wind: [0, 0, 0.8], seed, gustFrequency }), cloth = world.add(sheet);
    for (let i = 0; i < frames; i++) world.step(1 / frames);
    return cloth.fine.positions;
  };
  const first = motion(1, 0.4, 60);
  assert.deepEqual(first, motion(1, 0.4, 30));
  assert.notDeepEqual(first, motion(2, 0.4, 60));
  assert.notDeepEqual(first, motion(1, 0, 60));
});

test('teleport skips the sweep and the wake, then touches a sleeping sheet at the new place', () => {
  const world = createClothWorld({ gravity: [0, 0, 0] }), cloth = world.add(sheet);
  const body = world.addCapsule([0, -0.4, -2], [0, -0.4, -2], 0.12, { wake: true });
  body.set(0, -0.4, -1.95);
  run(world, 2);
  assert.ok(body.wake!.strength > 0);
  body.teleport(0, -0.4, 2);
  assert.equal(body.wake!.strength, 0);
  run(world, 120);
  assert.equal(cloth.posed, false);
  assert.equal(cloth.fine.positions.at(-1), 0);
  body.teleport(0, -0.4, -0.12);
  run(world, 2);
  assert.ok(cloth.posed && cloth.fine.positions[3 * (4 * sheet.columns + 3) + 2] > 0);
  assert.equal(body.speed, 0);
  assert.equal(body.wake!.strength, 0);
  assert.throws(() => body.teleport(1, 0, 0, 1, NaN, 0), EngineError);
  assert.deepEqual(body.aim, body.now);
});

test('invalid wind fails before it can change a running world', () => {
  for (const options of [{ wind: [0, 0] }, { wind: [0, Infinity, 0] }, { gust: -0.1 }, { gust: 1.01 }, { gustFrequency: NaN }, { gustFrequency: 101 }, { seed: 1e100 }]) {
    assert.throws(() => createClothWorld(options), EngineError);
  }
  const world = createClothWorld({ wind: [0, 0, 1] });
  assert.throws(() => world.setWind(NaN, 0, 0), /cloth: setWind/);
  assert.deepEqual(world.air.wind, Float64Array.of(0, 0, 1));
});
