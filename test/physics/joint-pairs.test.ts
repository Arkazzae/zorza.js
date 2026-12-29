// Two bodies held by a joint without collideConnected do not collide. When a joint comes, goes or breaks, whether they
// may is asked again at the next step: pairs are otherwise only asked for when a broad-phase box is left, and the box
// of a body that was falling reaches far ahead of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxShape, createJoint, sphereShape, World, type Body, type Joint } from '../../src/physics/index.ts';
import { rng } from './helpers.ts';

const step = (world: World, n: number): void => { for (let i = 0; i < n; i++) world.step(1 / 60); };
function ground(world: World): void {
  world.createBody({ type: 'static', shape: boxShape(40, 1, 40), position: [0, -0.5, 0] });
}

test('two crates that fell 5 m joined rest on each other once the joint is removed', () => {
  const world = new World(), shape = boxShape(0.5, 0.5, 0.5);
  ground(world);
  const low = world.createBody({ shape, position: [0, 5.25, 0], density: 500 });
  const up = world.createBody({ shape, position: [0.1, 5.75, 0], density: 500 });
  const joint = createJoint(world, { type: 'fixed', bodyA: low, bodyB: up, anchor: [0, 5.5, 0] });
  step(world, 180);
  joint.remove();
  step(world, 120);
  const rise = up.position.y - low.position.y;
  assert.ok(rise > 0.48, `the upper crate ends ${rise.toFixed(3)} m above the lower`);
});

test('the bricks of a wall whose joints break on landing do not end inside each other', () => {
  const world = new World(), bricks: Body[] = [], joints: Joint[] = [];
  ground(world);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) {
    bricks.push(world.createBody({ shape: boxShape(0.598, 0.298, 0.3), position: [0.6 * c + (r % 2) * 0.3, 5.15 + 0.3 * r, 0], density: 1800 }));
  }
  const link = (a: number, b: number): void => {
    const p = bricks[a].position, q = bricks[b].position;
    joints.push(createJoint(world, { type: 'fixed', bodyA: bricks[a], bodyB: bricks[b], anchor: [(p.x + q.x) / 2, (p.y + q.y) / 2, 0], breakForce: 3000 }));
  };
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) {
    const i = 4 * r + c;
    if (c < 3) link(i, i + 1);
    if (r < 2) { link(i, i + 4); if (r % 2 === 1 && c < 3) link(i, i + 5); if (r % 2 === 0 && c > 0) link(i, i + 3); }
  }
  step(world, 420);
  assert.ok(joints.some((j) => j.broken), 'joints broke');
  // Every brick stays flat enough that two of one course, or of two courses, part by their centres.
  for (let i = 0; i < bricks.length; i++) for (let j = i + 1; j < bricks.length; j++) {
    const a = bricks[i].position, b = bricks[j].position;
    const apart = Math.max(Math.abs(a.x - b.x) - 0.598, Math.abs(a.y - b.y) - 0.298, Math.abs(a.z - b.z) - 0.3);
    assert.ok(apart > -0.1, `bricks ${i} and ${j} lie ${(-apart).toFixed(3)} m inside each other`);
  }
});

for (const [how, gravity] of [['from the start', false], ['once they touch', true]] as const) {
  test(`a joint made between two touching bodies ${how} ends their contact, with its end event`, () => {
    const world = new World({ gravity: [0, 0, 0] });
    const post = world.createBody({ type: 'static', position: [0, 0, 0] });
    post.addCollider({ shape: sphereShape(0.3) });
    const crate = world.createBody({ shape: boxShape(0.4, 0.4, 0.4), position: [0.499, 0, 0], density: 500, allowSleep: false });
    let ended = 0;
    crate.on('contactEnd', () => { ended++; });
    if (gravity) step(world, 30);
    const touched = world.stats.contacts;
    const joint = createJoint(world, { type: 'spring', bodyA: post, bodyB: crate, anchorA: [0, 0, 0], anchorB: [crate.position.x, 0, 0], length: 0, hertz: 2, dampingRatio: 1 });
    step(world, 1);
    if (gravity) { assert.equal(touched, 1); assert.equal(ended, 1, 'the contact ended'); }
    step(world, 300);
    assert.equal(world.stats.contacts, 0);
    assert.ok(Math.abs(crate.position.x) < 0.01, `the spring pulls the crate to the post's centre: ${crate.position.x.toFixed(3)} m`);
    assert.ok(joint.force < 1, `${joint.force.toFixed(0)} N`);
  });
}

