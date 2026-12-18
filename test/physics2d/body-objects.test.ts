// What a 2D game can do with the object createBody() returns: after its body is gone, after its slot is reused, after
// restore(), with contact listeners, colliders and queries. The cases named in tools/physics-mutate.sh fail when the
// check they name is taken out. Objects are compared with assert.ok(a === b): a failing deep comparison prints the world.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxShape2D, circleShape2D, RayHit2D, World2D, type Body2D, type ContactHit2D } from '../../src/physics2d/index.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

function world(): { w: World2D; ground: Body2D } {
  const w = new World2D({ gravity: [0, -9.81] });
  const ground = w.createBody({ type: 'static', y: -0.5, shape: boxShape2D(20, 1) });
  return { w, ground };
}
const disc = (w: World2D, x = 0, y = 2): Body2D => w.createBody({ x, y, shape: circleShape2D(0.5) });

test('2D removed: the object reads zeros and ignores writes', () => {
  const { w } = world();
  const a = disc(w);
  assert.equal(a.y, 2);
  assert.equal(a.remove(), true);
  assert.equal(a.alive, false);
  assert.equal(a.y, 0);
  assert.equal(a.mass, 0);
  assert.equal(a.awake, false);
  a.x = 5; a.velocity.set(1, 1); a.applyImpulse(0, 1);
  assert.equal(a.remove(), false);
});

test('2D reused slot: the old object does not reach the body that took its slot', () => {
  const { w } = world();
  const a = disc(w);
  a.remove();
  const b = disc(w, 3, 4);
  assert.equal(b.slot, a.slot);
  a.x = 9; a.velocity.x = 5;
  assert.equal(b.x, 3);
  assert.equal(b.velocity.x, 0);
});

test('2D restore: a body made after the snapshot is gone, and the body that gets its handle again is not its object', () => {
  const { w } = world();
  const snap = w.snapshot();
  const late = disc(w);
  w.restore(snap);
  assert.equal(late.alive, false);
  const next = disc(w, 3, 4);
  assert.equal(next.id, late.id, 'the handle is issued again');
  assert.equal(late.alive, false);
  late.x = 9;
  assert.equal(next.x, 3);
});

test('2D restore: a body removed after the snapshot comes back to the object the game holds', () => {
  const { w, ground } = world();
  const a = disc(w);
  const snap = w.snapshot();
  a.remove();
  const b = disc(w, 3, 4);
  assert.equal(b.slot, a.slot);
  w.restore(snap);
  assert.equal(a.alive, true);
  assert.equal(b.alive, false);
  assert.ok(w.body(a.id) === a);
  const hits: (Body2D | null)[] = [];
  a.on('contact', h => hits.push(h.other));
  for (let i = 0; i < 90 && hits.length === 0; i++) w.step(1 / 60);
  assert.ok(hits.length === 1 && hits[0] === ground);
});

test('2D listener after reuse: a removed body\'s listener never hears the next owner of its slot', () => {
  const { w, ground } = world();
  const a = disc(w, 0, 0.6);
  let old = 0;
  a.on('contact', () => old++);
  a.remove();
  const b = disc(w, 0, 0.6);
  assert.equal(b.slot, a.slot);
  const got: (Body2D | null)[] = [];
  b.on('contact', h => got.push(h.other));
  for (let i = 0; i < 30; i++) w.step(1 / 60);
  assert.equal(old, 0);
  assert.ok(got.length === 1 && got[0] === ground);
});

test('removing either body during contact takes effect before the next listener on the same side', () => {
  for (const removeSelf of [true, false]) {
    const { w, ground } = world();
    const a = disc(w, 0, 0.6);
    const calls: string[] = [];
    a.on('contact', hit => {
      assert.ok(hit.other === ground);
      calls.push('first');
      const removed = removeSelf ? a : ground;
      assert.ok(removed.remove());
      const replacement = disc(w, 10, 4);
      assert.equal(replacement.slot, removed.slot);
      replacement.on('contact', () => calls.push('replacement'));
    });
    a.on('contact', hit => calls.push(hit.other === null ? 'gone' : 'stale'));
    for (let i = 0; i < 30 && !calls.length; i++) w.step(1 / 60);
    assert.deepEqual(calls, removeSelf ? ['first'] : ['first', 'gone']);
  }
});

