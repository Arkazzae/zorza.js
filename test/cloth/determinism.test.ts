import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { createClothWorld } from '../../src/cloth/index.ts';
import { boxShape, World } from '../../src/physics/index.ts';

/** Gusts, a capsule that walks through, a rail that slides and a floor: every part of the step. */
function replay(seed: number): string {
  const physics = new World();
  physics.createBody({ type: 'static', position: [0, -0.5, 0], shape: boxShape(10, 1, 10) });
  const world = createClothWorld({ world: physics, wind: [1, 0, 2], seed });
  const curtain = world.add({ columns: 10, rows: 12, width: 2, height: 2.4, position: [0, 2.5, 0] });
  const flag = world.add({ columns: 8, rows: 6, width: 1, height: 0.7, position: [3, 2, 0], pins: [0, 40] });
  const player = world.addCapsule([0, 0.3, -2], [0, 1.6, -2], 0.3);
  for (let i = 0; i < 240; i++) {
    player.set(0, 0.3, -2 + i / 40, 0, 1.6, -2 + i / 40);
    flag.setFrame([3 + i / 200, 2, 0]);
    world.fixedStep();
  }
  const hash = createHash('sha256');
  // The drawing interpolates the last two solver states. Compare both the current step and the drawn pose.
  for (const cloth of [curtain, flag]) {
    hash.update(cloth.fine.positions);
    hash.update(cloth.positions);
  }
  return hash.digest('hex').slice(0, 16);
}

test('the same calls give the same bits, on every machine', () => {
  const first = replay(7);
  assert.equal(replay(7), first);
  assert.notEqual(replay(8), first);
  // Retake only for a change of the solver that is meant to change motion.
  assert.equal(first, '2f57ef28d5416d0a');
});

test('step() runs fixed steps: the frame rate does not change the motion', () => {
  const motion = (frame: number, frames: number): Float64Array => {
    const world = createClothWorld({ wind: [0, 0, 2] }), cloth = world.add({ columns: 6, rows: 6, width: 1, height: 1 });
    for (let i = 0; i < frames; i++) world.step(frame);
    return cloth.positions;
  };
  assert.deepEqual(motion(1 / 60, 120), motion(1 / 30, 60));
});
