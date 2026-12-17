import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWaterVolume, EVENT_WATER_ENTER, EVENT_WATER_EXIT, LOCK_RX, LOCK_RY, LOCK_RZ, LOCK_TZ, World, type WorldOptions } from '../../src/physics/index.ts';
import { boxFromHalfExtents, compound, sphereShape } from '../../src/physics/shapes.ts';
import { heightfield } from '../../src/physics/mesh-builder.ts';
import { compileWaves, sampleWaterField, sampleWaves } from '../../src/physics/water-surface.ts';
import { H } from './helpers.ts';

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
  const water = createWaterVolume(w, { kind: 'plane', normal: [2, 0, 0], offset: 1 });
  const shape = sphereShape(0.3);
  const body = w._createBody({ shape, mass: shape.volume * 500, position: [1, 0, 0] });
  for (let i = 0; i < 180; i++) w.fixedStep();
  const p = new Float64Array(3);
  H(w).getPosition(body, p);
  close(p[0], 1);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, water.id]]);
});

test('implicit heave and pitch restore equilibrium at a shallow box draft', () => {
  const w = world({ substeps: 2 });
  createWaterVolume(w, { kind: 'plane', linearDrag: 3 });
  const halfHeight = 0.003, area = 0.25;
  const mass = 0.02, draft = mass / (1000 * area);
  const height = halfHeight - draft;
  const body = w._createBody({
    shape: boxFromHalfExtents(0.25, halfHeight, 0.25), mass, position: [0, height - 0.00005, 0],
    quaternion: [Math.sin(1e-5), 0, 0, Math.cos(1e-5)],
  });
  const p = new Float64Array(3), q = new Float64Array(4);
  for (let i = 0; i < 120; i++) {
    w.fixedStep();
    H(w).getPosition(body, p);
    H(w).getRotation(body, q);
    assert.ok(Math.abs(p[1] - height) < 0.00008, `step ${i} went to ${p[1]}`);
    assert.ok(Math.abs(q[0]) <= 1e-5, `step ${i} tilted to ${q[0]}`);
  }
  close(p[1], height);
  close(q[0], 0);
});

test('implicit flow and angular drag apply on every substep and respect locked axes', () => {
  const w = world({ gravity: [0, 0, 0], timestep: 0.1, substeps: 2, collisionSubsteps: 1 });
  createWaterVolume(w, { kind: 'plane', offset: 10, density: 0, linearDrag: 5, angularDrag: 10, velocity: [2, 0, -1] });
  const body = w._createBody({ shape: sphereShape(0.3), position: [0, 0, 0], angularVelocity: [0, 0, 5], locks: LOCK_TZ });
  w.fixedStep();
  const v = new Float64Array(3);
  H(w).getLinearVelocity(body, v);
  close(v[0], 2 * (1 - 1.25 ** -2));
  assert.equal(v[2], 0);
  H(w).getAngularVelocity(body, v);
  close(v[2], 5 * 1.5 ** -2);
});

test('displaced volume applies a torque around the centre of mass of a compound body', () => {
  const w = world();
  createWaterVolume(w, { kind: 'plane', linearDrag: 0, angularDrag: 0 });
  const shape = sphereShape(0.25);
  const body = w._createBody({
    shape: compound([{ shape, position: [-1, -1, 0] }, { shape, position: [1, 1, 0] }]),
    mass: 2 * shape.volume * 1000,
  });
  w.fixedStep();
  const v = new Float64Array(3);
  H(w).getAngularVelocity(body, v);
  close(v[0], 0);
  close(v[1], 0);
  assert.ok(v[2] < -0.02, `buoyant side should rotate upward, angular velocity ${v[2]}`);
});

test('water events identify live handles and account for destruction and re-entry', () => {
  const w = world({ maxWaters: 1, gravity: [0, 0, 0] });
  assert.throws(() => createWaterVolume(w, { kind: 'plane', normal: [0, 0, 0] }), /normal/);
  const water = createWaterVolume(w, { kind: 'plane' });
  assert.throws(() => createWaterVolume(w, { kind: 'plane' }), /capacity/);
  const body = w._createBody({ shape: sphereShape(0.5), position: [0, -0.2, 0] });
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, water.id]]);
  w.step(1 / 60);
  assert.deepEqual(events(w), []);
  H(w).setTransform(body, [0, 1, 0]);
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_EXIT, body, water.id]]);
  H(w).setTransform(body, [0, -1, 0]);
  w.step(1 / 60);
  w.step(0);
  assert.ok(water.remove());
  assert.deepEqual(events(w), [[EVENT_WATER_EXIT, body, water.id]]);
  assert.ok(!water.remove());
  const next = createWaterVolume(w, { kind: 'plane' });
  assert.notEqual(next.id, water.id);
  assert.ok(!water.alive);
  assert.ok(next.alive);
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, next.id]]);
  w.step(0);
  H(w).destroyBody(body);
  assert.deepEqual(events(w), [[EVENT_WATER_EXIT, body, next.id]]);
});

