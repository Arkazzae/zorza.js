// Body, collider and joint handles (ARCHITECTURE §12, §15): slot and
// generation in one small integer, dead from the destroy on, never mistaken
// for the object that reuses the slot; what every method does with a dead
// handle; events, queries and writeTransforms; the generation wrap; and the
// step itself, which works on slots and must give the bits it gave before
// handles had generations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, H, S, obj, ground, run, firstDiff } from './helpers.ts';
import { boxShape, sphereShape, capsuleShape, axisAngle, createJoint, type Joint } from '../../src/physics/index.ts';
import { EVENT_CONTACT_BEGIN, EVENT_CONTACT_END, EVENT_JOINT_BREAK, EVENT_SENSOR_ENTER } from '../../src/physics/events.ts';
import { PointHit, QueryFilter, RayHit, ShapeHit, rayCastCollider } from '../../src/physics/queries.ts';

/** Every write a game can make through a body handle, with arguments that would change a live body. */
function writeThrough(w: World, h: number): void {
  H(w).setTransform(h, [5, 5, 5], [0, 0.6, 0, 0.8]);
  H(w).setLinearVelocity(h, 1, 2, 3);
  H(w).setAngularVelocity(h, 1, 2, 3);
  H(w).applyForce(h, 10, 10, 10, [0, 1, 0]);
  H(w).applyTorque(h, 1, 1, 1);
  H(w).applyImpulse(h, 1, 1, 1, [0.1, 0, 0]);
  H(w).applyAngularImpulse(h, 1, 1, 1);
  H(w).moveKinematic(h, [1, 1, 1], [0, 0, 0, 1], 1 / 60);
  H(w).setGravityScale(h, 3);
  H(w).setDamping(h, 2, 2);
  H(w).setLocks(h, 63);
  H(w).setBullet(h, true);
  H(w).wakeBody(h);
  H(w).sleepBody(h);
}

test('a failed body creation leaves available slots and the snapshot intact', () => {
  const shape = S.sphereShape(0.1);
  const two = S.compound([{ shape, position: [-0.5, 0, 0] }, { shape, position: [0.5, 0, 0] }]);
  const w = new World({ maxBodies: 4, maxColliders: 2 });
  w._createBody({ shape });
  const expected = w.snapshot();
  for (let i = 0; i < 4; i++) {
    assert.throws(() => w._createBody({ shape: two }), /collider capacity 2/);
    assert.equal(firstDiff(w.snapshot(), expected), -1);
  }
  assert.ok(w._createBody({ shape }));
  assert.throws(() => w._createBody({ shape }), /collider capacity 2/);
  assert.ok(w._createBody());
  assert.ok(w._createBody());
  assert.throws(() => w._createBody({ shape }), /body capacity 4/);
});

test('rejecting a static-only child on a dynamic body creates no partial collider', () => {
  const w = new World({ maxBodies: 4, maxColliders: 2 });
  const plane = S.halfSpace(0, 1, 0, 0), sphere = S.sphereShape(0.1);
  const mixed = S.compound([{ shape: sphere, position: [0, 1, 0] }, { shape: plane, position: [0, 0, 0] }]);
  const expected = w.snapshot();
  for (const shape of [mixed, plane]) {
    assert.throws(() => w._createBody({ shape }), /can only be used on static or kinematic bodies/);
    assert.equal(firstDiff(w.snapshot(), expected), -1);
  }
  assert.ok(w._createBody({ type: 'kinematic', shape: mixed }));
  assert.equal(w.stats.bodies, 1);
  assert.equal(w.stats.colliders, 2);
});