test('2D listeners: a body removed by its own listener hears nothing more in that step', () => {
  const { w } = world();
  const a = w.createBody({ y: 0.45, shape: boxShape2D(1, 1) });
  w.createBody({ type: 'static', x: 0.9, y: 0.5, shape: boxShape2D(1, 1) });
  let calls = 0;
  a.on('contact', () => { calls++; a.remove(); });
  for (let i = 0; i < 30 && calls === 0; i++) w.step(1 / 60);
  assert.equal(calls, 1);
  assert.ok(w.events.count > 1, 'the step that removed it raised more than one contact');
});

test('2D listeners: both sides hear a landing with its speed, a point on the floor and the normal towards the other', () => {
  const { w, ground } = world();
  const a = disc(w, 1, 2);
  const mine: { other: Body2D | null; speed: number; px: number; py: number; nx: number; ny: number }[] = [];
  const theirs: typeof mine = [];
  const keep = (into: typeof mine) => (h: ContactHit2D) => into.push({ other: h.other, speed: h.speed, px: h.point.x, py: h.point.y, nx: h.normal.x, ny: h.normal.y });
  a.on('contact', keep(mine));
  ground.on('contact', keep(theirs));
  for (let i = 0; i < 90 && mine.length === 0; i++) w.step(1 / 60);
  assert.equal(mine.length, 1);
  assert.equal(theirs.length, 1);
  const m = mine[0], t = theirs[0];
  assert.ok(m.other === ground && t.other === a);
  // A fall of 1.5 m lands at about 5.4 m/s; both sides get the same speed.
  assert.ok(m.speed > 4.5 && m.speed < 6, `speed ${m.speed}`);
  assert.equal(t.speed, m.speed);
  assert.ok(Math.abs(m.px - 1) < 0.05 && Math.abs(m.py) < 0.1, `point ${m.px}, ${m.py}`);
  assert.ok(m.px === t.px && m.py === t.py);
  assert.ok(Math.abs(m.nx) < 1e-9 && Math.abs(m.ny + 1) < 1e-9, `the disc's normal ${m.nx}, ${m.ny}`);
  assert.ok(t.nx === -m.nx && t.ny === -m.ny, 'the floor hears the normal turned');
});

test('2D listeners: a soft landing is slower than a hard one', () => {
  const speedOf = (y: number): number => {
    const { w } = world();
    const a = disc(w, 0, y);
    let speed = -1;
    a.on('contact', h => { speed = h.speed; });
    for (let i = 0; i < 180 && speed < 0; i++) w.step(1 / 60);
    return speed;
  };
  const soft = speedOf(0.7), hard = speedOf(4);
  assert.ok(soft >= 0 && soft < hard / 2, `soft ${soft}, hard ${hard}`);
});

test('2D listeners: contactEnd, enter and exit carry no speed, point or normal; off() stops a listener', () => {
  const { w, ground } = world();
  const a = disc(w, 0, 0.6);
  const ends: ContactHit2D[] = [];
  let contacts = 0;
  const count = (): void => { contacts++; };
  a.on('contact', count);
  a.on('contactEnd', h => ends.push({ other: h.other, speed: h.speed, point: { ...h.point }, normal: { ...h.normal } }));
  for (let i = 0; i < 30; i++) w.step(1 / 60);
  assert.equal(contacts, 1);
  a.off('contact', count);
  a.velocity.set(0, 6);
  for (let i = 0; i < 20 && ends.length === 0; i++) w.step(1 / 60);
  assert.equal(ends.length, 1);
  assert.ok(ends[0].other === ground);
  assert.ok(ends[0].speed === 0 && ends[0].point.x === 0 && ends[0].normal.y === 0);
  for (let i = 0; i < 120; i++) w.step(1 / 60);
  assert.equal(contacts, 1, 'off() took the listener away');

  const s = world().w, gate = s.createBody({ type: 'static', y: 2, shape: boxShape2D(4, 0.2), sensor: true });
  const ball = disc(s, 0, 4), heard: string[] = [];
  ball.on('enter', h => { assert.ok(h.other === gate && h.speed === 0); heard.push('enter'); });
  ball.on('exit', h => { assert.ok(h.other === gate); heard.push('exit'); });
  for (let i = 0; i < 120; i++) s.step(1 / 60);
  assert.deepEqual(heard, ['enter', 'exit']);
});

test('2D listeners: an unknown name throws and lists the four', () => {
  const { w } = world();
  const a = disc(w);
  assert.throws(() => a.on('hit' as 'contact', () => {}), /'contact', 'contactEnd', 'enter' and 'exit', not 'hit'/);
});

