// The Joint that createJoint() returns, under the body's rules, and the joint block of a snapshot: made on first use,
// restored into a world that has it, refused by a world that has none. Each check has a mutation in
// tools/physics-mutate.sh that takes it out and must make a case here fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstDiff } from './helpers.ts';
import { boxShape, createJoint, prepareJoints, sphereShape, World, type Body, type Joint } from '../../src/physics/index.ts';

function rig(w: World): { door: Body; post: Body } {
  w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  const post = w.createBody({ type: 'static', shape: boxShape(0.1, 2, 0.1), position: [0, 1, 0] });
  const door = w.createBody({ shape: boxShape(1, 1.8, 0.1), mass: 4, position: [0.6, 1, 0] });
  for (let i = 0; i < 4; i++) w.createBody({ shape: sphereShape(0.3), mass: 1, position: [-2 + i * 0.7, 1 + i, 1] });
  return { door, post };
}
const hinge = (w: World, a: Body, b: Body): Joint =>
  createJoint(w, { type: 'hinge', bodyA: a, bodyB: b, anchor: [0, 1, 0], axis: [0, 1, 0], enableMotor: true, motorSpeed: 2, maxMotorForce: 50 });

function hashes(w: World, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) { w.fixedStep(); w.events.clear(); out.push(w.hash()); }
  return out;
}

test('joint removed: the object reads zeros and ignores writes', () => {
  const w = new World(), { door, post } = rig(w);
  const j = hinge(w, post, door);
  for (let i = 0; i < 20; i++) w.fixedStep();
  assert.ok(j.alive && j.value !== 0);
  assert.ok(j.bodyA === post && j.bodyB === door);
  assert.equal(j.remove(), true);
  assert.equal(j.alive, false);
  assert.equal(j.value, 0); assert.equal(j.force, 0); assert.equal(j.torque, 0); assert.equal(j.broken, false);
  assert.ok(j.bodyA === null && j.bodyB === null);
  assert.deepEqual(Array.from(j.anchors(new Float64Array(6).fill(7))), [0, 0, 0, 0, 0, 0]);
  const before = w.snapshot();
  j.setMotor(-9, 500); j.setLimits(-0.1, 0.1); j.setSpring(5, 1);
  assert.equal(firstDiff(w.snapshot(), before), -1, 'writes through a removed joint change nothing');
  assert.equal(j.remove(), false);
});

test('joint reused slot and wrapped generation: the old object does not reach the joint made later', () => {
  const w = new World(), { door, post } = rig(w);
  const a = hinge(w, post, door);
  a.remove();
  const b = hinge(w, post, door);
  assert.equal(b.slot, a.slot);
  assert.equal(a.alive, false);
  const kept = w.snapshot();
  a.setMotor(-9, 500); a.setLimits(-0.1, 0.1); a.setSpring(5, 1);
  assert.equal(firstDiff(w.snapshot(), kept), -1, 'writes through the old object do not reach the joint in its slot');
  b.remove();
  // As after generationLimit reuses of the slot: the next joint gets the very handle `a` had.
  w.joints!.gen[a.slot] = a.id >>> w.joints!.slotBits;
  const c = hinge(w, post, door);
  assert.equal(c.id, a.id, 'the handle came round');
  assert.equal(a.alive, false);
  assert.equal(c.alive, true);
  const before = w.snapshot();
  a.setMotor(-9, 500); a.setLimits(-0.1, 0.1);
  assert.equal(firstDiff(w.snapshot(), before), -1);
});

test('joint restored: a joint removed after the snapshot comes back to the object the game holds', () => {
  const w = new World(), { door, post } = rig(w);
  const j = hinge(w, post, door);
  const snap = w.snapshot();
  j.remove();
  const other = hinge(w, post, door); // takes j's slot
  w.restore(snap);
  assert.equal(j.alive, true);
  assert.equal(other.alive, false);
  assert.ok(j.bodyB === door);
  for (let i = 0; i < 30; i++) w.fixedStep();
  assert.ok(j.value > 0.1, 'the motor of the revived joint turns the door');
});