test('overlapping planes report both volumes and displace the body once', () => {
  const w = world();
  const shape = sphereShape(0.3);
  const a = createWaterVolume(w, { kind: 'plane' }), b = createWaterVolume(w, { kind: 'plane' });
  const body = w._createBody({ shape, mass: 500 * shape.volume });
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, a.id], [EVENT_WATER_ENTER, body, b.id]]);
  const v = new Float64Array(3);
  H(w).getLinearVelocity(body, v);
  close(v[1], 0);
});

test('snapshots restore water properties, handles, and the next immersion events', () => {
  const w = world();
  const dry = w.snapshot();
  const dryHash = w.hash();
  const water = createWaterVolume(w, { kind: 'plane', offset: -0.03, linearDrag: 2 });
  assert.notEqual(w.hash(), dryHash);
  w.restore(dry);
  assert.equal(w.hash(), dryHash);
  assert.ok(!water.alive);
  const again = createWaterVolume(w, { kind: 'plane', offset: -0.03, linearDrag: 2 });
  assert.equal(again.id, water.id, 'restore rewound the handle');
  assert.ok(!water.alive && again.alive, 'the volume made after the restore is not the old object');
  w._createBody({ shape: sphereShape(0.25), position: [0, 0.35, 0], mass: 25 });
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
  assert.equal(again.remove(), true);
  createWaterVolume(w, { kind: 'plane', offset: 2, density: 250 });
  w.restore(start);
  assert.ok(again.alive && !water.alive, 'restore gives back the object of the volume in the snapshot');
  assert.deepEqual(run(), first);
});

test('worlds without water keep the same checksums with water capacity enabled or disabled', () => {
  const a = world({ maxWaters: 0 }), b = world();
  const shape = sphereShape(0.25);
  for (const w of [a, b]) w._createBody({ shape, position: [0, 1, 0], mass: 10 });
  for (let i = 0; i < 60; i++) {
    a.fixedStep(); b.fixedStep();
    assert.equal(a.hash(), b.hash(), `step ${i}`);
  }
});

test('a water box clips a shallow body at both the side and the surface', () => {
  const w = world();
  const water = createWaterVolume(w, { kind: 'box', min: [-1, -1, -1], max: [0, 0, 1] });
  const shape = boxFromHalfExtents(0.5, 0.5, 0.5);
  const body = w._createBody({ shape, mass: shape.volume * 250, locks: LOCK_RX | LOCK_RY | LOCK_RZ });
  for (let i = 0; i < 60; i++) w.fixedStep();
  const pos = new Float64Array(3);
  H(w).getPosition(body, pos);
  close(pos[1], 0);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, body, water.id]]);
});

test('a submerged sphere spanning a water-box side displaces only the wet half', () => {
  const w = world();
  createWaterVolume(w, { kind: 'box', min: [-2, -2, -2], max: [0, 2, 2] });
  const shape = sphereShape(0.2);
  const body = w._createBody({ shape, mass: 500 * shape.volume, locks: LOCK_RX | LOCK_RY | LOCK_RZ });
  for (let i = 0; i < 60; i++) w.fixedStep();
  const velocity = new Float64Array(3);
  H(w).getLinearVelocity(body, velocity);
  close(velocity[1], 0);
});

test('finite water boxes ignore bodies beyond their side walls and below their floor', () => {
  const w = world({ gravity: [0, 0, 0] });
  const min = [-2, -2, -2], max = [2, 0, 2];
  assert.throws(() => createWaterVolume(w, { kind: 'box', min, max: [2, -2, 2] }), /must exceed/);
  const water = createWaterVolume(w, { kind: 'box', min, max });
  // The world owns a copy of the bounds.
  max[0] = 15;
  const shape = sphereShape(0.2);
  const side = w._createBody({ shape, position: [2.4, -0.5, 0] });
  w._createBody({ shape, position: [0, -2.4, 0] });
  w.step(1 / 60);
  assert.deepEqual(events(w), []);
  H(w).setTransform(side, [1.9, -0.5, 0]);
  w.step(1 / 60);
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, side, water.id]]);
});

