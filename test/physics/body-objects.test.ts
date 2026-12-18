// The Body that createBody() returns: what a game can do with it after its body is gone, after its slot is reused,
// after restore(), and with listeners; and the wrong arguments that must fail loudly. Each check behind these cases has
// a mutation in tools/physics-mutate.sh that takes it out and must make a case here fail.
//
// Identity is compared with assert.ok(a === b): a failing assert.equal on a Body would print the whole world.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { boxShape, sphereShape, World, type Body, type BodyDef, type ContactHit, createJoint } from '../../src/physics/index.ts';

function world3(): { w: World; ground: Body } {
  const w = new World();
  const ground = w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  return { w, ground };
}
const ball = (w: World, x = 0, y = 2): Body => w.createBody({ shape: sphereShape(0.5), mass: 1, position: [x, y, 0] });

test('removed: the object reads zeros and ignores writes', () => {
  const { w } = world3();
  const a = ball(w);
  assert.equal(a.alive, true);
  assert.equal(a.position.y, 2);
  assert.equal(a.remove(), true);
  assert.equal(a.alive, false);
  assert.equal(a.position.y, 0);
  assert.equal(a.mass, 0);
  a.position.set(5, 5, 5);
  a.applyImpulse(0, 10, 0);
  assert.equal(a.remove(), false);
});

test('reused slot: the old object does not reach the body that took its slot', () => {
  const { w } = world3();
  const a = ball(w);
  a.remove();
  const b = ball(w, 3, 4);
  assert.equal(b.slot, a.slot, 'the same slot');
  assert.equal(a.alive, false);
  a.position.set(9, 9, 9);
  a.velocity.set(1, 1, 1);
  a.gravityScale = 0;
  a.ccd = true;
  a.applyImpulse(0, 50, 0);
  assert.equal(b.position.x, 3);
  assert.equal(b.velocity.x, 0);
  assert.equal(b.velocity.y, 0);
  assert.equal(b.gravityScale, 1);
  assert.equal(b.ccd, false);
  assert.ok(w.body(b.id) === b);
});

test('wrapped generation: a new body with the very same handle is not the old object', () => {
  const { w } = world3();
  const a = ball(w);
  a.remove();
  const bits = 32 - Math.clz32(Math.max(w.config.maxBodies, w.config.maxColliders, w.config.maxJoints) - 1);
  w.bodies.gen[a.slot] = a.id >>> bits; // as after generationLimit reuses of this slot
  const b = ball(w, 3, 4);
  assert.equal(b.id, a.id, 'the handle came round');
  assert.equal(a.alive, false);
  a.position.set(9, 9, 9);
  a.gravityScale = 0;
  a.velocity.set(0, 9, 0);
  assert.equal(b.position.x, 3);
  assert.equal(b.gravityScale, 1, 'a write through the old object did not reach the body with its handle');
  assert.equal(b.velocity.y, 0);
});

test('restore: a body made after the snapshot is gone, and a body made after the restore is not its object', () => {
  const { w } = world3();
  const snap = w.snapshot();
  const late = ball(w);
  w.restore(snap);
  assert.equal(late.alive, false);
  const next = ball(w, 3, 4);
  assert.equal(next.id, late.id, 'restore rewound the generation: the handle is issued again');
  assert.equal(late.alive, false);
  late.position.set(9, 9, 9);
  assert.equal(next.position.x, 3);
});

test('restore: a body removed after the snapshot comes back to the object the game holds', () => {
  const { w, ground } = world3();
  const a = ball(w);
  const snap = w.snapshot();
  a.remove();
  const b = ball(w, 3, 4); // takes a's slot
  assert.equal(b.slot, a.slot);
  w.restore(snap);
  assert.equal(a.alive, true);
  assert.equal(b.alive, false);
  assert.ok(w.body(a.id) === a);
  assert.equal(a.position.y, 2);
  const hits: (Body | null)[] = [];
  a.on('contact', h => hits.push(h.other));
  for (let i = 0; i < 90 && hits.length === 0; i++) w.step(1 / 60);
  assert.ok(hits.length === 1 && hits[0] === ground, 'the revived object hears its contacts, and the other side is the ground object');
});

