import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONTACT_BEGIN_2D, CONTACT_END_2D, SENSOR_ENTER_2D, SENSOR_EXIT_2D, RayHit2D, World2D,
  boxShape2D, debugDraw2D, circleShape2D, convexShape2D, type Body2D, type WorldOptions2D } from '../../src/physics2d/index.ts';
import { replayPhysics2D } from '../../examples/physics2d/fixtures.ts';
import { physicsScenes2D } from '../../examples/physics2d/workload-scenes.ts';

const config = { maxBodies: 32, maxColliders: 48, maxContacts: 128, maxEvents: 64 } satisfies WorldOptions2D;
const point = new Float64Array(3);

function near(actual: number, expected: number, tolerance = 1e-10): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

function floor(world: World2D, y = 0): Body2D {
  return world.createBody({ type: 'static', y: y - 0.5, shape: boxShape2D(30, 1) });
}

function eventTypes(world: World2D): number[] {
  return Array.from(world.events.type.subarray(0, world.events.count));
}

test('a ray entering a box vertex reaches the polygon at every rotation', () => {
  const hit = new RayHit2D();
  for (let deg = 0; deg < 360; deg++) {
    const w = new World2D({ gravity: [0, 0] });
    const angle = deg * Math.PI / 180;
    w.createBody({ type: 'static', x: 0.3, y: 0.7, rotation: angle, shape: boxShape2D(1, 1) });
    const vx = 0.5 * (Math.cos(angle) - Math.sin(angle)), vy = 0.5 * (Math.sin(angle) + Math.cos(angle));
    const scale = 1 + 2 / Math.hypot(vx, vy);
    assert.ok(w.rayCast(0.3 + scale * vx, 0.7 + scale * vy, 0.3, 0.7, hit), `box at ${deg}°`);
    assert.ok(Math.abs(hit.fraction - 2 / (2 + Math.SQRT1_2)) < 1e-12);
  }
  const w = new World2D();
  w.createBody({ type: 'static', shape: boxShape2D(1, 1) });
  assert.equal(w.rayCast(-2, 0.50000001, 2, 0.50000001, hit), false, 'a ray outside the box stays a miss');
});

test('2D geometry canonicalizes winding and validates degenerate or concave input', () => {
  const polygon = convexShape2D([0, 0, 0, 2, 4, 2, 4, 0]);
  assert.deepEqual(polygon.vertices, [0, 0, 4, 0, 4, 2, 0, 2]);
  near(polygon.area, 8);
  near(polygon.centerX, 2);
  near(polygon.centerY, 1);
  near(polygon.inertia, 8 * (4 * 4 + 2 * 2) / 12);
  assert.throws(() => convexShape2D([0, 0, 2, 0, 0, 0]), /area/);
  assert.throws(() => convexShape2D([0, 0, 2, 0, 1, 0.3, 0, 2]), /convex/);
  assert.throws(() => boxShape2D(0, 1), /positive/);
  assert.throws(() => circleShape2D(NaN), /radius/);
});

test('fixed steps integrate gravity and torque, with bounded host catch-up', () => {
  const world = new World2D({ ...config, timestep: 0.01, maxStepsPerCall: 3, sleepDelay: 0 });
  const b = world.createBody({ y: 5, shape: boxShape2D(2, 1), density: 3 });
  assert.equal(b.mass, 6);
  near(b.inertia, 2.5);
  b.applyForce(0, 9.81 * 6 + 6, 1, 5);
  assert.equal(world.step(0.005), 0);
  assert.equal(world.step(0.005), 1);
  world.writeVelocity(b.id, point);
  near(point[1], 0.01); near(point[2], (9.81 * 6 + 6) * 0.01 / 2.5);
  near(b.velocity.y, 0.01); near(b.angularVelocity, point[2]);
  assert.equal(world.step(1), 3);
  near(world.stats.droppedTime, 0.97);
  near(world.writeVelocity(b.id, point)[1], 0.01 - 3 * 0.0981);
  assert.equal(world.stepCount, 4);
});

