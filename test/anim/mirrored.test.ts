// The procedural layers on skeletons that turn space inside out: a root or one joint scaled by a negative number at
// rest, or by the animation. A mirroring matrix has no quaternion of its own, which the layers must not trip over.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton, invertRows } from '../../src/anim/skeleton.ts';
import { createAnimWorld } from '../../src/anim/world.ts';
import { humanoid40, skeletonData } from './fixtures.ts';

const spec = humanoid40();
for (let i = 0; i < 3; i++) {
  spec.names.push(`Hair${i}`);
  spec.parents.push(spec.names.indexOf(i === 0 ? 'Head' : `Hair${i - 1}`));
  spec.offsets.push(i === 0 ? [0, 0.1, -0.1] : [0, -0.12, 0]);
}

interface Case { name: string; root?: number[]; rest?: [string, number[]]; animated?: [string, number[]] }
const CASES: Case[] = [
  { name: 'a root mirrored on one axis', root: [-1, 1, 1] },
  { name: 'a root mirrored on three axes', root: [-1, -1, -1] },
  { name: 'one mirrored joint of the arm', rest: ['UpperArm.L', [1, 1, -1]] },
  { name: 'a mirrored spine joint', rest: ['Spine2', [-1, 1, 1]] },
  { name: 'a mirrored head', rest: ['Head', [1, 1, -1]] },
  { name: 'a spine joint the animation mirrors', animated: ['Spine2', [-1, 1, 1]] },
  { name: 'a head the animation mirrors', animated: ['Head', [1, -1, 1]] },
];

type V = number[];
const sub = (a: V, b: V): V => a.map((x, i) => x - b[i]);
const len = (a: V): number => Math.hypot(...a);
const dot = (a: V, b: V): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function rig(c: Case) {
  const data = skeletonData(spec);
  if (c.root) [data.rootMatrix[0], data.rootMatrix[5], data.rootMatrix[10]] = c.root;
  if (c.rest) data.restScale.set(c.rest[1], spec.names.indexOf(c.rest[0]) * 3);
  const skel = createSkeleton(data);
  const world = createAnimWorld({ timings: false }), inst = world.add(skel, {});
  if (c.animated) inst.input.s.set(c.animated[1], spec.names.indexOf(c.animated[0]) * 3);
  world.update(1 / 60);
  const joint = (n: string): number => skel.index.get(n)! * 12;
  const at = (n: string): V => [inst.model[joint(n) + 3], inst.model[joint(n) + 7], inst.model[joint(n) + 11]];
  /** Where a rest-pose direction of joint `n` points now: what the mesh skinned to it shows. */
  const carried = (n: string, v: V): V => {
    const inv = new Float64Array(12), o = joint(n), m = inst.model;
    assert.ok(invertRows(inv, 0, skel.restModel, o));
    const local = [0, 1, 2].map(r => inv[r * 4] * v[0] + inv[r * 4 + 1] * v[1] + inv[r * 4 + 2] * v[2]);
    return [0, 1, 2].map(r => m[o + r * 4] * local[0] + m[o + r * 4 + 1] * local[1] + m[o + r * 4 + 2] * local[2]);
  };
  return { skel, world, inst, at, carried };
}

for (const c of CASES) {
  test(`${c.name}: the hand reaches its target with the elbow towards the pole`, () => {
    const { world, inst, at } = rig(c);
    const ik = world.addTwoBoneIK(inst, { root: 'UpperArm.L', mid: 'Forearm.L', end: 'Hand.L' });
    const shoulder = at('UpperArm.L'), upper = len(sub(at('Forearm.L'), shoulder)), lower = len(sub(at('Hand.L'), at('Forearm.L')));
    for (const [d, p] of [[[1, -0.3, 0.2], [0, 1, 0]], [[0.3, 0.2, 1], [0, -1, 0]], [[-0.2, -1, 0.3], [0, 0, -1]]]) {
      const r = (upper + lower) * 0.7 / len(d), target = shoulder.map((x, i) => x + d[i] * r), pole = shoulder.map((x, i) => x + p[i]);
      ik.target.set(target); ik.pole.set(pole);
      world.update(1 / 60);
      assert.ok(len(sub(at('Hand.L'), target)) < 1e-4, `hand off by ${len(sub(at('Hand.L'), target))}`);
      const across = (v: V): V => { const k = dot(v, d) / dot(d, d); return v.map((x, i) => x - d[i] * k); };
      const elbow = across(sub(at('Forearm.L'), shoulder)), wanted = across(sub(pole, shoulder));
      assert.ok(dot(elbow, wanted) / len(elbow) / len(wanted) > 0.999, 'elbow towards the pole');
    }
  });

  test(`${c.name}: a look-at turns the face to the target, from the eye point`, () => {
    const { world, inst, at, carried } = rig(c);
    // Rotating a joint turns the whole frame the face was authored in, so the offset keeps to the head.
    const offset = [0, 0.08, 0.09], look = world.addLookAt(inst, { chain: [{ joint: 'Neck' }, { joint: 'Head' }], smoothing: 0, eyeOffset: offset });
    for (const d of [[0.4, 0.2, 1], [-0.5, -0.3, 1]]) {
      const eye = at('Head').map((x, i) => x + carried('Head', offset)[i]);
      const target = eye.map((x, i) => x + d[i] * 1000);
      look.target.set(target);
      world.update(1 / 60);
      const face = carried('Head', [0, 0, 1]);
      assert.ok(dot(face, d) / len(face) / len(d) > Math.cos(0.01), `face off by ${Math.acos(dot(face, d) / len(face) / len(d))} rad`);
    }
  });

  test(`${c.name}: a spring chain rests on the animated pose, and each segment points at its particle`, () => {
    const still = rig(c);
    const before = ['Hair1', 'Hair2'].map(still.at);
    still.world.addSpringChain(still.inst, { joints: ['Hair0', 'Hair1', 'Hair2'], stiffness: 60, damping: 6, gravity: [0, 0, 0] });
    for (let i = 0; i < 120; i++) still.world.update(1 / 60);
    ['Hair1', 'Hair2'].forEach((n, i) => assert.ok(len(sub(still.at(n), before[i])) < 1e-4, `${n} moved by ${len(sub(still.at(n), before[i]))}`));

    const { world, inst, at, carried } = rig(c), offset = [0.05, 0, -0.3];
    const chain = world.addSpringChain(inst, {
      joints: ['Hair0', 'Hair1', 'Hair2'], stiffness: 60, damping: 6, gravity: [6, -9.81, 3], colliders: [{ joint: 'Head', radius: 0.01, offset }],
    });
    for (let i = 0; i < 400; i++) world.update(1 / 60);
    // The instance stands at the origin, so particles are in model space.
    ['Hair1', 'Hair2'].forEach((n, i) => {
      const particle = [...chain.pos.subarray(i * 3, i * 3 + 3)];
      assert.ok(len(sub(at(n), particle)) < 2e-3, `${n} is ${len(sub(at(n), particle))} from its particle`);
    });
    const sphere = at('Head').map((x, i) => x + carried('Head', offset)[i]);
    assert.ok(len(sub([...chain.colliderWorld.subarray(0, 3)], sphere)) < 1e-5, 'the collider keeps to its side of the head');
  });

}