test('another writer: the step, the solver and restore() are seen by every read', () => {
  const { w } = world3();
  const a = ball(w);
  const snap = w.snapshot();
  w.step(1 / 60);
  assert.ok(a.position.y < 2 && a.velocity.y < 0);
  w.restore(snap);
  assert.equal(a.position.y, 2);
  assert.equal(a.velocity.y, 0);
});

test('listener after reuse: a removed body\'s listener never hears the next owner of its slot', () => {
  const { w, ground } = world3();
  const a = ball(w, 0, 0.6);
  let old = 0;
  a.on('contact', () => old++);
  a.remove();
  const b = ball(w, 0, 0.6);
  assert.equal(b.slot, a.slot);
  const got: (Body | null)[] = [];
  b.on('contact', h => got.push(h.other));
  for (let i = 0; i < 30; i++) w.step(1 / 60);
  assert.equal(old, 0);
  assert.ok(got.length === 1 && got[0] === ground);
});

test('a contact listener cannot clear the queue underneath the other listener', () => {
  const { w, ground } = world3();
  const a = ball(w, 0, 0.45);
  let calls = 0;
  const listen = (): void => {
    assert.throws(() => w.events.clear(), /events.clear.*inside a contact listener/);
    calls++;
  };
  ground.on('contact', listen);
  a.on('contact', listen);
  w.fixedStep();
  assert.equal(calls, 2);
  assert.equal(w.events.count, 1);
  w.events.clear();
  assert.equal(w.events.count, 0);
});

test('a thrown listener stops this batch without replaying it on the next fixed step', () => {
  const { w, ground } = world3();
  let calls = 0;
  ground.on('contact', () => { if (++calls === 1) throw new Error('game error'); });
  ball(w, 0, 0.45);
  ball(w, 3, 0.45);
  assert.throws(() => w.fixedStep(), /game error/);
  assert.equal(w.events.count, 2);
  assert.equal(calls, 1);
  ball(w, 6, 0.45);
  w.fixedStep();
  assert.equal(calls, 2, 'only the newly created contact is delivered');
});

test('listeners: both sides hear a contact, each with the normal towards the other', () => {
  const { w, ground } = world3();
  const a = ball(w, 0, 0.6);
  const seen: [string, number, Body | null][] = [];
  a.on('contact', h => seen.push(['ball', h.normal.y, h.other]));
  ground.on('contact', h => seen.push(['ground', h.normal.y, h.other]));
  for (let i = 0; i < 30 && seen.length < 2; i++) w.step(1 / 60);
  assert.equal(seen.length, 2);
  const byName = new Map(seen.map(s => [s[0], s]));
  assert.ok(byName.get('ball')![1] < 0, 'from the ball, the ground is below');
  assert.ok(byName.get('ground')![1] > 0, 'from the ground, the ball is above');
  assert.ok(byName.get('ball')![2] === ground);
  assert.ok(byName.get('ground')![2] === a);
});

test('removing either body during contact takes effect before the next listener on the same side', () => {
  for (const removeSelf of [true, false]) {
    const { w, ground } = world3();
    const a = ball(w, 0, 0.6);
    const calls: string[] = [];
    a.on('contact', hit => {
      assert.ok(hit.other === ground);
      calls.push('first');
      const removed = removeSelf ? a : ground;
      assert.ok(removed.remove());
      const replacement = ball(w, 10, 4);
      assert.equal(replacement.slot, removed.slot);
      replacement.on('contact', () => calls.push('replacement'));
    });
    a.on('contact', hit => calls.push(hit.other === null ? 'gone' : 'stale'));
    for (let i = 0; i < 30 && !calls.length; i++) w.step(1 / 60);
    assert.deepEqual(calls, removeSelf ? ['first'] : ['first', 'gone']);
  }
});

test('listeners: a body removed by its own listener hears nothing more in that step', () => {
  const { w } = world3();
  const a = w.createBody({ shape: boxShape(4, 0.5, 0.5), mass: 1, position: [0, 0.3, 0] });
  ball(w, -1.5, 1.0); ball(w, 1.5, 1.0); // two balls resting on the bar
  w.createBody({ type: 'static', shape: boxShape(0.5, 0.5, 0.5), position: [1.9, 0.3, 0] });
  let calls = 0;
  a.on('contact', () => { calls++; a.remove(); });
  for (let i = 0; i < 30 && calls === 0; i++) w.step(1 / 60);
  assert.equal(calls, 1);
  assert.ok(w.events.count > 1, 'the step that removed it raised more than one contact');
});