test('a fixed step wraps turns exactly as setting the rotation does, including both half turns', () => {
  const world = new World2D({ ...config, timestep: 1 });
  const spin = world.createBody({ type: 'kinematic' });
  const reference = world.createBody({ type: 'static' });
  for (const sign of [-1, 1]) {
    for (const turn of [0.125, Math.PI - 2 ** -51, Math.PI, Math.PI + 2 ** -51, 2 * Math.PI, 19.25 * Math.PI]) {
      spin.rotation = 0;
      spin.angularVelocity = sign * turn;
      reference.rotation = sign * turn;
      world.stepFixed();
      assert.equal(spin.rotation, reference.rotation);
      if (turn === Math.PI) assert.equal(spin.rotation, Math.PI);
    }
  }
});

test('off-center compound mass uses the parallel-axis theorem and preserves the authored pose', () => {
  const world = new World2D({ ...config, gravity: [0, 0] });
  const b = world.createBody({ x: 4, y: 5, rotation: Math.PI / 2 });
  const r = circleShape2D(1);
  const c1 = b.addCollider({ shape: r, x: -2 });
  b.addCollider({ shape: r, x: 2 });
  b.addCollider({ shape: r, x: 10, sensor: true });
  near(b.mass, 2 * Math.PI);
  near(b.inertia, 9 * Math.PI);
  near(world.writePose(b.id, point)[0], 4); near(point[1], 5);
  near(b.x, 4); near(b.y, 5);
  assert.equal(b.removeCollider(c1), true);
  near(b.mass, Math.PI);
  near(b.inertia, Math.PI / 2);
  near(world.writePose(b.id, point)[0], 4); near(point[1], 5);
  assert.ok(!b.hasCollider(c1));
  const replacement = b.addCollider({ shape: r, x: -2 });
  assert.notEqual(c1, replacement);
  assert.equal(b.removeCollider(c1), false, 'a stale collider id is not removed again');
  b.remove();
  assert.ok(!b.hasCollider(replacement));
  assert.notEqual(world.createBody().id, b.id);
});

test('a twelve-box stack settles within 5 seconds and stays asleep as one island', () => {
  const world = new World2D(config);
  floor(world);
  const shape = boxShape2D(0.5, 0.5), crates: Body2D[] = [];
  for (let i = 0; i < 12; i++) crates.push(world.createBody({ x: 0.003 * (i % 2), y: 0.255 + 0.505 * i, shape }));
  for (let i = 0; i < 420; i++) {
    world.stepFixed();
    assert.ok(world.stats.maxPenetration <= 0.005);
    if (i >= 299) assert.ok(crates.every(body => !body.awake), `awake at tick ${i + 1}`);
  }
  const top = crates[11];
  assert.ok(top.y > 5.7);
  crates[0].applyImpulse(0.4, 0);
  world.stepFixed();
  assert.ok(top.awake);
});

test('dense stacks stay supported and replay from a snapshot under rotated gravity', () => {
  const scene = physicsScenes2D().find(({ name }) => name === 'pile')!;
  const count = scene.bodies.length;
  for (const [angle, gravity] of [[Math.PI / 2, 9.81], [-0.53, 12], [0, 15.2]]) {
    const c = Math.cos(angle), s = Math.sin(angle);
    const settings = { gravity: [s * gravity, -c * gravity], maxBodies: count, maxColliders: count,
      maxContacts: count * 8, sleepDelay: 0 } satisfies WorldOptions2D;
    const world = new World2D(settings);
    const bodies = scene.bodies.map(def => {
      assert.equal(def.shape.kind, 'box');
      return world.createBody({ type: def.type, x: c * def.x - s * def.y, y: s * def.x + c * def.y, rotation: angle,
        shape: boxShape2D(def.shape.width, def.shape.height) });
    });
    for (let tick = 0; tick < 180; tick++) world.stepFixed();
    const restored = new World2D(settings);
    restored.restore(world.snapshot());
    assert.equal(restored.hash(), world.hash());
    for (let tick = 180; tick < 420; tick++) {
      world.stepFixed();
      restored.stepFixed();
      if (tick % 15 === 0 || tick === 419) assert.equal(restored.hash(), world.hash(), `diverged at tick ${tick + 1}`);
      if (tick >= 299) assert.ok(world.stats.maxPenetration <= 0.005, `penetration at tick ${tick + 1}`);
    }
    for (const body of bodies.slice(1)) {
      const { x, y } = body;
      assert.ok(Math.abs(c * x + s * y) < 10 && -s * x + c * y > 0.2, 'crate remains on the rotated floor');
    }
  }
});

