// body.removeColliders(ids) leaves what body.removeCollider leaves when called for each id in turn: the body and its
// colliders, the contacts and their events, joints, sensors, water and the neighbours that wake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxShape, createJoint, createWaterVolume, sphereShape, World, type Body } from '../../src/physics/index.ts';

interface Scene { w: World; body: Body; ball: Body; post: Body; other: Body; ids: number[]; foreign: number }

/** A dynamic body of 12 boxes resting on the floor, a ball asleep on it, a joint to a post, inside a sensor and water. */
function scene(): Scene {
  const w = new World({ persistEvents: false });
  const floor = w.createBody({ type: 'static', shape: boxShape(40, 1, 40), position: [0, -0.5, 0] });
  const post = w.createBody({ type: 'static', shape: boxShape(0.2, 0.2, 0.2), position: [-3, 1, 0] });
  w.createBody({ type: 'static', shape: boxShape(10, 3, 10), position: [0, 1, 0], sensor: true });
  const body = w.createBody({ position: [0, 0.2501, 0], density: 700 });
  const ids: number[] = [];
  for (let i = 0; i < 12; i++) {
    ids.push(body.addCollider({ shape: boxShape(0.4, 0.5, 0.4 + 0.01 * i), position: [0.4 * (i % 6) - 1, 0, 0.45 * Math.floor(i / 6)], density: 500 + 40 * i }));
  }
  const other = w.createBody({ shape: sphereShape(0.2), position: [-0.6, 0.71, 0] });
  createJoint(w, { type: 'ball', bodyA: post, bodyB: body, anchor: [-2, 0.5, 0] });
  createWaterVolume(w, { kind: 'box', min: [-5, -1, -5], max: [5, 0.3, 5] });
  for (let i = 0; i < 240; i++) w.step(1 / 60);
  return { w, body, ball: other, post, other: floor, ids, foreign: floor.addCollider({ shape: boxShape(0.1, 0.1, 0.1), position: [15, 1, 0] }) };
}

type Store = Record<string, unknown> & { capacity: number };
/** Compares every per-slot array of two stores over the live slots: integers exactly, doubles to 1e-12 of their size. */
function sameStore(a: Store, b: Store, skip: readonly string[]): void {
  let fields = 0;
  for (const [key, x] of Object.entries(a)) {
    if (!ArrayBuffer.isView(x) || skip.includes(key)) continue;
    const u = x as unknown as Float64Array, v = b[key] as Float64Array;
    assert.equal(u.length, v.length, key);
    fields++;
    const stride = u.length / a.capacity, live = a.live as Uint8Array;
    for (let i = 0; i < u.length; i++) {
      // A removed collider keeps what was last written to it: one by one updates those still to go.
      if (Number.isInteger(stride) && !live[Math.floor(i / stride)]) continue;
      const same = u[i] === v[i] || (u instanceof Float64Array && Math.abs(u[i] - v[i]) <= 1e-12 * Math.max(1, Math.abs(u[i]), Math.abs(v[i])));
      if (!same) assert.fail(`${key}[${i}]: ${u[i]} one by one, ${v[i]} at once`);
    }
  }
  assert.ok(fields > 10, `${fields} fields`);
}

function events(w: World): string[] {
  const e = w.events;
  return Array.from({ length: e.count }, (_, k) => `${e.type[k]} ${e.colliderA[k]} ${e.colliderB[k]} ${e.bodyA[k]} ${e.bodyB[k]} ${e.water[k]}`);
}

function compare(one: Scene, all: Scene): void {
  sameStore(one.w.bodies as unknown as Store, all.w.bodies as unknown as Store, []);
  // A proxy's node in the tree depends on how often it was put back; nothing reads the number but the tree.
  sameStore(one.w.colliders as unknown as Store, all.w.colliders as unknown as Store, ['proxy']);
  assert.deepEqual(events(all.w), events(one.w));
  assert.equal(all.ball.awake, one.ball.awake);
  assert.equal(all.body.mass.toPrecision(12), one.body.mass.toPrecision(12));
}

for (const [name, pick] of [
  ['half of them, with a duplicate and another body\'s id', (s: Scene) => [s.ids[1], s.ids[0], s.foreign, s.ids[4], s.ids[1], s.ids[7], s.ids[8], s.ids[11], 999999]],
  ['all of them', (s: Scene) => [...s.ids].reverse()],
] as const) {
  test(`removeColliders, ${name}: what removeCollider one by one leaves`, () => {
    const one = scene(), all = scene();
    assert.equal(one.ball.awake, false, 'the ball sleeps on the body');
    assert.equal(one.body.awake, false);
    const ids = pick(one);
    let removed = 0;
    for (const id of ids) if (one.body.removeCollider(id)) removed++;
    assert.equal(all.body.removeColliders(new Set(ids).values()), removed);
    assert.equal(removed, name.startsWith('all') ? 12 : 6);
    assert.ok(events(one.w).length > 0, 'contacts ended');
    assert.ok(one.ball.awake, 'the neighbour woke');
    compare(one, all);
    assert.ok(all.other.hasCollider(all.foreign), 'another body keeps its collider');
    // The same free slots in the same order: what is added next gets the same id.
    assert.equal(all.body.addCollider({ shape: boxShape(0.2, 0.2, 0.2) }), one.body.addCollider({ shape: boxShape(0.2, 0.2, 0.2) }));
    // Sensors and water answer alike at the next step.
    one.w.step(1 / 60);
    all.w.step(1 / 60);
    assert.deepEqual(events(all.w).sort(), events(one.w).sort());
  });
}

test('removeColliders: a duplicate counts once; nothing live, a removed body and a throwing iterable change nothing', () => {
  const s = scene(), mass = s.body.mass;
  assert.equal(s.body.removeColliders([]), 0);
  assert.equal(s.body.removeColliders([s.foreign, 0, -1, 999999]), 0);
  assert.equal(s.body.mass, mass);
  assert.equal(s.body.awake, false, 'nothing removed wakes nothing');
  assert.throws(() => s.body.removeColliders((function* () { yield s.ids[0]; throw new Error('game'); })()), /game/);
  assert.ok(s.body.hasCollider(s.ids[0]));
  assert.equal(s.body.removeColliders([s.ids[2], s.ids[2]]), 1);
  s.body.remove();
  assert.equal(s.body.removeColliders(s.ids), 0);
});

test('removeColliders: the iterable replaces its body in the same slot', () => {
  const w = new World({ maxBodies: 1 });
  const old = w.createBody();
  let next!: Body, id!: number;
  const removed = old.removeColliders((function* () {
    old.remove();
    next = w.createBody();
    id = next.addCollider({ shape: sphereShape(1) });
    yield id;
  })());
  assert.equal(removed, 0);
  assert.ok(next.hasCollider(id));
});