test('handles: slot and generation, 0 never live, one split for bodies, colliders and joints', () => {
  const w = new World();
  // Default capacities: 4 096 bodies, 8 192 colliders, 1 024 joints; slots 0 … 8 191 take 13 bits.
  assert.equal(w.generationLimit, 2 ** 17 - 1);
  const a = w._createBody({ shape: S.sphereShape(0.1) });
  const b = w._createBody({ shape: S.sphereShape(0.1), position: [1, 0, 0] });
  assert.ok(a > 0 && a < 2 ** 30 && b > 0 && b < 2 ** 30);
  assert.equal(w.slotOf(a), 0, 'a fresh world hands out slots from 0');
  assert.equal(w.slotOf(b), 1);
  assert.equal(a & (2 ** 13 - 1), 0);
  assert.equal(a >>> 13, 1, 'first generation 1');
  for (const dead of [0, -1, 1, 0.5, NaN, 2 ** 31, a + 2 ** 13]) {
    assert.equal(H(w).isValid(dead), false, `isValid(${dead})`);
    assert.equal(w.slotOf(dead), -1);
  }
  // The three kinds are separate spaces: a body handle is not a collider or joint handle.
  const j = createJoint(w, { type: 'ball', bodyA: obj(w, a), bodyB: obj(w, b), anchor: [0.5, 0, 0] });
  assert.ok(j.alive && j.slot === 0);
  assert.equal((w.colliderSlotOf(j.id) >= 0), true, 'the first collider and the first joint share their handle value');
  assert.equal((w.colliderBody(a)?.id ?? 0), a, 'collider handle values overlap body handle values: check with the right method');
});

test('a destroyed body\'s handle stays dead when its slot is reused: reads answer fixed values, writes do nothing', () => {
  const w = new World({ enableSleep: false });
  const g = ground(w);
  const a = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0, 1, 0] });
  const slot = w.slotOf(a);
  const aObj = obj(w, a);
  assert.equal(H(w).destroyBody(a), true);
  assert.equal(H(w).destroyBody(a), false, 'a second destroy is a no-op');
  assert.equal(H(w).isValid(a), false);
  assert.equal(w.slotOf(a), -1);
  const b = w._createBody({ shape: S.sphereShape(0.2), position: [2, 1, 0], velocity: [0.5, 0, 0] });
  assert.equal(w.slotOf(b), slot, 'the new body reuses the slot');
  assert.notEqual(b, a);
  assert.equal(H(w).isValid(a), false, 'the old handle does not name the new body');
  run(w, 10);
  // Writes through the dead handle change nothing at all: the whole state is the same bytes.
  const before = w.snapshot();
  writeThrough(w, a);
  assert.equal(firstDiff(w.snapshot(), before), -1, 'writes through a dead handle are no-ops');
  assert.equal(H(w).destroyBody(a), false);
  assert.ok(H(w).isValid(b), 'the body in the reused slot lives on');
  // Reads: false and `out` untouched, or 0 / false / −1.
  const out = [7, 7, 7, 7];
  const h = H(w);
  for (const read of [h.getPosition, h.getRotation, h.getCenterOfMass, h.getLinearVelocity, h.getAngularVelocity]) {
    assert.equal(read.call(h, a, out), false);
    assert.deepEqual(out, [7, 7, 7, 7]);
  }
  assert.equal(H(w).getMass(a), 0);
  assert.equal(H(w).isAwake(a), false);
  assert.equal(w.nextContactEdge(a, -2), -1);
  const m = new Float32Array(24).fill(9);
  w.writeMatrices([a, b], 2, m);
  assert.deepEqual(Array.from(m.subarray(0, 12)), new Array(12).fill(9), 'a dead handle\'s matrix is left as it was');
  assert.notEqual(m[15], 9, 'the live body\'s matrix is written');
  // Creating something on a dead body throws, as before for joints.
  assert.throws(() => H(w).addCollider(a, { shape: S.sphereShape(0.1) }), /live body/);
  assert.throws(() => createJoint(w, { type: 'ball', bodyA: aObj, bodyB: obj(w, g) }), /live bodies/);
  // The live body still answers, and the same writes through its handle do change the state.
  const p = [0, 0, 0];
  assert.equal(H(w).getPosition(b, p), true);
  assert.ok(p[0] > 2, 'the new body moved on its own velocity');
  writeThrough(w, b);
  assert.notDeepEqual(w.snapshot(), before);
});

