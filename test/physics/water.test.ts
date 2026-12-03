import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVENT_WATER_ENTER, EVENT_WATER_EXIT, LOCK_RX, LOCK_RY, LOCK_RZ, LOCK_TZ, World, type WorldOptions } from '../../src/physics/index.ts';
import { box, compound, sphere } from '../../src/physics/shapes.ts';

function world(options: WorldOptions = {}): World {
  return new World({ maxBodies: 16, maxEvents: 64, enableSleep: false, ...options });
}

function events(w: World): number[][] {
  const q = w.events;
  return Array.from({ length: q.count }, (_, i) => [q.type[i], q.bodyA[i], q.water[i]]);
}

function close(actual: number, expected: number, tolerance = 1e-10): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≠ ${expected}`);
}

test('a half-density sphere balances at half its volume under sideways gravity', () => {
  const w = world({ gravity: [-9.81, 0, 0] });
  const water = w.createWater({ kind: 'plane', normal: [2, 0, 0], offset: 1 });
  const shape = sphere(0.3);
  const body = w.createBody({ shape, mass: shape.volume * 500, position: [1, 0, 0] });
  for (let i = 0; i < 180; i++) w.fixedStep();
  const p = new Float64Array(3);
  w.getPosition(body, p);
  close(p[0], 1);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, water]]);
});

test('implicit heave and pitch restore equilibrium at a shallow box draft', () => {
  const w = world({ substeps: 2 });
  w.createWater({ kind: 'plane', linearDrag: 3 });
  const halfHeight = 0.003, area = 0.25;
  const mass = 0.02, draft = mass / (1000 * area);
  const height = halfHeight - draft;
  const body = w.createBody({
    shape: box(0.25, halfHeight, 0.25), mass, position: [0, height - 0.00005, 0],
    rotation: [Math.sin(1e-5), 0, 0, Math.cos(1e-5)],
  });
  const p = new Float64Array(3), q = new Float64Array(4);
  for (let i = 0; i < 120; i++) {
    w.fixedStep();
    w.getPosition(body, p);
    w.getRotation(body, q);
    assert.ok(Math.abs(p[1] - height) < 0.00008, `step ${i} went to ${p[1]}`);
    assert.ok(Math.abs(q[0]) <= 1e-5, `step ${i} tilted to ${q[0]}`);
  }
  close(p[1], height);
  close(q[0], 0);
});

test('implicit flow and angular drag apply on every substep and respect locked axes', () => {
  const w = world({ gravity: [0, 0, 0], timestep: 0.1, substeps: 2, collisionSubsteps: 1 });
  w.createWater({ kind: 'plane', offset: 10, density: 0, linearDrag: 5, angularDrag: 10, velocity: [2, 0, -1] });
  const body = w.createBody({ shape: sphere(0.3), position: [0, 0, 0], angularVelocity: [0, 0, 5], locks: LOCK_TZ });
  w.fixedStep();
  const v = new Float64Array(3);
  w.getLinearVelocity(body, v);
  close(v[0], 2 * (1 - 1.25 ** -2));
  assert.equal(v[2], 0);
  w.getAngularVelocity(body, v);
  close(v[2], 5 * 1.5 ** -2);
});

test('displaced volume applies a torque around the centre of mass of a compound body', () => {
  const w = world();
  w.createWater({ kind: 'plane', linearDrag: 0, angularDrag: 0 });
  const shape = sphere(0.25);
  const body = w.createBody({
    shape: compound([{ shape, position: [-1, -1, 0] }, { shape, position: [1, 1, 0] }]),
    mass: 2 * shape.volume * 1000,
  });
  w.fixedStep();
  const v = new Float64Array(3);
  w.getAngularVelocity(body, v);
  close(v[0], 0);
  close(v[1], 0);
  assert.ok(v[2] < -0.02, `buoyant side should rotate upward, angular velocity ${v[2]}`);
});

test('water events identify live handles and account for destruction and re-entry', () => {
  const w = world({ maxWaters: 1, gravity: [0, 0, 0] });
  assert.throws(() => w.createWater({ kind: 'plane', normal: [0, 0, 0] }), /normal/);
  const water = w.createWater({ kind: 'plane' });
  assert.throws(() => w.createWater({ kind: 'plane' }), /capacity/);
  const body = w.createBody({ shape: sphere(0.5), position: [0, -0.2, 0] });
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, water]]);
  w.step(1 / 60);
  assert.deepEqual(events(w), []);
  w.setTransform(body, [0, 1, 0]);
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_EXIT, body, water]]);
  w.setTransform(body, [0, -1, 0]);
  w.step(1 / 60);
  w.step(0);
  assert.ok(w.destroyWater(water));
  assert.deepEqual(events(w), [[EVENT_WATER_EXIT, body, water]]);
  assert.ok(!w.destroyWater(water));
  const next = w.createWater({ kind: 'plane' });
  assert.notEqual(next, water);
  assert.ok(!w.isWaterValid(water));
  assert.ok(w.isWaterValid(next));
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, next]]);
  w.step(0);
  w.destroyBody(body);
  assert.deepEqual(events(w), [[EVENT_WATER_EXIT, body, next]]);
});

test('overlapping planes report both volumes and displace the body once', () => {
  const w = world();
  const shape = sphere(0.3);
  const a = w.createWater({ kind: 'plane' }), b = w.createWater({ kind: 'plane' });
  const body = w.createBody({ shape, mass: 500 * shape.volume });
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, a], [EVENT_WATER_ENTER, body, b]]);
  const v = new Float64Array(3);
  w.getLinearVelocity(body, v);
  close(v[1], 0);
});

test('snapshots restore water properties, handles, and the next immersion events', () => {
  const w = world();
  const dry = w.snapshot();
  const dryHash = w.hash();
  const water = w.createWater({ kind: 'plane', offset: -0.03, linearDrag: 2 });
  assert.notEqual(w.hash(), dryHash);
  w.restore(dry);
  assert.equal(w.hash(), dryHash);
  assert.ok(!w.isWaterValid(water));
  assert.equal(w.createWater({ kind: 'plane', offset: -0.03, linearDrag: 2 }), water);
  w.createBody({ shape: sphere(0.25), position: [0, 0.35, 0], mass: 25 });
  const start = w.snapshot();
  const run = (): { hash: number[]; transitions: number[][] } => {
    const hash: number[] = [], transitions: number[][] = [];
    for (let i = 0; i < 120; i++) {
      w.step(1 / 60);
      hash.push(w.hash());
      transitions.push(...events(w));
    }
    return { hash, transitions };
  };
  const first = run();
  assert.ok(first.transitions.some(e => e[0] === EVENT_WATER_ENTER));
  w.destroyWater(water);
  w.createWater({ kind: 'plane', offset: 2, density: 250 });
  w.restore(start);
  assert.ok(w.isWaterValid(water));
  assert.deepEqual(run(), first);
});

test('worlds without water keep the same checksums with water capacity enabled or disabled', () => {
  const a = world({ maxWaters: 0 }), b = world();
  const shape = sphere(0.25);
  for (const w of [a, b]) w.createBody({ shape, position: [0, 1, 0], mass: 10 });
  for (let i = 0; i < 60; i++) {
    a.fixedStep(); b.fixedStep();
    assert.equal(a.hash(), b.hash(), `step ${i}`);
  }
});

test('a water box clips a shallow body at both the side and the surface', () => {
  const w = world();
  const water = w.createWater({ kind: 'box', min: [-1, -1, -1], max: [0, 0, 1] });
  const shape = box(0.5, 0.5, 0.5);
  const body = w.createBody({ shape, mass: shape.volume * 250, locks: LOCK_RX | LOCK_RY | LOCK_RZ });
  for (let i = 0; i < 60; i++) w.fixedStep();
  const pos = new Float64Array(3);
  w.getPosition(body, pos);
  close(pos[1], 0);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, water]]);
});

test('a submerged sphere spanning a water-box side displaces only the wet half', () => {
  const w = world();
  w.createWater({ kind: 'box', min: [-2, -2, -2], max: [0, 2, 2] });
  const shape = sphere(0.2);
  const body = w.createBody({ shape, mass: 500 * shape.volume, locks: LOCK_RX | LOCK_RY | LOCK_RZ });
  for (let i = 0; i < 60; i++) w.fixedStep();
  const velocity = new Float64Array(3);
  w.getLinearVelocity(body, velocity);
  close(velocity[1], 0);
});

test('finite water boxes ignore bodies beyond their side walls and below their floor', () => {
  const w = world({ gravity: [0, 0, 0] });
  const min = [-2, -2, -2], max = [2, 0, 2];
  assert.throws(() => w.createWater({ kind: 'box', min, max: [2, -2, 2] }), /must exceed/);
  const water = w.createWater({ kind: 'box', min, max });
  // The world owns a copy of the bounds.
  max[0] = 15;
  const shape = sphere(0.2);
  const side = w.createBody({ shape, position: [2.4, -0.5, 0] });
  w.createBody({ shape, position: [0, -2.4, 0] });
  w.step(1 / 60);
  assert.deepEqual(events(w), []);
  w.setTransform(side, [1.9, -0.5, 0]);
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, side, water]]);
});