test('distant support islands leave independent contact impulses and restitution alone', () => {
  const shape = boxShape2D(0.5, 0.5);
  const mixedWorld = (layout: 'none' | 'separate' | 'tower', restitution: number) => {
    const world = new World2D({ maxBodies: 40, maxColliders: 40, iterations: 1, sleepDelay: 0 });
    world.createBody({ type: 'static', y: -0.5, shape: boxShape2D(80, 1) });
    const isolated = world.createBody({ y: 0.249, velocity: [0, restitution ? -4 : 0], shape, restitution }).id;
    for (let i = 0; layout !== 'none' && i < 26; i++) {
      world.createBody({ x: layout === 'tower' ? 10 : 5 + i, y: layout === 'tower' ? 0.25 + 0.5 * i : 0.25, shape });
    }
    return { world, isolated };
  };
  for (const [layout, restitution] of [['separate', 0], ['tower', 0], ['tower', 0.75]] as const) {
    const baseline = mixedWorld('none', restitution), candidate = mixedWorld(layout, restitution);
    for (let tick = 0; tick < 3; tick++) {
      baseline.world.stepFixed();
      candidate.world.stepFixed();
      assert.deepEqual(candidate.world.writeVelocity(candidate.isolated, new Float64Array(3)),
        baseline.world.writeVelocity(baseline.isolated, new Float64Array(3)));
      if (tick === 0 && restitution) assert.ok(candidate.world.writeVelocity(candidate.isolated, point)[1] > 2.5);
    }
  }
});

test('circle contacts and restitution handle a slope and a grazing impact', () => {
  const world = new World2D({ ...config, gravity: [0, 0] });
  world.createBody({ type: 'static', rotation: 0.2, shape: boxShape2D(4, 0.2), restitution: 0.7, friction: 0.7 });
  const body = world.createBody({ x: -0.5, y: 0.5, velocity: [3, -5], shape: circleShape2D(0.15), friction: 0.7 }).id;
  let contact = false;
  for (let i = 0; i < 15; i++) { world.stepFixed(); contact ||= eventTypes(world).includes(CONTACT_BEGIN_2D); }
  world.writeVelocity(body, point);
  assert.ok(contact && point[1] > 1, `bounce velocity ${point[1]}`);
  assert.ok(Math.abs(point[2]) > 0.5, `spin ${point[2]}`);
  const a = world.createBody({ x: 5, y: 3, shape: circleShape2D(0.2) }), b = world.createBody({ x: 5, y: 3, shape: circleShape2D(0.2) });
  world.stepFixed();
  assert.ok(a.x < 5);
  assert.ok(b.x > 5);
});

test('a moving kinematic platform carries a body, which wakes again when support disappears', () => {
  const world = new World2D(config);
  const platform = world.createBody({ type: 'kinematic', y: -0.5, shape: boxShape2D(5, 1), friction: 1 });
  const crate = world.createBody({ y: 0.25, shape: boxShape2D(0.5, 0.5), friction: 1 });
  for (let i = 0; i < 90; i++) world.stepFixed();
  assert.ok(!crate.awake);
  platform.velocity.set(1, 0);
  for (let i = 0; i < 60; i++) world.stepFixed();
  assert.ok(crate.x > 0.7);
  assert.ok(crate.awake);
  platform.velocity.set(0, 0);
  for (let i = 0; i < 90; i++) world.stepFixed();
  assert.ok(!crate.awake);
  platform.remove();
  world.stepFixed();
  assert.deepEqual(eventTypes(world), [CONTACT_END_2D]);
  assert.ok(crate.velocity.y < 0);
});