test('collider handles: dead after removeCollider or their body\'s destruction, never the collider that reuses the slot', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const a = w._createBody({ type: 'static', shape: S.boxShape(1, 1, 1), position: [0, 0, 3] });
  const b = w._createBody({ type: 'static', position: [0, 0, 6] });
  const c1 = H(w).addCollider(a, { shape: S.sphereShape(0.2), position: [0, 1, 0] });
  assert.equal((w.colliderBody(c1)?.id ?? 0), a);
  const slot = w.colliderSlotOf(c1);
  assert.equal(w._removeCollider(c1), true);
  assert.equal(w._removeCollider(c1), false);
  const c2 = H(w).addCollider(b, { shape: S.boxShape(1, 1, 1) });
  assert.equal(w.colliderSlotOf(c2), slot, 'the new collider reuses the slot');
  assert.notEqual(c2, c1);
  assert.equal((w.colliderSlotOf(c1) >= 0), false);
  assert.equal((w.colliderBody(c1)?.id ?? 0), 0);
  const colliders = w.stats.colliders;
  assert.equal(w._removeCollider(c1), false, 'removing through the dead handle does not remove the new collider');
  assert.equal(w.stats.colliders, colliders);
  const hit = new RayHit();
  assert.equal(rayCastCollider(w, c1, 0, 0, 0, 0, 0, 1, 10, hit), false);
  assert.equal(rayCastCollider(w, c2, 0, 0, 0, 0, 0, 1, 10, hit), true);
  assert.equal(hit.collider, c2);
  assert.equal(hit.body?.id, b);
  // The collider createBody made: its handle comes back from a query, and dies with its body.
  assert.ok(w.rayCast(0, 0, 0, 0, 0, 1, 10, hit));
  assert.equal(hit.body?.id, a);
  const own = hit.collider;
  assert.ok((w.colliderSlotOf(own) >= 0) && (w.colliderBody(own)?.id ?? 0) === a);
  H(w).destroyBody(a);
  assert.equal((w.colliderSlotOf(own) >= 0), false);
  assert.equal((w.colliderBody(own)?.id ?? 0), 0);
});

test('joint handles: dead after destroyJoint, never the joint that reuses the slot; reads and writes of a dead joint', () => {
  const w = new World({ enableSleep: false });
  const post = w.staticBody().id;
  const door = w._createBody({ shape: S.boxShape(1, 2, 0.1), position: [0.5, 1, 0] });
  const arm = w._createBody({ shape: S.boxShape(0.1, 0.6, 0.1), position: [3, 1, 0] });
  const j1 = createJoint(w, { type: 'hinge', bodyA: obj(w, post), bodyB: obj(w, door), anchor: [0, 1, 0], axis: [0, 1, 0] });
  const slot = (j1.alive ? j1.slot : -1);
  assert.equal(j1.remove(), true);
  assert.equal(j1.remove(), false);
  const j2 = createJoint(w, { type: 'hinge', bodyA: obj(w, post), bodyB: obj(w, arm), anchor: [3, 1.3, 0], axis: [0, 0, 1], lower: -0.5, upper: 0.5 });
  assert.equal((j2.alive ? j2.slot : -1), slot, 'the new joint reuses the slot');
  assert.ok(j2 !== j1);
  assert.equal(j1.alive, false);
  run(w, 20);
  const before = w.snapshot();
  j1.setMotor(5, 1000);
  j1.setLimits(-0.01, 0.01);
  j1.setSpring(10, 1, 0.1);
  assert.equal(j1.remove(), false);
  assert.equal(firstDiff(w.snapshot(), before), -1, 'writes through a dead joint handle are no-ops');
  assert.equal(j1.value, 0);
  assert.equal(j1.force, 0);
  assert.equal(j1.torque, 0);
  assert.equal(j1.broken, false);
  const out = [7, 7, 7, 7, 7, 7];
  assert.ok(j1.anchors(out) === out);
  assert.deepEqual(out, [0, 0, 0, 0, 0, 0], 'a removed joint reads zeros');
  j2.anchors(out);
  assert.ok(out.some(v => v !== 0), 'the live joint writes its anchors');
  assert.ok(j2.alive && j2.force > 0, 'the joint in the reused slot holds the arm');
  j2.setMotor(5, 1000);
  assert.notDeepEqual(w.snapshot(), before, 'the same write through the live handle does change the state');
});

