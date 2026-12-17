// Run by body-objects.test.ts in a process of its own under each inlining flag set (checkAllocationProbe): reads and
// writes through Body2D objects, bodies of every shape and one off its centre of mass among them, allocate nothing a
// frame. Under reduced inlining only the writes are held to 0: a getter's fraction comes back boxed whenever the
// game's call to it is not inlined, the read's own cost, so those runs skip the reads.

import { World2D, type Body2D } from '../../src/physics2d/world.ts';
import { boxShape2D, circleShape2D, convexShape2D } from '../../src/physics2d/shapes.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const reduced = process.execArgv.some(a => a.startsWith('--max-inlined-bytecode-size'));

const w = new World2D({ gravity: [0, -9.81], maxBodies: 32 });
w.createBody({ type: 'static', y: -0.5, shape: boxShape2D(40, 1) });
const bodies: Body2D[] = [
  w.createBody({ x: -3, y: 1, shape: circleShape2D(0.3) }),
  w.createBody({ x: -1.5, y: 1.2, shape: boxShape2D(0.6, 0.4) }),
  w.createBody({ x: 0, y: 1.4, shape: convexShape2D([0, 0, 0.5, 0, 0.2, 0.5]) }),
  w.createBody({ x: 1.5, y: 1.6, shape: circleShape2D(0.2) }),
  w.createBody({ type: 'kinematic', x: 3, y: 2, shape: boxShape2D(1, 0.2) }),
];
// Off its centre of mass: a second collider away from the origin.
bodies[3].addCollider({ shape: boxShape2D(0.4, 0.4), x: 0.5, y: 0.1 });

// Values a game holds: heap numbers already (an array of generic elements).
const v: number[] = [0.25, 0.5, -0.125, 0.0625];
(v as unknown[]).push(null); v.pop();
const sink = new Float64Array(1);

for (let k = 0; k < 600; k++) {
  for (const b of bodies) { b.velocity.x = v[0]; b.applyImpulse(v[3], 0); sink[0] += b.x + b.y + b.rotation + b.velocity.y + b.angularVelocity; }
  w.step(1 / 60);
}

const writes = (frames: number): void => {
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      b.velocity.set(v[0], v[1]);
      b.velocity.y = v[2];
      b.angularVelocity = v[3];
      b.applyImpulse(v[3], 0);
      b.applyForce(v[0], v[1]);
    }
  }
};
const reads = (frames: number): void => {
  let total = 0;
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      total += b.x + b.y + b.rotation + b.velocity.x + b.velocity.y + b.angularVelocity + (b.awake ? 1 : 0) + (b.alive ? 1 : 0);
    }
  }
  sink[0] += total;
};

await checkExactHeap('2D writes through bodies of every shape', writes);
if (!reduced) await checkExactHeap('2D reads through bodies of every shape, one off its centre of mass among them', reads);
