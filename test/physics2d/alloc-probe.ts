// Run by alloc.test.ts in processes of its own, under each inlining flag set: once V8 has settled on them, a step of
// resting circles, a step of box stacks and a mixed pile, and writing 2,000 body poses allocate nothing, the poses
// also after handle lists and outputs of other kinds have gone through writePoses.
import assert from 'node:assert/strict';
import { World2D, boxShape2D, circleShape2D } from '../../src/physics2d/index.ts';
import { pile } from './pose-pile.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

{
  const world = new World2D({ maxBodies: 12, maxColliders: 12, maxContacts: 32, maxEvents: 16, sleepDelay: 0 });
  world.createBody({ type: 'static', y: -0.5, shape: boxShape2D(8, 1) });
  const circle = circleShape2D(0.5);
  for (let i = 0; i < 6; i++) {
    world.createBody({ x: i - 2.5, y: 0.5, shape: circle });
  }
  await checkExactHeap('active circle contacts', steps => { for (let i = 0; i < steps; i++) world.stepFixed(); }, 20_000, 'empty');
  assert.ok(world.stats.contacts >= 6);
}
{
  // Boxes resting on boxes make two-point manifolds, which the circles above never do: there the block solve runs,
  // and V8 inlining it into solve once left the speed and impulse helpers as calls whose doubles were boxed,
  // 3-11 kB a step (v0.5.2 included).
  const world = new World2D({ maxBodies: 128, maxColliders: 128, maxContacts: 512, maxEvents: 64, sleepDelay: 0 });
  world.createBody({ type: 'static', y: -0.5, shape: boxShape2D(40, 1) });
  const box = boxShape2D(1, 1), small = boxShape2D(0.6, 0.4), ball = circleShape2D(0.3);
  for (let c = 0; c < 6; c++) for (let k = 0; k < 8; k++) world.createBody({ x: c * 3 - 7.5, y: 0.5 + k * 1.02, shape: box });
  for (let i = 0; i < 40; i++) world.createBody({ x: 10 + (i % 5) * 0.7, y: 0.5 + Math.floor(i / 5) * 0.6, shape: i % 3 === 0 ? ball : small });
  await checkExactHeap('box stacks and a pile', steps => { for (let i = 0; i < steps; i++) world.stepFixed(); }, 2_000, 'empty');
  assert.ok(world.stats.contacts >= 100, `${world.stats.contacts} contacts`);
}
{
  const count = 2_000;
  const { world, bodies } = pile(count);
  const poses = new Float64Array(count * 3);
  await checkExactHeap('2,000 body poses', frames => { for (let n = 0; n < frames; n++) world.writePoses(bodies, poses); }, 500, 'empty');
  assert.ok(Number.isFinite(poses[poses.length - 1]));
  // Handle lists and outputs of other kinds through writePoses first, as a game's own arrays are: plain arrays, a
  // Float32Array, an Int32Array, and a count short of the list. The steps above already met other shapes (the box
  // stacks after the circles); writePoses had met only these two arrays.
  const plain = Array.from(bodies.subarray(0, 64)), signed = Int32Array.from(bodies);
  const outs = [new Array<number>(64 * 3).fill(0), new Float32Array(count * 3), new Float64Array(count * 3)];
  for (let n = 0; n < 500; n++) {
    world.writePoses(plain, outs[0]);
    world.writePoses(signed, outs[1]);
    world.writePoses(bodies, outs[2], 100 + (n & 63));
  }
  const fresh = Uint32Array.from(bodies), freshPoses = new Float64Array(count * 3);
  await checkExactHeap('2,000 body poses, after handle lists and outputs of other shapes', frames => {
    for (let n = 0; n < frames; n++) world.writePoses(fresh, freshPoses);
  }, 500, 'empty');
  assert.ok(Number.isFinite(freshPoses[freshPoses.length - 1]));
}