test('a joint made and removed before the next step leaves the contact as it was', () => {
  const world = new World();
  ground(world);
  const crate = world.createBody({ shape: boxShape(0.5, 0.5, 0.5), position: [0, 0.25, 0] });
  let ended = 0;
  crate.on('contactEnd', () => { ended++; });
  step(world, 60);
  createJoint(world, { type: 'fixed', bodyA: world.staticBody(), bodyB: crate }).remove();
  step(world, 30);
  assert.equal(ended, 0);
  assert.ok(Math.abs(crate.position.y - 0.25) < 0.01, `${crate.position.y}`);
});

test('a world restored between the removal of a joint and the next step goes the same way', () => {
  const world = new World(), shape = boxShape(0.5, 0.5, 0.5);
  ground(world);
  const low = world.createBody({ shape, position: [0, 2.25, 0] }), up = world.createBody({ shape, position: [0.1, 2.75, 0] });
  const joint = createJoint(world, { type: 'fixed', bodyA: low, bodyB: up, anchor: [0, 2.5, 0] });
  step(world, 120);
  joint.remove();
  const snapshot = world.snapshot();
  step(world, 60);
  const first = [low.position.y, up.position.y, low.position.x, up.position.x];
  world.restore(snapshot);
  step(world, 60);
  assert.deepEqual([low.position.y, up.position.y, low.position.x, up.position.x], first);
});

/** What the engine's private state says of its pairs: every allowed pair of overlapping boxes has a contact, and no refused one. */
function checkPairs(world: World, when: string): void {
  const w = world as unknown as {
    colliders: { high: number; live: Uint8Array; moved: Uint8Array };
    contacts: { high: number; live: Uint8Array; colliderA: Int32Array; colliderB: Int32Array; flags: Uint8Array };
    pairs: { find(a: number, b: number): number };
    fatOverlap(a: number, b: number): boolean;
    _shouldCollide(a: number, b: number): boolean;
  };
  const C = w.colliders, K = w.contacts;
  for (let a = 0; a < C.high; a++) {
    for (let b = a + 1; b < C.high; b++) {
      // A moved box is asked for at the next step.
      if (!C.live[a] || !C.live[b] || C.moved[a] || C.moved[b] || !w.fatOverlap(a, b) || !w._shouldCollide(a, b)) continue;
      assert.ok(w.pairs.find(a, b) >= 0, `${when}: colliders ${a} and ${b} overlap and have no contact`);
    }
  }
  for (let k = 0; k < K.high; k++) {
    // 32: to be asked again at the next step (a joint made since).
    if (!K.live[k] || K.flags[k] & 32) continue;
    assert.ok(w._shouldCollide(K.colliderA[k], K.colliderB[k]), `${when}: contact ${k} of a pair that may not collide`);
  }
}

test('through random joints made, broken and removed, the contacts are those of the overlapping boxes', () => {
  for (let seed = 1; seed <= 12; seed++) {
    const world = new World(), r = rng(seed), bodies: Body[] = [], joints: Joint[] = [];
    ground(world);
    const spawn = (): Body => world.createBody({
      type: r() < 0.1 ? 'kinematic' : 'dynamic', shape: r() < 0.3 ? sphereShape(0.25) : boxShape(0.5, 0.5, 0.5),
      position: [(r() - 0.5) * 2, 0.3 + r() * 3, (r() - 0.5) * 2], density: 500,
    });
    for (let i = 0; i < 14; i++) bodies.push(spawn());
    for (let s = 0; s < 240; s++) {
      const what = r();
      const pick = (): number => Math.floor(r() * bodies.length);
      if (what < 0.08) {
        const a = pick(), b = pick();
        if (a !== b) joints.push(createJoint(world, { type: 'ball', bodyA: bodies[a], bodyB: bodies[b], collideConnected: r() < 0.2, ...(r() < 0.5 ? { breakForce: 50 + r() * 2000 } : {}) }));
      } else if (what < 0.13 && joints.length > 0) joints.splice(Math.floor(r() * joints.length), 1)[0].remove();
      else if (what < 0.14) { const i = pick(); bodies[i].remove(); bodies[i] = spawn(); }
      step(world, 1);
      checkPairs(world, `seed ${seed}, step ${s}`);
    }
  }
});