test('queries read committed geometry, sensors are exact, and ended events retain old handles', () => {
  const world = new World2D({ ...config, gravity: [0, 0] });
  const sensor = world.createBody({ type: 'static' });
  const s = sensor.addCollider({ shape: boxShape2D(2, 2), sensor: true, category: 2 });
  const body = world.createBody({ x: 1.5001 });
  const c = body.addCollider({ shape: circleShape2D(0.5), category: 4 });
  world.stepFixed();
  assert.deepEqual(eventTypes(world), []);
  body.setPose(1.49, 0, 0);
  world.stepFixed();
  assert.deepEqual(eventTypes(world), [SENSOR_ENTER_2D]);
  const found = new Uint32Array(2);
  assert.equal(world.overlapPoint(0.995, 0, found), 2);
  assert.deepEqual([...found], [s, c]);
  assert.equal(world.overlapPoint(0.995, 0, found, { includeSensors: false }), 1);
  assert.equal(found[0], c);
  const hit = new RayHit2D();
  assert.ok(world.rayCast(-2, 0, 3, 0, hit));
  assert.equal(hit.collider, s);
  near(hit.fraction, 0.2); near(hit.normalX, -1);
  assert.ok(world.rayCast(1.49, 0, 3, 0, hit));
  assert.equal(hit.collider, c);
  assert.equal(hit.fraction, 0);
  assert.equal(world.overlapAabb(-2, -2, 2, 2, found, { mask: 4 }), 1);
  const both = world.overlapPoint({ point: [0.995, 0] });
  assert.ok(both.length === 2 && both[0] === sensor && both[1] === body);
  const reused: Body2D[] = [sensor, sensor, sensor];
  assert.ok(world.overlapAabb({ min: [-2, -2], max: [2, 2], filter: { mask: 4 }, out: reused }) === reused);
  assert.ok(reused.length === 1 && reused[0] === body);
  assert.equal(world.overlapPoint({ point: [9, 9], out: reused }).length, 0);
  assert.ok(both.length === 2 && both[0] === sensor && both[1] === body);
  const first = world.rayCast({ from: [-2, 0], to: [3, 0] });
  assert.equal(first?.collider, s);
  assert.equal(world.rayCast({ from: [-2, 0], to: [3, 0], filter: { includeSensors: false }, out: hit }), hit);
  assert.equal(hit.collider, c);
  assert.equal(world.rayCast({ from: [-2, 5], to: [3, 5], out: hit }), null);
  assert.equal(first?.collider, s);
  body.setColliderFilter(c, 4, 0);
  world.stepFixed();
  assert.deepEqual(eventTypes(world), [SENSOR_EXIT_2D]);
  body.setColliderFilter(c, 4, 2);
  world.stepFixed();
  body.removeCollider(c);
  const other = body.addCollider({ shape: circleShape2D(0.5), category: 4 });
  world.stepFixed();
  assert.deepEqual(eventTypes(world), [SENSOR_EXIT_2D, SENSOR_ENTER_2D]);
  assert.equal(world.events.colliderB[0], c);
  assert.equal(world.events.colliderB[1], other);
});

test('CCD stops a 100 m/s circle at a 1 cm wall, also at an oblique angle', () => {
  for (const angle of [0, 0.21]) {
    const world = new World2D({ ...config, gravity: [0, 0] });
    world.createBody({ type: 'static', rotation: angle, shape: boxShape2D(0.01, 4) });
    const ball = world.createBody({ ccd: true, x: -0.5, velocity: [100, 8] });
    assert.throws(() => ball.addCollider({ shape: boxShape2D(1, 1) }), /centered solid circle/);
    ball.addCollider({ shape: circleShape2D(0.05) });
    world.stepFixed();
    assert.equal(world.stats.ccdHits, 1);
    const normalDistance = ball.x * Math.cos(angle) + ball.y * Math.sin(angle);
    assert.ok(normalDistance <= -0.055 && normalDistance >= -0.0551, `wall distance ${normalDistance}`);
  }
});