test('a joint whose body is destroyed is destroyed with it (not broken): its handle dies, the other body wakes', () => {
  const w = new World();
  const top = w.staticBody().id;
  const bob = w._createBody({ shape: S.sphereShape(0.1), position: [0, 1, 0] });
  const tail = w._createBody({ shape: S.sphereShape(0.1), position: [0, 0.5, 0] });
  const j1 = createJoint(w, { type: 'ball', bodyA: obj(w, top), bodyB: obj(w, bob), anchor: [0, 1.5, 0] });
  const j2 = createJoint(w, { type: 'distance', bodyA: obj(w, bob), bodyB: obj(w, tail) });
  run(w, 240);
  assert.ok(!H(w).isAwake(bob) && !H(w).isAwake(tail), 'the chain fell asleep');
  w.step(1 / 60);
  assert.equal(w.stats.joints, 2);
  H(w).destroyBody(bob);
  assert.equal(j1.alive, false);
  assert.equal(j2.alive, false);
  assert.equal(w.stats.joints, 0);
  assert.equal(j2.remove(), false);
  assert.ok(H(w).isAwake(tail), 'the body on the other end was woken');
  for (let k = 0; k < w.events.count; k++) assert.notEqual(w.events.type[k], EVENT_JOINT_BREAK, 'destroying is not breaking');
  // The static anchor lives on, and staticBody() keeps returning it.
  assert.equal(w.staticBody().id, top);
});

test('a broken joint lives on until destroyJoint; its break event carries handles', () => {
  const w = new World({ enableSleep: false });
  const hook = w.staticBody().id;
  const heavy = w._createBody({ shape: S.boxShape(0.1, 0.1, 0.1), position: [1, 1, 0], density: 8000 });
  const j = createJoint(w, { type: 'ball', bodyA: obj(w, hook), bodyB: obj(w, heavy), anchor: [1, 1.05, 0], breakForce: 20 });
  let seen = 0;
  for (let i = 0; i < 30 && !seen; i++) {
    w.step(1 / 60);
    const E = w.events;
    for (let e = 0; e < E.count; e++) if (E.type[e] === EVENT_JOINT_BREAK) {
      seen++;
      assert.equal(E.colliderA[e], j.id, 'the joint handle');
      assert.equal(E.colliderB[e], 0, 'no second collider');
      assert.deepEqual([E.bodyA[e], E.bodyB[e]], [hook, heavy], 'body handles');
    }
  }
  assert.equal(seen, 1);
  assert.ok(j.alive && j.broken);
  assert.equal(j.remove(), true);
  assert.ok(!j.alive && !j.broken);
});