test('2D rejected initial colliders leave body capacity, generation and state intact', () => {
  const shape = circleShape2D(0.5);
  const w = new World2D({ maxBodies: 2, maxColliders: 1 });
  const a = w.createBody({ shape });
  const before = w.hash();
  assert.throws(() => w.createBody({ shape: boxShape2D(1, 1), ccd: true }), /centered solid circle/);
  assert.equal(w.hash(), before);
  assert.throws(() => w.createBody({ shape }), /fixed capacity exceeded/);
  assert.equal(w.hash(), before);
  const b = w.createBody();
  assert.ok(a.alive && b.alive);
  assert.notEqual(a.id, b.id);
});

test('2D createBody: the old names throw and name the new ones', () => {
  const { w } = world();
  for (const old of [{ position: [0, 1] }, { angle: 1 }, { linearVelocity: [1, 0] }]) {
    assert.throws(() => w.createBody(old as object), /x, y, rotation and velocity, not position, angle or linearVelocity/);
  }
  const a = disc(w);
  assert.throws(() => a.addCollider({ shape: circleShape2D(0.1), position: [1, 0] } as never), /x, y and rotation, not position or angle/);
  assert.throws(() => a.addCollider({ shape: circleShape2D(0.1), angle: 1 } as never), /x, y and rotation, not position or angle/);
});

test('2D createBody: the fields land on the body and its first collider', () => {
  const w = new World2D({ gravity: [0, 0] });
  const a = w.createBody({ x: 1, y: 2, rotation: 0.5, velocity: [3, 4], angularVelocity: 0.25, shape: boxShape2D(2, 1), density: 3 });
  assert.equal(a.x, 1); assert.equal(a.y, 2); assert.equal(a.rotation, 0.5);
  assert.equal(a.velocity.x, 3); assert.equal(a.velocity.y, 4); assert.equal(a.angularVelocity, 0.25);
  assert.equal(a.mass, 6);
  assert.equal(a.awake, true);
  const bare = w.createBody({ type: 'static' });
  assert.equal(bare.mass, Infinity);
});

test('2D colliders: a body adds, filters and removes its own colliders and no other body\'s', () => {
  const { w } = world();
  const a = disc(w), b = disc(w, 4);
  const c = a.addCollider({ shape: circleShape2D(0.25), x: 1 });
  assert.ok(a.hasCollider(c));
  assert.ok(!b.hasCollider(c));
  assert.equal(b.removeCollider(c), false);
  b.setColliderFilter(c, 2, 2);
  const found = new Uint32Array(4);
  assert.equal(w.overlapPoint(1, 2, found), 1, 'another body\'s filter call changed nothing');
  a.setColliderFilter(c, 2, 2);
  assert.equal(w.overlapPoint(1, 2, found, { category: 1, mask: 1 }), 0);
  const mass = a.mass;
  assert.equal(a.removeCollider(c), true);
  assert.ok(!a.hasCollider(c));
  assert.ok(a.mass < mass);
  assert.equal(a.removeCollider(c), false);
  a.remove();
  assert.throws(() => a.addCollider({ shape: circleShape2D(0.1) }), /addCollider on a removed body/);
});

test('2D overlaps: a body met by two of its colliders is listed once; the numeric form gives both ids', () => {
  const { w } = world();
  const a = w.createBody({ x: 5, y: 5, shape: boxShape2D(1, 1) });
  const c = a.addCollider({ shape: boxShape2D(1, 1), x: 0.5 });
  const bodies = w.overlapAabb({ min: [4, 4], max: [7, 6] });
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0] === a);
  const ids = new Uint32Array(8);
  const n = w.overlapAabb(4, 4, 7, 6, ids);
  assert.equal(n, 2);
  assert.ok(ids.includes(c));
  const at = w.overlapPoint({ point: [5.25, 5] });
  assert.ok(at.length === 1 && at[0] === a);
  const out: Body2D[] = [a, a, a];
  assert.ok(w.overlapPoint({ point: [5.25, 5], out }) === out);
  assert.equal(out.length, 1);
});