test('a joint whose body is removed reads as dead', () => {
  const w = new World(), { door, post } = rig(w);
  const j = hinge(w, post, door);
  door.remove();
  assert.equal(j.alive, false);
  assert.equal(j.value, 0);
  assert.ok(j.bodyA === null);
});

test('createJoint takes Body objects of its world', () => {
  const w = new World(), { door, post } = rig(w);
  const v = new World(), other = rig(v);
  assert.throws(() => createJoint(w, { type: 'ball', bodyA: post, bodyB: door.id as never }), /bodyA and bodyB take the Body/);
  assert.throws(() => createJoint(w, { type: 'ball', bodyA: post, bodyB: other.door }), /two different live bodies/);
  assert.ok(w.joints === null, 'a refused joint makes no store');
});

test('the joint store is made by the first joint, and snapshotSize grows by its bytes', () => {
  const w = new World(), { door, post } = rig(w);
  const size = w.snapshotSize;
  assert.ok(w.joints === null);
  hinge(w, post, door);
  const J = (w as World).joints;
  assert.ok(J !== null);
  assert.equal(w.snapshotSize, size + J.registry.byteLength);
  const v = new World();
  rig(v);
  prepareJoints(v);
  assert.equal(v.snapshotSize, size + v.joints!.registry.byteLength);
});

test('a snapshot from before the first joint restores into a world that has joints, as a world that never had them', () => {
  const w = new World(), { door, post } = rig(w);
  const twin = new World();
  rig(twin);
  for (let i = 0; i < 10; i++) { w.fixedStep(); twin.fixedStep(); }
  const snap = w.snapshot();
  const j = hinge(w, post, door);
  for (let i = 0; i < 40; i++) w.fixedStep();
  w.restore(snap);
  assert.equal(j.alive, false, 'the joint made after the snapshot is gone');
  assert.equal(w.joints!.count, 0);
  assert.deepEqual(hashes(w, 60), hashes(twin, 60));
  // The store went back to the state it was made in: the next joint gets the first handle again.
  const k = hinge(w, post, door);
  assert.equal(k.id, j.id);
  assert.equal(j.alive, false);
});

test('a snapshot with joints is refused by a world without them, and that world steps on unchanged', () => {
  const src = new World(), s = rig(src);
  hinge(src, s.post, s.door);
  const snap = src.snapshot();
  const w = new World(), twin = new World();
  rig(w); rig(twin);
  for (let i = 0; i < 5; i++) { w.fixedStep(); twin.fixedStep(); }
  const before = w.snapshot();
  assert.throws(() => w.restore(snap), /prepareJoints\(world\)/);
  assert.ok(w.joints === null);
  assert.equal(firstDiff(w.snapshot(), before), -1);
  assert.deepEqual(hashes(w, 60), hashes(twin, 60));
});

test('prepareJoints lets a world restore a snapshot with joints taken elsewhere, hash for hash', () => {
  const src = new World(), s = rig(src);
  hinge(src, s.post, s.door);
  for (let i = 0; i < 15; i++) src.fixedStep();
  const snap = src.snapshot();
  const w = new World();
  rig(w);
  prepareJoints(w);
  w.restore(snap);
  assert.deepEqual(hashes(w, 60), hashes(src, 60));
});

test('joint restored: the snapshot\'s own object comes back, not the object of now that took its handle number', () => {
  const w = new World();
  const { door, post } = rig(w);
  prepareJoints(w);
  const old = w.snapshot();
  const x = hinge(w, post, door);
  const a = w.snapshot();
  w.restore(old);
  const z = hinge(w, post, door);
  assert.ok(z.id === x.id, 'the joint made after the older restore takes the same handle number');
  w.restore(a);
  assert.ok(x.alive && !z.alive, 'the snapshot held x, so x answers');
});