test('Gerstner sampling recovers the surface and fluid velocity at a displaced world point', () => {
  const amplitude = 0.3, steepness = 0.7, wavelength = 4, period = 2.5, time = 0.23;
  const wave = compileWaves([{ direction: [2, 0], amplitude, wavelength, period, steepness }]);
  assert.throws(() => compileWaves(Array(9).fill({ direction: [1, 0], amplitude, wavelength })), /at most 8/);
  const out = new Float64Array(4), base = 1.2;
  const freq = 2 * Math.PI / period;
  for (const x of [-1.4, -0.02, 0, 0.7, 1.25, 2.15]) {
    const phase = 2 * Math.PI / wavelength * x - freq * time;
    const worldX = x + steepness * amplitude * Math.cos(phase);
    sampleWaves(wave.data, 0, wave.data.length, Float64Array.of(worldX, 0, time, base, wave.chop), out);
    close(out[0], base + amplitude * Math.sin(phase), 1e-8);
    close(out[1], steepness * amplitude * freq * Math.sin(phase), 1e-8);
    close(out[2], -amplitude * freq * Math.cos(phase), 1e-8);
    close(out[3], 0);
  }
});

test('heightfield water interpolates the terrain triangles and respects its grid boundary', () => {
  const field = heightfield(2, 2, [0, 2, 1, 6], 1, 1).heightfield!;
  const origin = Float64Array.of(10, 4, -10), out = new Float64Array(4);
  sampleWaterField(field, origin, 0, Float64Array.of(10.75, -9.75), out);
  close(out[0], 6.5);
  sampleWaterField(field, origin, 0, Float64Array.of(10.25, -9.25), out);
  close(out[0], 6);

  const flat = heightfield(2, 2, [0.2, 0.2, 0.2, 0.2], 2, 2).heightfield!;
  const w = world();
  const water = createWaterVolume(w, { kind: 'heightfield', field: flat, origin: [-1, 0, -1] });
  flat.heights.fill(4);
  const shape = sphereShape(0.25);
  const wet = w._createBody({ shape, mass: shape.volume * 500, position: [0, 0.2, 0] });
  w._createBody({ shape, position: [2, 0, 0] });
  for (let i = 0; i < 10; i++) w.fixedStep();
  assert.deepEqual(events(w), [[EVENT_WATER_ENTER, wet, water.id]]);
  H(w).getPosition(wet, out);
  close(out[1], 0.2);
});

test('four disjoint buoyancy slices follow a full wavelength across a wide shape', () => {
  const w = world({ timestep: 1e-4, collisionSubsteps: 1, substeps: 1 });
  const waves = [{ direction: [1, 0], amplitude: 0.1, wavelength: 1, period: 1, steepness: 0 }];
  createWaterVolume(w, { kind: 'waves', waves, linearDrag: 0, angularDrag: 0 });
  const shape = boxFromHalfExtents(0.5, 0.15, 0.12), mass = 500 * shape.volume;
  const locks = LOCK_RX | LOCK_RY | LOCK_RZ;
  assert.throws(() => w._createBody({ shape, buoyancySlices: 5 }), /buoyancySlices/);
  const four = w._createBody({ shape, mass, position: [0.25, 0, 0], locks, buoyancySlices: 4 });
  const flat = w._createBody({ shape, mass, position: [0.25, 0, 2], locks });
  w.fixedStep();
  const out = new Float64Array(3);
  H(w).getLinearVelocity(four, out);
  close(out[1], 0, 1e-9);
  H(w).getLinearVelocity(flat, out);
  assert.ok(out[1] > 4e-4, `the single plane estimates a crest, got ${out[1]} m/s`);
});

test('waves wake bodies and replay from a snapshot with the same clock and surface', () => {
  const w = world();
  const water = createWaterVolume(w, {
    kind: 'waves', height: 0.03, waves: [{ direction: [1, 0], amplitude: 0.08, wavelength: 3, period: 2 }],
  });
  const shape = sphereShape(0.25);
  const body = w._createBody({ shape, mass: shape.volume * 500, position: [0, 0.06, 0], awake: false });
  assert.ok(!H(w).isAwake(body));
  w.step(1 / 60);
  assert.ok(H(w).isAwake(body));
  for (let i = 0; i < 45; i++) w.step(1 / 60);
  const snap = w.snapshot();
  const record = (): number[] => {
    const hashes: number[] = [];
    for (let i = 0; i < 90; i++) { w.step(1 / 60); hashes.push(w.hash()); }
    return hashes;
  };
  const first = record();
  water.remove();
  w.restore(snap);
  assert.ok(water.alive);
  assert.deepEqual(record(), first);
});
