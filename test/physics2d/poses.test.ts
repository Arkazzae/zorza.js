// world.writePoses: the poses of many bodies in one call, the same bits writePose gives one body at a time, into
// caller storage and without allocating; a stale handle or a short buffer is refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { World2D, boxShape2D, circleShape2D } from '../../src/physics2d/index.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

function pile(count: number): { world: World2D; bodies: Uint32Array } {
  const world = new World2D({ maxBodies: count + 1, maxColliders: count + 1, maxContacts: count * 6, sleepDelay: 0 });
  world.createCollider(world.createBody({ type: 'static', position: [0, -0.5] }), { shape: boxShape2D(200, 1) });
  const bodies = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    // Off-centre colliders give each body a centre of mass away from its origin, so the pose is not the stored centre.
    const body = bodies[i] = world.createBody({ position: [(i % 40) * 1.1 - 22, 0.6 + Math.floor(i / 40) * 1.05], angle: i * 0.37 });
    world.createCollider(body, { shape: i % 3 ? boxShape2D(0.8, 0.5) : circleShape2D(0.4), position: [0.13 * (i % 5), -0.07 * (i % 4)] });
  }
  for (let i = 0; i < 30; i++) world.stepFixed();
  return { world, bodies };
}

test('writePoses writes each body as writePose does, bit for bit, in the order given', () => {
  const { world, bodies } = pile(200);
  const order = bodies.slice().reverse();
  const poses = new Float64Array(order.length * 3 + 3).fill(7);
  assert.equal(world.writePoses(order, poses), poses);
  const one = new Float64Array(3);
  for (let i = 0; i < order.length; i++) {
    world.writePose(order[i], one);
    for (let k = 0; k < 3; k++) assert.ok(Object.is(poses[i * 3 + k], one[k]), `body ${i} component ${k}`);
  }
  assert.deepEqual(Array.from(poses.subarray(order.length * 3)), [7, 7, 7], 'nothing past count is written');

  const partial = new Float64Array(6).fill(-1);
  world.writePoses(order, partial, 1);
  world.writePose(order[0], one);
  assert.deepEqual(Array.from(partial), [...one, -1, -1, -1]);
  const list = new Array<number>(6).fill(0);
  world.writePoses(order, list, 2);
  assert.deepEqual(list, Array.from(poses.subarray(0, 6)));
  assert.throws(() => world.writePoses(order, [], 1), /pose count exceeds/, 'a plain array is not grown either');
  assert.equal(world.writePoses(order, new Float64Array(0), 0).length, 0);
});

test('writePoses refuses stale handles, a count past the bodies and a short output', () => {
  const { world, bodies } = pile(4);
  const out = new Float64Array(12);
  assert.throws(() => world.writePoses(bodies, new Float64Array(11)), /pose count exceeds/);
  assert.throws(() => world.writePoses(bodies, out, 5), /pose count exceeds/);
  assert.throws(() => world.writePoses(bodies, out, -1), /pose count exceeds/);
  assert.throws(() => world.writePoses(bodies, out, 1.5), /pose count exceeds/);
  world.destroyBody(bodies[2]);
  assert.throws(() => world.writePoses(bodies, out), /stale or invalid handle/);
  world.writePoses(bodies, out, 2);
});

test('writePoses over 2,000 bodies allocates nothing', () => {
  const { world, bodies } = pile(2000);
  const poses = new Float64Array(bodies.length * 3);
  checkFrameAllocations('2,000 body poses', frames => {
    for (let n = 0; n < frames; n++) world.writePoses(bodies, poses);
  }, 1, { frames: 500 });
  assert.ok(Number.isFinite(poses[poses.length - 1]));
});
