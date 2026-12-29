// A moving body that loses or gets colliders goes on as it moved: it is drawn where it was, and what stays keeps its
// velocity, also on a hinge. An iterable of ids is read whole before any of them is looked up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxShape, createJoint, World, type Body, type BodyDef } from '../../src/physics/index.ts';
import { boxShape2D, World2D } from '../../src/physics2d/index.ts';

const near = (a: number, b: number, tolerance: number, what: string): void => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a}, not ${b}`);

/** A beam of `n` boxes of half a metre along x, its middle at the body's origin, and the colliders' ids. */
function beam(w: World, n: number, def: BodyDef = {}): { body: Body; ids: number[] } {
  const body = w.createBody(def), ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push(body.addCollider({ shape: boxShape(0.5, 0.5, 0.5), position: [0.5 * i - 0.25 * (n - 1), 0, 0], density: 500 }));
  return { body, ids };
}

test('a body that loses or gets colliders is drawn where it was, between two steps too', () => {
  const changes: [string, (body: Body, ids: number[]) => void][] = [
    ['removeColliders', (body, ids) => { body.removeColliders(ids.slice(4)); }],
    ['removeCollider', (body, ids) => { for (const id of ids.slice(4)) body.removeCollider(id); }],
    ['addCollider', (body) => { body.addCollider({ shape: boxShape(2, 0.5, 0.5), position: [3, 0, 0] }); }],
  ];
  for (const [what, change] of changes) {
    const w = new World({ gravity: [0, 0, 0] }), out = new Float64Array(7);
    const { body, ids } = beam(w, 8, { velocity: [3, 0, 0] });
    w.step(1.4 / 60);
    w.writePose(body.id, out, true);
    const before = out[0];
    change(body, ids);
    w.writePose(body.id, out, true);
    near(out[0], before, 1e-9, what);
  }
});

test('what stays of a turning beam moves on as before, in 3D as in 2D', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const { body, ids } = beam(w, 8, { angularVelocity: [0, 0, 3] });
  body.velocity.set(0, 0, 0);
  body.removeColliders(ids.slice(4));
  const flat = new World2D({ gravity: [0, 0] }), other = flat.createBody({ angularVelocity: 3 }), parts: number[] = [];
  for (let i = 0; i < 8; i++) parts.push(other.addCollider({ shape: boxShape2D(0.5, 0.5), x: 0.5 * i - 1.75 }));
  other.velocity.set(0, 0);
  other.removeColliders(parts.slice(4));
  // The centre moved from x = 0 to x = −1, where the beam moved at −3 m/s.
  for (const [what, y, spin] of [['3D', body.velocity.y, body.angularVelocity.z], ['2D', other.velocity.y, other.angularVelocity]] as const) {
    near(y, -3, 1e-9, `${what} velocity`);
    near(spin, 3, 1e-9, `${what} turning`);
  }
});

test('locked axes, a last collider, a first one, and bodies that are not dynamic', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const locked = beam(w, 4, { angularVelocity: [0, 0, 3], locks: 2 });
  locked.body.velocity.set(0, 0, 0);
  locked.body.removeColliders(locked.ids.slice(2));
  assert.equal(locked.body.velocity.y, 0);
  // The last collider goes: the velocity is that of the origin again.
  const bare = w.createBody({ angularVelocity: [0, 0, 2] });
  const id = bare.addCollider({ shape: boxShape(0.5, 0.5, 0.5), position: [1, 0, 0] });
  near(bare.velocity.y, 2, 1e-9, 'first collider');
  bare.removeCollider(id);
  near(bare.velocity.y, 0, 1e-9, 'last collider');
  for (const type of ['static', 'kinematic'] as const) {
    const body = w.createBody({ type, velocity: [1, 0, 0], angularVelocity: [0, 0, 3] });
    body.removeCollider(body.addCollider({ shape: boxShape(0.5, 0.5, 0.5), position: [1, 0, 0] }));
    assert.deepEqual([body.velocity.x, body.velocity.y], type === 'static' ? [0, 0] : [1, 0], type);
  }
  // A sleeping body wakes and stays at rest.
  const calm = new World({ gravity: [0, 0, 0] }), asleep = beam(calm, 4);
  for (let i = 0; i < 120; i++) calm.step(1 / 60);
  assert.equal(asleep.body.awake, false);
  asleep.body.removeColliders(asleep.ids.slice(2));
  assert.deepEqual([asleep.body.awake, asleep.body.velocity.x, asleep.body.velocity.y, asleep.body.velocity.z], [true, 0, 0, 0]);
});

test('a boom on a hinge that loses its outer half turns on at its speed, and the hinge takes the force of what stays', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const post = w.createBody({ type: 'static', position: [-2, 0, 0] });
  const { body, ids } = beam(w, 8, { allowSleep: false });
  body.angularVelocity.set(0, 0, 3);
  body.velocity.set(0, 6, 0);
  const hinge = createJoint(w, { type: 'hinge', bodyA: post, bodyB: body, anchor: [-2, 0, 0], axis: [0, 0, 1], breakForce: 20000 });
  for (let i = 0; i < 20; i++) w.step(1 / 60);
  const speed = body.angularVelocity.z;
  body.removeColliders(ids.slice(4));
  w.step(1 / 60);
  assert.equal(hinge.broken, false);
  near(body.angularVelocity.z, speed, 0.02, 'turning');
  // ω²·r·m of the half that stays: 9 · 1 m · 250 kg.
  near(w.joints!.force[2 * hinge.slot], 2250, 100, 'force');
});

test('an iterable that changes the body as it is read is read whole first', () => {
  const run = (body: { removeColliders(ids: Iterable<number>): number; removeCollider(id: number): unknown; hasCollider(id: number): boolean }, ids: number[], other: () => number): void => {
    let debris = 0;
    const removed = body.removeColliders((function* () { yield ids[0]; body.removeCollider(ids[0]); debris = other(); yield ids[1]; })());
    assert.equal(removed, 1);
    assert.deepEqual(ids.map((id) => body.hasCollider(id)), [false, false, true, true]);
    assert.ok(debris > 0);
  };
  const w = new World(), { body, ids } = beam(w, 4);
  const spare = w.createBody();
  let made = 0;
  run(body, ids, () => (made = spare.addCollider({ shape: boxShape(0.1, 0.1, 0.1) })));
  assert.ok(spare.hasCollider(made), 'the other body keeps its collider');
  const flat = new World2D({}), first = flat.createBody({}), second = flat.createBody({});
  const parts = [0, 1, 2, 3].map((i) => first.addCollider({ shape: boxShape2D(0.5, 0.5), x: 0.5 * i }));
  run(first, parts, () => (made = second.addCollider({ shape: boxShape2D(0.1, 0.1) })));
  assert.ok(second.hasCollider(made), 'the other 2D body keeps its collider');
});
