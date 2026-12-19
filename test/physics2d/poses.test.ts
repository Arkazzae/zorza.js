// world.writePoses: the poses of many bodies in one call, the same bits writePose gives one body at a time, into
// caller storage and without allocating; a stale handle or a short buffer is refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pile } from './pose-pile.ts';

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
  world.body(bodies[2])!.remove();
  assert.throws(() => world.writePoses(bodies, out), /stale or invalid handle/);
  world.writePoses(bodies, out, 2);
});
