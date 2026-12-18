// Run by body-objects.test.ts in a process of its own under each inlining flag set (checkAllocationProbe): reads and
// writes through Body, Joint and WaterVolume objects, a frame's worth on bodies of every shape (a compound one off its
// centre of mass among them) that all went through the same code first, allocate nothing.
//
// Under reduced inlining only the writes are held to 0. A getter's fraction comes back boxed whenever the game's
// call to it is not inlined: that is the read's own cost, which no change inside the getter can take away, so those
// runs skip them.

import { World } from '../../src/physics/world.ts';
import { createJoint, type Joint } from '../../src/physics/joints.ts';
import { createWaterVolume } from '../../src/physics/water.ts';
import { boxShape, capsuleShape, compound, convexHull, cylinderShape, sphereShape, type Shape } from '../../src/physics/shapes.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const reduced = process.execArgv.some(a => a.startsWith('--max-inlined-bytecode-size'));

const w = new World({ maxBodies: 64 });
w.createBody({ type: 'static', shape: boxShape(40, 1, 40), position: [0, -0.5, 0] });
const shapes: Shape[] = [
  boxShape(0.5, 0.5, 0.5), boxShape(0.5, 0.3, 0.5, 0.05), sphereShape(0.3), capsuleShape(0.2, 0.6), cylinderShape(0.25, 0.5),
  convexHull([0, 0, 0, 0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.5, 0.3, 0.3, 0.3]),
  compound([{ shape: sphereShape(0.2), position: [0.4, 0, 0] }, { shape: boxShape(0.3, 0.3, 0.3), position: [-0.2, 0, 0] }]),
];
const bodies = shapes.map((shape, i) => w.createBody({ shape, position: [1.5 * i - 4.5, 1 + 0.3 * i, 0] }));
const kinematic = w.createBody({ type: 'kinematic', shape: boxShape(1, 0.2, 1), position: [0, 3, 4] });
const joints: Joint[] = [
  createJoint(w, { type: 'hinge', bodyA: w.staticBody(), bodyB: bodies[0], anchor: [-4.5, 2, 0], axis: [0, 0, 1], lower: -1, upper: 1, enableMotor: true, motorSpeed: 0.5, maxMotorForce: 4 }),
  createJoint(w, { type: 'distance', bodyA: bodies[2], bodyB: bodies[3], anchorA: [-1.5, 1.6, 0], anchorB: [0, 1.9, 0] }),
  createJoint(w, { type: 'ball', bodyA: bodies[5], bodyB: bodies[6], anchor: [3.5, 2.6, 0] }),
];
const water = createWaterVolume(w, { kind: 'box', min: [-20, -5, 2], max: [20, 0.5, 6] });

// Values a game holds: heap numbers already, as a caller's own values are (an array of generic elements).
const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};
const v = generic([0.25, 0.5, -0.125, 0.0625, 3.5, 0.75]);
const anchors = new Float64Array(6), quat = new Float64Array(4), sink = new Float64Array(1);
const target = new Float64Array([0, 3, 4]);

// Every body, joint and the volume through each path before anything is measured.
for (let k = 0; k < 600; k++) {
  for (const b of bodies) { b.velocity.set(v[0], v[1], v[2]); b.applyImpulse(v[3], 0, v[3]); sink[0] += b.position.x + b.mass + b.quaternion.w; }
  for (const j of joints) { j.setMotor(v[4], v[5]); sink[0] += j.value + j.force; j.anchors(anchors); }
  if (water.alive) sink[0] += 1;
  w.fixedStep();
}

let frame = 0;
const writes = (frames: number): void => {
  for (let f = 0; f < frames; f++) {
    const s = (frame++ & 7) * 0.125;
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      b.velocity.set(v[0], v[1], v[2]);
      b.angularVelocity.y = v[2];
      b.applyImpulse(v[3], 0, v[3]);
      b.applyForce(v[0], v[1], v[2]);
      b.gravityScale = v[5];
      b.awake = true;
    }
    target[0] = s;
    kinematic.moveKinematic(target, null, 1 / 60);
    for (const j of joints) j.setMotor(v[4], v[5]);
  }
};
const reads = (frames: number): void => {
  let total = 0;
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      total += b.velocity.x + b.angularVelocity.z + b.mass + b.linearDamping;
      b.quaternion.toArray(quat);
      total += quat[3] + (b.awake ? 1 : 0) + (b.alive ? 1 : 0);
    }
    total += water.alive ? 1 : 0;
  }
  sink[0] += total;
};

const jointReads = (frames: number): void => {
  let total = 0;
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < joints.length; i++) { const j = joints[i]; total += j.value + j.force + j.torque + (j.broken ? 1 : 0) + (j.alive ? 1 : 0); }
  }
  sink[0] += total;
};
const jointAnchors = (frames: number): void => {
  for (let f = 0; f < frames; f++) for (let i = 0; i < joints.length; i++) joints[i].anchors(anchors);
};
const positions = (frames: number): void => {
  let total = 0;
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < bodies.length; i++) { const p = bodies[i].position; total += p.x + p.y + p.z; }
  }
  sink[0] += total;
};

await checkExactHeap('writes through bodies of every shape and their joints', writes);
if (!reduced) {
  await checkExactHeap('reads through bodies of every shape and a water volume', reads);
  await checkExactHeap('position reads, a body off its centre of mass among them', positions);
  await checkExactHeap('joint reads', jointReads);
  await checkExactHeap('joint anchors', jointAnchors);
}