test('events carry handles, also when the slot is reused before the game reads them', () => {
  const w = new World();
  const g = ground(w);
  const ball = w._createBody({ shape: S.sphereShape(0.1), position: [0, 0.3, 0] });
  const sensor = w._createBody({ type: 'static', shape: S.boxShape(0.6, 0.6, 0.6), position: [2, 0.3, 0], sensor: true });
  const probe = w._createBody({ shape: S.sphereShape(0.05), position: [2, 1, 0] });
  let begin = -1, enter = -1;
  for (let i = 0; i < 60; i++) {
    w.step(1 / 60);
    const E = w.events;
    for (let e = 0; e < E.count; e++) {
      const pair = [E.bodyA[e], E.bodyB[e]].sort((x, y) => x - y);
      if (E.type[e] === EVENT_CONTACT_BEGIN && pair.includes(ball)) {
        begin = e;
        assert.deepEqual(pair, [g, ball].sort((x, y) => x - y));
        assert.deepEqual([(w.colliderBody(E.colliderA[e])?.id ?? 0), (w.colliderBody(E.colliderB[e])?.id ?? 0)], [E.bodyA[e], E.bodyB[e]], 'collider handles name the bodies\' colliders');
      }
      if (E.type[e] === EVENT_SENSOR_ENTER) {
        enter = e;
        assert.deepEqual(pair, [sensor, probe].sort((x, y) => x - y));
      }
    }
  }
  assert.ok(begin >= 0 && enter >= 0, 'contact and sensor events seen');
  // destroyBody raises the end event of the resting contact with the handles it kills.
  const ballCollider = (() => { const hit = new RayHit(); w.rayCast(0, 2, 0, 0, -1, 0, 5, hit); assert.equal(hit.body?.id, ball); return hit.collider; })();
  w.events.clear();
  const ballSlot = w.slotOf(ball);
  H(w).destroyBody(ball);
  const reuse = w._createBody({ shape: S.sphereShape(0.1), position: [0, 0.3, 0] });
  assert.equal(w.slotOf(reuse), ballSlot, 'the new body took the slot before the queue was read');
  const E = w.events;
  let end = -1;
  for (let e = 0; e < E.count; e++) if (E.type[e] === EVENT_CONTACT_END) end = e;
  assert.ok(end >= 0, 'end event raised by destroyBody');
  assert.ok([E.bodyA[end], E.bodyB[end]].includes(ball));
  assert.ok([E.colliderA[end], E.colliderB[end]].includes(ballCollider));
  assert.equal(H(w).isValid(ball), false, 'it names the destroyed body');
  assert.ok(![E.bodyA[end], E.bodyB[end]].includes(reuse), 'not the body that took its slot');
  assert.equal((w.colliderSlotOf(ballCollider) >= 0), false);
});

test('queries give bodies; a removed excluded body excludes nothing, not the body that took its slot', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const a = w.createBody({ type: 'static', shape: S.boxShape(1, 1, 1), position: [0, 0, 2] });
  const f = new QueryFilter();
  f.excludeBody = a;
  const hit = new RayHit();
  assert.equal(w.rayCast(0, 0, 0, 0, 0, 1, 10, hit, f), false, 'the live excluded body is skipped');
  a.remove();
  const b = w.createBody({ type: 'static', shape: S.boxShape(1, 1, 1), position: [0, 0, 4] });
  assert.equal(b.slot, 0, 'b took a\'s slot');
  assert.equal(w.rayCast(0, 0, 0, 0, 0, 1, 10, hit, f), true, 'the removed excluded body does not exclude b');
  assert.ok(hit.body === b);
  assert.ok(w.colliderBody(hit.collider) === b);
  const sh = new ShapeHit(), ph = new PointHit();
  assert.ok(w.shapeCast(S.sphereShape(0.1), [0, 0, 0], [0, 0, 0, 1], 0, 0, 1, 10, sh, f) && sh.body === b && w.colliderBody(sh.collider) === b);
  assert.ok(w.closestPoint(0, 0, 0, 10, ph, f) && ph.body === b && w.colliderBody(ph.collider) === b);
  const out = new Int32Array(4);
  const n = w.overlapAabb(-1, -1, 3, 1, 1, 5, out, f);
  assert.equal(n, 1);
  assert.ok(w.colliderBody(out[0]) === b);
  assert.equal(w.overlapShape(S.sphereShape(0.6), [0, 0, 4], [0, 0, 0, 1], out, f), 1);
  assert.ok(w.colliderBody(out[0]) === b);
  f.excludeBody = b;
  assert.equal(w.rayCast(0, 0, 0, 0, 0, 1, 10, hit, f), false);
  assert.ok(new QueryFilter().excludeBody === null, 'null means none');
  assert.throws(() => w.rayCast(0, 0, 0, 0, 0, 1, 10, hit, { excludeBody: b.id as never }), /excludeBody takes the Body/);
});