test('snapshots restore the accumulator, handle generations, and warm contact state atomically', () => {
  const w = new World2D(config), copy = new World2D(config);
  floor(w);
  const b = w.createBody({ y: 0.5, shape: circleShape2D(0.5) });
  for (let i = 0; i < 50; i++) w.stepFixed();
  w.step(0.004);
  const snapshot = w.snapshot(new Uint8Array(w.snapshotBytes));
  copy.restore(snapshot);
  assert.equal(copy.hash(), w.hash());
  const twin = copy.body(b.id)!;
  assert.ok(twin !== b && twin.alive && twin.y === b.y);
  for (let i = 0; i < 120; i++) {
    if (i % 24 === 0) { b.applyImpulse(0.05, 0.15); twin.applyImpulse(0.05, 0.15); }
    assert.equal(copy.step(0.014), w.step(0.014));
    assert.deepEqual(eventTypes(copy), eventTypes(w));
    assert.equal(copy.hash(), w.hash(), `tick ${i}`);
  }
  const hash = copy.hash();
  snapshot[snapshot.length - 1] ^= 1;
  assert.throws(() => copy.restore(snapshot), /invalid payload/);
  assert.equal(copy.hash(), hash);
  assert.throws(() => copy.restore(new World2D(config).snapshot().subarray(1)), /incompatible size/);
  assert.throws(() => new World2D({ ...config, gravity: [0, 0] }).restore(w.snapshot()), /settings/);
});

test('restoring a reused collider slot rebuilds its polygon geometry', () => {
  const world = new World2D(config), hit = new RayHit2D();
  const body = world.createBody({ type: 'static', rotation: 0.13 });
  const collider = body.addCollider({ shape: boxShape2D(1.7, 0.6), rotation: 0.31 });
  const snapshot = world.snapshot();
  assert.ok(world.rayCast(-3, 0, 6, 0, hit));
  const original = [hit.fraction, hit.normalX, hit.normalY];
  body.removeCollider(collider);
  body.addCollider({ shape: boxShape2D(0.35, 2.4), rotation: -0.43 });
  assert.ok(world.rayCast(-3, 0, 6, 0, hit));
  assert.notDeepEqual([hit.fraction, hit.normalX, hit.normalY], original);
  world.restore(snapshot);
  assert.ok(world.rayCast(-3, 0, 6, 0, hit));
  assert.deepEqual([hit.fraction, hit.normalX, hit.normalY], original);
});

test('capacity pressure is bounded and reported, and debug lines fill caller-owned storage', () => {
  const world = new World2D({ ...config, maxEvents: 0, maxContacts: 1, gravity: [0, 0] });
  for (let i = 0; i < 3; i++) {
    world.createBody({ shape: circleShape2D(0.5), sensor: true });
  }
  world.stepFixed();
  assert.equal(world.stats.candidatePairs, 3);
  assert.equal(world.stats.droppedContacts, 2);
  assert.equal(world.events.dropped, 1);
  assert.equal(world.events.count, 0);
  const lines = new Float64Array(8);
  assert.equal(debugDraw2D(world, lines), 2);
  assert.equal(lines[0], 0.5);
  assert.equal(lines[2], lines[4]);
});

