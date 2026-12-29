// A moving collider's broad-phase box reaches ahead along its body's velocity, so a body in motion is not put into the
// tree again at every step, and no further than 20 times aabbMargin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxShape, World } from '../../src/physics/index.ts';
import { AabbTree } from '../../src/physics/broadphase.ts';

test('a body in steady motion is put into the tree again every few steps, not at each', (t) => {
  const move = t.mock.method(AabbTree.prototype, 'moveProxy');
  const world = new World({ gravity: [0, 0, 0] });
  const body = world.createBody({ shape: boxShape(1, 1, 1), velocity: [6, 0, 0], allowSleep: false });
  for (let i = 0; i < 60; i++) world.step(1 / 60);
  assert.ok(Math.abs(body.position.x - 6) < 0.1, `it moved (${body.position.x} m)`);
  assert.ok(move.mock.callCount() <= 15, `${move.mock.callCount()} moves in 60 steps`);
});

test('the box of a very fast body ends 20 margins ahead', () => {
  const world = new World({ gravity: [0, 0, 0] });
  world.createBody({ shape: boxShape(1, 1, 1), velocity: [500, 0, 0], allowSleep: false });
  world.step(1 / 60);
  world.step(1 / 60);
  const tree = (world as unknown as { movingTree: AabbTree }).movingTree, box = tree.box, o = 6 * tree.root;
  // The half box, the margin, the cap, and what the step's own motion adds to the tight box.
  assert.ok(box[o + 3] - box[o] < 1 + 2 * 0.05 + 20 * 0.05 + 2 * 500 / 60, `${box[o + 3] - box[o]} m long, not ${5 * 500 / 60}`);
});