test('writeTransforms keeps the slot layout: a body\'s pose is at offset + slotOf(handle) · stride', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const hs = [0, 1, 2, 3].map(i => w._createBody({ shape: S.sphereShape(0.1), position: [i, 2 * i, 0], quaternion: axisAngle(0, 1, 0, i) }));
  H(w).destroyBody(hs[1]);
  const reuse = w._createBody({ shape: S.sphereShape(0.1), position: [9, 8, 7] });
  const out = new Float64Array(3 + 8 * 4).fill(-1);
  assert.equal(w.writeTransforms(out, 8, 3), 4, 'four body slots');
  const p = [0, 0, 0], q = [0, 0, 0, 1];
  for (const h of [hs[0], hs[2], hs[3], reuse]) {
    const o = 3 + 8 * w.slotOf(h);
    H(w).getPosition(h, p); H(w).getRotation(h, q);
    assert.deepEqual(Array.from(out.subarray(o, o + 7)), [...p, ...q]);
  }
  assert.equal(w.slotOf(reuse), w.slotOf(hs[2]) - 1, 'the new body sits in the destroyed one\'s slot');
});

test('restore brings handles back: dead ones live again, later ones die, and the next ones repeat', () => {
  const w = new World();
  ground(w);
  const a = w._createBody({ shape: S.sphereShape(0.1), position: [0, 1, 0] });
  const snap = w.snapshot();
  H(w).destroyBody(a);
  const b = w._createBody({ shape: S.sphereShape(0.1), position: [0, 2, 0] });
  const c = w._createBody({ shape: S.sphereShape(0.1), position: [0, 3, 0] });
  w.restore(snap);
  assert.ok(H(w).isValid(a));
  assert.ok(!H(w).isValid(b) && !H(w).isValid(c));
  H(w).destroyBody(a);
  assert.equal(w._createBody({ shape: S.sphereShape(0.1), position: [0, 2, 0] }), b, 'the same history hands out the same handles');
});

test('generations wrap after generationLimit reuses of one slot, skipping 0; the wrap is counted', () => {
  const w = new World();
  const L = w.generationLimit;
  const first = w._createBody({});
  const seen = new Set<number>([first]);
  let h = first;
  for (let k = 1; k < L; k++) {
    H(w).destroyBody(h);
    h = w._createBody({});
    assert.ok(h > 0 && h < 2 ** 30);
    seen.add(h);
  }
  assert.equal(seen.size, L, 'generationLimit distinct handles before one repeats');
  assert.equal(w.stats.generationWraps, 0);
  H(w).destroyBody(h);
  assert.equal(w.stats.generationWraps, 1);
  h = w._createBody({});
  assert.equal(h, first, 'the generationLimit-th reuse repeats the first handle');
  assert.equal(w.slotOf(h), 0);
  // Collider and joint slots count their wraps in the same stat.
  const c = H(w).addCollider(h, { shape: S.sphereShape(0.1) });
  let cc = c;
  for (let k = 0; k < L; k++) { w._removeCollider(cc); cc = H(w).addCollider(h, { shape: S.sphereShape(0.1) }); }
  assert.equal(cc, c);
  assert.equal(w.stats.generationWraps, 2);
});

/**
 * Bodies, colliders and joints created and destroyed while a pile moves,
 * tracked by logical index so that no handle is used after its object died.
 * Integer random numbers and math.ts's axisAngle: the same bits everywhere.
 */