test('2D rays: the hit names the body object, and null when nothing is hit', () => {
  const { w, ground } = world();
  const hit = w.rayCast({ from: [0, 5], to: [0, -5] });
  assert.ok(hit !== null && hit.body === ground);
  assert.ok(Math.abs(hit.y) < 1e-9 && Math.abs(hit.normalY - 1) < 1e-9);
  assert.equal(w.rayCast({ from: [0, 5], to: [0, 4] }), null);
  const out = new RayHit2D();
  assert.equal(w.rayCast(0, 5, 0, -5, out), true);
  assert.ok(out.body === ground);
});

test('2D restore: the snapshot\'s own object comes back, not the object of now that took its handle number', () => {
  const { w } = world();
  const old = w.snapshot();
  const x = disc(w, 0, 2);
  const a = w.snapshot();
  w.restore(old);
  const z = disc(w, 3, 2);
  assert.ok(z.id === x.id, 'the body made after the older restore takes the same handle number');
  w.restore(a);
  assert.ok(x.alive && !z.alive, 'the snapshot held x, so x answers');
  assert.ok(w.body(x.id) === x);
});

test('2D restore resumes the ticks left after a contact listener throws', () => {
  const h = 1 / 64;
  const w = new World2D({ timestep: h, maxStepsPerCall: 4, gravity: [0, 0] });
  const observer = w.createBody({ x: 10, velocity: [1, 0] });
  const pose = new Float64Array(3);
  w._drawPose(observer.id, pose);
  w.step(h);
  w.createBody({ type: 'static', y: -0.5, shape: boxShape2D(20, 1) });
  const a = disc(w, 0, 0.45);
  a.on('contact', () => { throw new Error('interrupted'); });
  assert.throws(() => w.step(3.25 * h), /interrupted/);
  const saved = w.snapshot();
  w._drawPose(observer.id, pose);
  const x = observer.x;
  assert.equal(w.step(0), 2);
  const hash = w.hash();
  w.restore(saved);
  assert.equal(pose[0], x, 'an unfinished batch cannot extrapolate old render poses');
  assert.equal(w.step(0), 2);
  assert.equal(w.hash(), hash);
  assert.equal(w.step(0.75 * h), 1);
});

test('2D listeners: step, stepFixed, snapshot and restore inside one throw, and the world steps again afterwards', () => {
  for (const name of ['step', 'stepFixed', 'snapshot', 'restore'] as const) {
    const { w } = world();
    const b = disc(w, 0, 0.6);
    const snap = w.snapshot();
    let armed = true;
    b.on('contact', () => {
      if (!armed) return;
      armed = false;
      if (name === 'step') w.step(1 / 60);
      else if (name === 'stepFixed') w.stepFixed();
      else if (name === 'snapshot') w.snapshot(snap);
      else w.restore(snap);
    });
    assert.throws(() => { for (let i = 0; i < 120 && armed; i++) w.step(2 / 60); }, /inside a contact listener/, name);
    for (let i = 0; i < 10; i++) w.step(1 / 60);
    w.restore(snap);
    assert.ok(b.alive, name);
  }
});

test('2D awake: false lets a still body sleep at the next tick, true wakes it', () => {
  const { w } = world();
  const b = disc(w, 0, 0.5);
  for (let i = 0; i < 5; i++) w.stepFixed();
  assert.ok(b.awake, 'not yet asleep on its own');
  b.awake = false;
  w.stepFixed();
  assert.ok(!b.awake, 'asleep after the tick');
  b.awake = true;
  assert.ok(b.awake);
  w.stepFixed();
  assert.ok(b.awake, 'it stays awake until it is still for sleepDelay again');
});

test('2D writes, and with default inlining reads, through bodies of every shape allocate nothing a frame', async () => {
  await checkAllocationProbe(new URL('./objects-alloc-probe.ts', import.meta.url));
});

test('restore matches copied bytes by id and the original view by object identity', () => {
  const { w } = world();
  const empty = w.snapshot();
  const original = disc(w, 3);
  original.userData = 'original';
  const save = w.snapshot();
  w.restore(empty);
  const replacement = disc(w, 7);
  replacement.userData = 'replacement';
  assert.equal(replacement.id, original.id);
  for (const bytes of [save.slice(), save.subarray()]) {
    w.restore(bytes);
    assert.ok(w.body(original.id) === replacement);
    assert.equal(replacement.x, 3);
    assert.equal(replacement.userData, 'replacement');
  }
  w.restore(save);
  assert.ok(w.body(original.id) === original);
  assert.equal(original.userData, 'original');
  assert.ok(!replacement.alive);
});