test('clearing the event queue between fixed steps keeps the next contact audible', () => {
  const { w, ground } = world3();
  let calls = 0;
  ground.on('contact', () => calls++);
  ball(w, 0, 0.45);
  w.fixedStep();
  assert.equal(calls, 1);
  w.events.clear();
  ball(w, 3, 0.45);
  w.fixedStep();
  assert.equal(calls, 2);
});

test('listeners: contactEnd, enter and exit reach both sides; an unknown name lists the four', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const zone = w.createBody({ type: 'static', shape: boxShape(2, 2, 2), position: [0, 0, 0], sensor: true });
  const wall = w.createBody({ type: 'static', shape: boxShape(1, 4, 4), position: [6, 0, 0] });
  const mover = w.createBody({ shape: sphereShape(0.25), position: [-3, 0, 0], velocity: [6, 0, 0], allowSleep: false });
  const log: string[] = [];
  const note = (who: string, what: string) => (h: ContactHit): void => { log.push(`${who} ${what} ${h.other === mover ? 'mover' : h.other === zone ? 'zone' : h.other === wall ? 'wall' : 'null'}`); };
  zone.on('enter', note('zone', 'enter')); zone.on('exit', note('zone', 'exit'));
  mover.on('enter', note('mover', 'enter')); mover.on('exit', note('mover', 'exit'));
  wall.on('contact', note('wall', 'contact')); mover.on('contact', note('mover', 'contact'));
  wall.on('contactEnd', note('wall', 'contactEnd'));
  let turned = false;
  for (let i = 0; i < 180; i++) {
    w.step(1 / 60);
    // Once it touches the wall, send it back the way it came, so the contact ends.
    if (!turned && log.includes('wall contact mover')) { turned = true; mover.velocity.set(-6, 0, 0); }
  }
  for (const line of ['zone enter mover', 'mover enter zone', 'zone exit mover', 'mover exit zone', 'wall contact mover', 'mover contact wall', 'wall contactEnd mover']) {
    assert.ok(log.includes(line), `heard: ${line} (log: ${log.join(', ')})`);
  }
  assert.throws(() => mover.on('touch' as never, () => {}), /'contact', 'contactEnd', 'enter' and 'exit'/);
});

test('an exception in the timing callback before a tick leaves it unspent', () => {
  const { w } = world3();
  w.setClock(() => { throw new Error('clock error'); });
  assert.throws(() => w.step(w.config.timestep), /clock error/);
  assert.equal(w.stepCount, 0);
  assert.equal(w.stats.steps, 0);
  w.setClock(null);
  w.step(0);
  assert.equal(w.stepCount, 1);
});

test('rotation: one angle throws; rotation.set, rotation in createBody and quaternion work', () => {
  const { w } = world3();
  const a = ball(w);
  assert.throws(() => a.rotation.y, /rotation\.set/);
  a.rotation.set(0, Math.PI / 2, 0);
  assert.ok(Math.abs(a.quaternion.y - Math.SQRT1_2) < 1e-12);
  assert.equal(a.position.y, 2, 'turned about its origin');
  const b = w.createBody({ shape: boxShape(1, 1, 1), position: [4, 2, 0], rotation: [0, Math.PI / 2, 0] });
  assert.ok(Math.abs(b.quaternion.y - Math.SQRT1_2) < 1e-12 && Math.abs(b.quaternion.w - Math.SQRT1_2) < 1e-12);
  const c = w.createBody({ shape: boxShape(1, 1, 1), position: [6, 2, 0], quaternion: [0, Math.SQRT1_2, 0, Math.SQRT1_2] });
  assert.ok(Math.abs(c.quaternion.y - Math.SQRT1_2) < 1e-12);
});

test('wrong arguments fail loudly: the old quaternion in rotation, and a number in place of a body', () => {
  const { w } = world3();
  const old = { shape: sphereShape(0.5), rotation: [0, 0, 0, 1] } as unknown as BodyDef;
  assert.throws(() => w.createBody(old), /rotation is angles in radians.*quaternion: \[x, y, z, w\]/);
  const a = ball(w);
  assert.throws(() => w.rayCast({ from: [0, 5, 0], to: [0, -5, 0], filter: { excludeBody: a.id as never } }), /excludeBody takes the Body/);
  assert.throws(() => createJoint(w, { type: 'ball', bodyA: w.staticBody(), bodyB: a.id as never }), /bodyA and bodyB take the Body/);
});