test('sweep ordering agrees with brute-force sensor overlaps and survives slot churn', () => {
  const world = new World2D({ ...config, maxEvents: 512, maxContacts: 256, gravity: [0, 0] });
  const circle = circleShape2D(0.7);
  let seed = 41;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pairs = new Set<string>(), expected = new Set<string>();
  const slots = Array.from({ length: 20 }, () => {
    const body = world.createBody({ type: 'kinematic' });
    const collider = body.addCollider({ shape: circle, sensor: true });
    return { body, collider, x: 0, y: 0 };
  });
  const key = (a: number, b: number) => `${Math.min(a, b)}:${Math.max(a, b)}`;
  for (let frame = 0; frame < 20; frame++) {
    expected.clear();
    for (let i = 0; i < slots.length; i++) {
      const item = slots[i];
      if (frame % 2 === 1 && i === frame % slots.length) {
        item.body.remove();
        item.body = world.createBody({ type: 'kinematic' });
        item.collider = item.body.addCollider({ shape: circle, sensor: true });
      }
      item.x = next() * 7 - 3.5; item.y = next() * 7 - 3.5;
      item.body.setPose(item.x, item.y, 0);
      for (let j = 0; j < i; j++) {
        const other = slots[j], dx = item.x - other.x, dy = item.y - other.y;
        if (dx * dx + dy * dy <= 1.4 * 1.4) expected.add(key(item.collider, other.collider));
      }
    }
    world.stepFixed();
    for (let i = 0; i < world.events.count; i++) {
      const pair = key(world.events.colliderA[i], world.events.colliderB[i]);
      if (world.events.type[i] === SENSOR_ENTER_2D) {
        assert.ok(!pairs.has(pair));
        pairs.add(pair);
      } else assert.ok(pairs.delete(pair));
    }
    assert.deepEqual(pairs, expected, `sensor pairs at tick ${frame}`);
  }
});

test('the broad phase sweeps the sparse projection for a column of sensors', () => {
  const count = 192;
  const world = new World2D({ maxBodies: count, maxColliders: count, maxContacts: count });
  const circle = circleShape2D(0.22);
  for (let i = 0; i < count; i++) {
    world.createBody({ type: 'kinematic', y: i * 0.7, shape: circle, sensor: true });
  }
  world.stepFixed();
  assert.equal(world.stats.broadPhaseChecks, 0);
  assert.equal(world.stats.candidatePairs, 0);
});

test('the 900-tick playground replay agrees after snapshot restores', () => {
  const result = replayPhysics2D();
  assert.equal(result.digest, result.resumed);
  assert.ok(result.ccdHits >= 5);
  assert.ok(result.eventCount > 20);
});

test('CCD contacts report impact data once and end on separation, also across restore', () => {
  for (const ballFirst of [true, false]) {
    const w = new World2D({ ...config, gravity: [0, 0] });
    const circle = () => w.createBody({ ccd: true, velocity: [120, 0], shape: circleShape2D(0.1), restitution: 1 });
    const wall = () => w.createBody({ type: 'static', x: 1, shape: boxShape2D(0.1, 10) });
    const [ball, target] = ballFirst ? [circle(), wall()] : [wall(), circle()].reverse();
    let hits = 0;
    ball.on('contact', hit => {
      assert.ok(hit.other === target);
      near(hit.speed, 120);
      near(hit.point.x, 0.95); near(hit.point.y, 0);
      near(hit.normal.x, 1); near(hit.normal.y, 0);
      hits++;
    });
    target.on('contact', hit => near(hit.normal.x, -1));
    w.stepFixed();
    assert.equal(w.stats.ccdHits, 1);
    assert.deepEqual(eventTypes(w), [CONTACT_BEGIN_2D]);
    const impact = w.snapshot();
    for (const restore of [false, true]) {
      if (restore) w.restore(impact);
      w.stepFixed();
      assert.deepEqual(eventTypes(w), [CONTACT_END_2D]);
      w.stepFixed();
      assert.deepEqual(eventTypes(w), []);
    }
    assert.equal(hits, 1);
  }
});

test('a CCD hit followed by a resting contact gives no second begin', () => {
  const w = new World2D({ ...config, gravity: [0, 0] });
  w.createBody({ type: 'static', x: 1, shape: boxShape2D(0.1, 10) });
  w.createBody({ ccd: true, velocity: [120, 0], shape: circleShape2D(0.1) });
  w.step(3 * w.timestep);
  assert.deepEqual(eventTypes(w), [CONTACT_BEGIN_2D]);
  assert.equal(w.stats.contacts, 1);
});
