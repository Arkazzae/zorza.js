// body.removeColliders(ids) on a 2D body leaves what body.removeCollider leaves when called for each id in turn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxShape2D, circleShape2D, World2D, type Body2D } from '../../src/physics2d/index.ts';

interface Scene { w: World2D; body: Body2D; ball: Body2D; ground: Body2D; ids: number[]; foreign: number }

/** A dynamic body of 8 boxes on the ground with a ball on it, inside a sensor, turning and moving when they are removed. */
function scene(): Scene {
  const w = new World2D({ gravity: [0, -9.81] });
  const ground = w.createBody({ type: 'static', y: -0.5, shape: boxShape2D(40, 1) });
  w.createBody({ type: 'static', y: 2, shape: boxShape2D(20, 6), sensor: true });
  const body = w.createBody({ y: 0.251 });
  const ids: number[] = [];
  for (let i = 0; i < 8; i++) ids.push(body.addCollider({ shape: boxShape2D(0.5, 0.5), x: 0.5 * i - 2, density: 1 + i }));
  const ball = w.createBody({ y: 0.76, shape: circleShape2D(0.25) });
  for (let i = 0; i < 180; i++) w.step(1 / 60);
  body.velocity.set(1, 2);
  body.angularVelocity = 3;
  return { w, body, ball, ground, ids, foreign: ground.addCollider({ shape: boxShape2D(0.1, 0.1), x: 30 }) };
}

function read(s: Scene): number[] {
  return [s.body, s.ball].flatMap((b) => [b.x, b.y, b.rotation, b.velocity.x, b.velocity.y, b.angularVelocity, b.mass, b.inertia, Number(b.awake)]);
}

const close = (a: number[], b: number[]): void => {
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= 1e-12 * Math.max(1, Math.abs(a[i])), `${i}: ${a[i]} one by one, ${b[i]} at once`);
};

for (const [name, pick, count] of [
  ['some, with a duplicate and another body\'s id', (s: Scene) => [s.ids[1], s.ids[0], s.foreign, s.ids[4], s.ids[1], s.ids[7], 12345678], 4],
  ['all', (s: Scene) => [...s.ids].reverse(), 8],
] as const) {
  test(`2D removeColliders, ${name}: what removeCollider one by one leaves`, () => {
    const one = scene(), all = scene();
    const ids = pick(one);
    let removed = 0;
    for (const id of ids) if (one.body.removeCollider(id)) removed++;
    assert.equal(all.body.removeColliders(ids), removed);
    assert.equal(removed, count);
    close(read(one), read(all));
    assert.ok(all.ground.hasCollider(all.foreign));
    for (const id of one.ids) assert.equal(all.body.hasCollider(id), one.body.hasCollider(id));
    const shape = { shape: boxShape2D(0.2, 0.2) };
    assert.equal(all.body.addCollider(shape), one.body.addCollider(shape));
    const heard: string[][] = [[], []];
    [one, all].forEach((s, k) => {
      for (const event of ['contact', 'contactEnd', 'enter', 'exit'] as const) s.body.on(event, (h) => heard[k].push(`${event} ${h.other?.id}`));
      for (let i = 0; i < 30; i++) s.w.step(1 / 60);
    });
    assert.deepEqual(heard[1].sort(), heard[0].sort());
    close(read(one), read(all));
  });
}

test('2D removeColliders: nothing live, a removed body and a throwing iterable change nothing', () => {
  const s = scene(), mass = s.body.mass;
  assert.equal(s.body.removeColliders([s.foreign, 0, -1]), 0);
  assert.equal(s.body.mass, mass);
  assert.throws(() => s.body.removeColliders((function* () { yield s.ids[0]; throw new Error('game'); })()), /game/);
  assert.ok(s.body.hasCollider(s.ids[0]));
  assert.equal(s.body.removeColliders([s.ids[2], s.ids[2]]), 1);
  s.body.remove();
  assert.equal(s.body.removeColliders(s.ids), 0);
});

test('removeColliders: the iterable replaces its body in the same slot', () => {
  const w = new World2D({ maxBodies: 1 });
  const old = w.createBody();
  let next!: Body2D, id!: number;
  const removed = old.removeColliders((function* () {
    old.remove();
    next = w.createBody();
    id = next.addCollider({ shape: circleShape2D(1) });
    yield id;
  })());
  assert.equal(removed, 0);
  assert.ok(next.hasCollider(id));
});