test('old option names throw and name the new form (development copy)', () => {
  const { w } = world3();
  const make = (extra: object) => () => w.createBody({ shape: sphereShape(0.5), ...extra } as BodyDef);
  assert.throws(make({ bodyUserData: 7 }), /body\.userData/);
  assert.throws(make({ linearVelocity: [1, 0, 0] }), /velocity: \[x, y, z\], not linearVelocity/);
  assert.throws(make({ shapeRotation: [0, 0, 0, 1] }), /shapeQuaternion: \[x, y, z, w\], not shapeRotation/);
  const a = ball(w);
  assert.throws(() => a.addCollider({ shape: sphereShape(0.1), rotation: [0, 0, 0, 1] } as never), /a collider takes quaternion/);
  assert.throws(() => w.shapeCast({ shape: sphereShape(0.1), from: [0, 5, 0], to: [0, -5, 0], rotation: [0, 0, 0, 1] } as never), /shapeCast takes quaternion/);
  assert.throws(() => w.overlapShape({ shape: sphereShape(0.1), position: [0, 0, 0], rotation: [0, 0, 0, 1] } as never), /overlapShape takes quaternion/);
});

test('overlaps: a body met through two of its colliders is listed once', () => {
  const { w, ground } = world3();
  const two = w.createBody({ shape: sphereShape(0.5), position: [0, 2, 0] });
  two.addCollider({ shape: sphereShape(0.5), position: [0.6, 0, 0] });
  const hits = w.overlapAabb({ min: [-2, 1, -2], max: [2, 3, 2] });
  assert.ok(hits.length === 1 && hits[0] === two);
  const all = w.overlapShape({ shape: boxShape(6, 6, 6), position: [0, 1, 0] });
  assert.equal(all.length, 2);
  assert.ok(all.includes(two) && all.includes(ground));
  const ids = new Int32Array(8);
  assert.equal(w.overlapAabb(-2, 1, -2, 2, 3, 2, ids), 2, 'the numeric form gives each collider');
});

test('colliders: addCollider gives an id, hasCollider and removeCollider answer for this body only', () => {
  const { w, ground } = world3();
  const a = ball(w);
  const c = a.addCollider({ shape: boxShape(0.2, 0.2, 0.2), position: [0, 0.7, 0] });
  assert.equal(a.hasCollider(c), true);
  assert.equal(ground.hasCollider(c), false);
  assert.equal(ground.removeCollider(c), false, 'another body cannot remove it');
  assert.ok(w.colliderBody(c) === a);
  assert.equal(a.removeCollider(c), true);
  assert.equal(a.hasCollider(c), false);
  assert.ok(w.colliderBody(c) === null);
});

test('writes, and with default inlining reads, through bodies of every shape, joints and water allocate nothing a frame', async () => {
  await checkAllocationProbe(new URL('./objects-alloc-probe.ts', import.meta.url));
});

test('step(0) spends all retained 100 Hz ticks, also after restoring an interrupted step', () => {
  const w = new World({ timestep: 0.01, maxStepsPerCall: 4 });
  w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  const a = ball(w, 0, 0.45);
  a.on('contact', () => { throw new Error('game error'); });
  assert.throws(() => w.step(1), /game error/);
  assert.equal(w.stepCount, 1);
  const saved = w.snapshot();
  for (const restore of [false, true]) {
    if (restore) w.restore(saved);
    w.step(0);
    assert.equal(w.stepCount, 4);
    assert.equal(w.stats.steps, 3);
    assert.ok(Math.abs(w.alpha) < 1e-12);
  }
});