function churn(steps: number): { hashes: number[]; events: number; count: number } {
  const w = new World({ maxBodies: 128, maxJoints: 32 });
  w._createBody({ type: 'static', shape: boxShape(12, 1, 12), position: [0, -0.5, 0] });
  const shapes = [boxShape(0.4, 0.3, 0.2), sphereShape(0.15), capsuleShape(0.08, 0.24)];
  let seed = 2024;
  const rnd = (): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
  const spawn = (i: number): number => w._createBody({
    shape: shapes[i % 3], position: [(rnd() - 0.5) * 3, 0.4 + rnd() * 3, (rnd() - 0.5) * 3], quaternion: axisAngle(0, 1, 0, rnd() * 3), friction: 0.5, restitution: 0.1,
  });
  const bodies: number[] = [];
  for (let i = 0; i < 48; i++) bodies.push(spawn(i));
  const joints: { id: Joint; a: number; b: number }[] = [];
  for (let i = 0; i < 6; i++) joints.push({ id: createJoint(w, { type: 'ball', bodyA: obj(w, bodies[2 * i]), bodyB: obj(w, bodies[2 * i + 1]), anchor: [0, 2, 0] }), a: 2 * i, b: 2 * i + 1 });
  const extra: { id: number; body: number }[] = [];
  const logical = new Map<number, number>();
  const f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);
  const mix = (h: number, x: number): number => { f64[0] = x; h = Math.imul(h ^ u32[0], 16777619) >>> 0; return Math.imul(h ^ u32[1], 16777619) >>> 0; };
  const hashes: number[] = [];
  let ev = 2166136261, count = 0;
  for (let s = 0; s < steps; s++) {
    if (s % 7 === 3) {
      const i = Math.floor(rnd() * bodies.length);
      if (bodies[i] !== 0) {
        H(w).destroyBody(bodies[i]); bodies[i] = 0;
        for (let k = joints.length - 1; k >= 0; k--) if (joints[k].a === i || joints[k].b === i) joints.splice(k, 1);
        for (let k = extra.length - 1; k >= 0; k--) if (extra[k].body === i) extra.splice(k, 1);
      }
    }
    if (s % 5 === 1) { const i = bodies.indexOf(0); if (i >= 0) bodies[i] = spawn(i); }
    if (s % 11 === 4) { const i = Math.floor(rnd() * bodies.length); if (bodies[i] !== 0) extra.push({ id: H(w).addCollider(bodies[i], { shape: sphereShape(0.05), position: [0.2, 0, 0] }), body: i }); }
    if (s % 13 === 6 && extra.length) w._removeCollider(extra.shift()!.id);
    if (s % 17 === 8) {
      const a = Math.floor(rnd() * bodies.length), b = Math.floor(rnd() * bodies.length);
      if (a !== b && bodies[a] !== 0 && bodies[b] !== 0) joints.push({ id: createJoint(w, { type: 'distance', bodyA: obj(w, bodies[a]), bodyB: obj(w, bodies[b]) }), a, b });
    }
    if (s % 19 === 9 && joints.length) joints.shift()!.id.remove();
    logical.clear();
    for (let i = 0; i < bodies.length; i++) if (bodies[i] !== 0) logical.set(bodies[i], i);
    w.step(1 / 60);
    const E = w.events;
    for (let e = 0; e < E.count; e++) {
      count++;
      ev = Math.imul(ev ^ E.type[e], 16777619) >>> 0;
      ev = Math.imul(ev ^ (logical.get(E.bodyA[e]) ?? 999), 16777619) >>> 0;
      ev = Math.imul(ev ^ (logical.get(E.bodyB[e]) ?? 999), 16777619) >>> 0;
      ev = mix(mix(ev, E.impulse[e]), E.point[3 * e + 1]);
    }
    if ((s + 1) % 30 === 0) hashes.push(w.hash());
  }
  return { hashes, events: ev, count };
}

test('creating and destroying bodies, colliders and joints reproduces the recorded poses and contact events', () => {
  // 0.5.1 creates contacts in collider-slot order and computes spring coefficients from unit-mass stiffness.
  // 0.7.2: a sphere given an off-centre collider by addCollider gets the gyroscopic term back.
  // 0.9.0: a collider added or removed gives the new centre of mass the velocity the body has there, and the broad-phase
  // box of a moving collider reaches ahead of it, so contacts are found in another order. A pair whose joint came or went
  // is asked for in the next step.
  assert.deepEqual(churn(300), {
    hashes: [3775294370, 3650946017, 2232283298, 2250552974, 1902248619, 1597895664, 2381436031, 4098446230, 1680681810, 2315359328],
    events: 4256268023, count: 628,
  });
});