test('a throwing contact listener keeps only unspent ticks within the original step limit', () => {
  const h = 1 / 64;
  const w = new World({ timestep: h, maxStepsPerCall: 3 });
  w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  const a = ball(w, 0, 0.45);
  a.on('contact', () => { throw new Error('game error'); });
  assert.throws(() => w.step(10.25 * h), /game error/);
  assert.equal(w.stepCount, 1);
  assert.equal(w.stats.steps, 1);
  assert.equal(w.alpha, 0.25);
  w.step(0);
  assert.equal(w.stepCount, 3);
  assert.equal(w.stats.steps, 2);
  assert.equal(w.alpha, 0.25);
  w.step(0.75 * h);
  assert.equal(w.stepCount, 4);
});

test('restore: the snapshot\'s own object comes back, not the object of now that took its handle number', () => {
  const { w } = world3();
  const old = w.snapshot();
  const x = ball(w, 0, 2);
  const a = w.snapshot();
  w.restore(old);
  const z = ball(w, 3, 2);
  assert.ok(z.id === x.id, 'the body made after the older restore takes the same handle number');
  w.restore(a);
  assert.ok(x.alive && !z.alive, 'the snapshot held x, so x answers');
  assert.ok(w.body(x.id) === x);
});

test('an exception after a fixed tick does not make step replay the tick', () => {
  const { w } = world3();
  const a = ball(w, 0, 0.6);
  a.on('contact', () => { throw new Error('game error'); });
  assert.throws(() => { for (let i = 0; i < 30; i++) w.step(w.config.timestep); }, /game error/);
  const completed = w.stepCount;
  w.step(0);
  assert.equal(w.stepCount, completed);
  w.step(w.config.timestep);
  assert.equal(w.stepCount, completed + 1);
});

test('listeners: step, fixedStep, snapshot and restore inside one throw, and the world steps again afterwards', () => {
  for (const name of ['step', 'fixedStep', 'snapshot', 'restore'] as const) {
    const { w } = world3();
    const b = ball(w, 0, 0.6);
    const snap = w.snapshot();
    let armed = true;
    b.on('contact', () => {
      if (!armed) return;
      armed = false;
      if (name === 'step') w.step(1 / 60);
      else if (name === 'fixedStep') w.fixedStep();
      else if (name === 'snapshot') w.snapshot(snap);
      else w.restore(snap);
    });
    assert.throws(() => { for (let i = 0; i < 120 && armed; i++) w.step(2 / 60); }, /inside a contact listener/, name);
    for (let i = 0; i < 10; i++) w.step(1 / 60);
    w.restore(snap);
    assert.ok(b.alive, name);
  }
});

test('a write that is not finite throws and names the member (development copy)', () => {
  const { w } = world3();
  const b = ball(w, 0, 2);
  const cases: [string, () => void][] = [
    ['body.position', () => { b.position.y = NaN; }],
    ['body.position', () => b.position.set(0, Infinity, 0)],
    ['body.quaternion', () => b.quaternion.set(0, 0, 0, NaN)],
    ['body.velocity', () => { b.velocity.x = NaN; }],
    ['body.velocity', () => b.velocity.set(0, -Infinity, 0)],
    ['body.angularVelocity', () => { b.angularVelocity.z = NaN; }],
    ['body.applyImpulse', () => b.applyImpulse(NaN, 0, 0)],
    ['body.applyImpulse', () => b.applyImpulse(0, 1, 0, [0, NaN, 0])],
    ['body.applyForce', () => b.applyForce(0, Infinity, 0)],
    ['body.applyTorque', () => b.applyTorque(0, 0, NaN)],
  ];
  for (const [member, write] of cases) assert.throws(write, (e: Error) => e.message.includes(member), member);
  w.step(1 / 60);
  assert.ok(Number.isFinite(b.position.y), 'nothing went in');
});

test('restore matches copied bytes by id and the original view by object identity', () => {
  const { w } = world3();
  const empty = w.snapshot();
  const original = ball(w, 3);
  original.userData = 'original';
  const save = w.snapshot();
  w.restore(empty);
  const replacement = ball(w, 7);
  replacement.userData = 'replacement';
  assert.equal(replacement.id, original.id);
  for (const bytes of [save.slice(), save.subarray()]) {
    w.restore(bytes);
    assert.ok(w.body(original.id) === replacement);
    assert.equal(replacement.position.x, 3);
    assert.equal(replacement.userData, 'replacement');
  }
  w.restore(save);
  assert.ok(w.body(original.id) === original);
  assert.equal(original.userData, 'original');
  assert.ok(!replacement.alive);
});
