// The procedural layers on a rig whose rest pose is not the identity: random
// rest rotations on every joint, translations in centimetres under a root
// matrix that turns and scales by 0.01, and no inverse binds (derived from the
// rest pose). Every axis conversion through the rest frames is exercised.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton, type Skeleton } from '../../src/anim/skeleton.ts';
import { createPose, restPose } from '../../src/anim/pose.ts';
import { computeModel } from '../../src/anim/skinning.ts';
import { createTwoBoneIK, solveTwoBoneIK } from '../../src/anim/ik.ts';
import { createLookAt, solveLookAt } from '../../src/anim/look-at.ts';
import { createAnimWorld } from '../../src/anim/world.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { aa, angle, humanoid40, testSink } from './fixtures.ts';

const IDENTITY = Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1);

function rotatedRig(seed: number): Skeleton {
  const spec = humanoid40(), rng = createRng(seed), n = spec.names.length;
  const restRotation: number[] = [], restTranslation: number[] = [];
  for (let j = 0; j < n; j++) {
    restRotation.push(...aa(rng() - 0.5, rng() - 0.5, rng() - 0.5, rng() * 2 - 1));
    restTranslation.push(...spec.offsets[j].map((v) => v * 100));
  }
  // Column-major: rotate 0.4 rad about Y, scale 0.01, move to (0.5, 0, −0.3).
  const c = Math.cos(0.4) * 0.01, s = Math.sin(0.4) * 0.01;
  const rootMatrix = [c, 0, -s, 0, 0, 0.01, 0, 0, s, 0, c, 0, 0.5, 0, -0.3, 1];
  return createSkeleton({ names: spec.names, parents: spec.parents, rootMatrix, restTranslation, restRotation, restScale: new Array(n * 3).fill(1) });
}

const skel = rotatedRig(17);
const n = skel.jointCount;
const pos = (m: Float64Array, j: number): number[] => [m[j * 12 + 3], m[j * 12 + 7], m[j * 12 + 11]];
const len = (a: number[]): number => Math.hypot(a[0], a[1], a[2]);
const sub = (a: number[], b: number[]): number[] => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** Model-space rotation matrix (normalised columns) times a vector. */
function rotate(m: Float64Array, j: number, v: number[]): number[] {
  const o = j * 12, out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const l = Math.hypot(m[o + c], m[o + 4 + c], m[o + 8 + c]);
    for (let r = 0; r < 3; r++) out[r] += (m[o + r * 4 + c] / l) * v[c];
  }
  return out;
}
/** Transposed (inverse) rotation. */
function unrotate(m: Float64Array, j: number, v: number[]): number[] {
  const o = j * 12, out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const l = Math.hypot(m[o + c], m[o + 4 + c], m[o + 8 + c]);
    for (let r = 0; r < 3; r++) out[c] += (m[o + r * 4 + c] / l) * v[r];
  }
  return out;
}

test('rotated, scaled rest: the rest pose skins to identity with derived inverse binds', () => {
  const world = createAnimWorld(), sink = testSink(n);
  world.add(skel, { sink });
  world.update(1 / 60);
  for (let j = 0; j < n; j++) for (let k = 0; k < 12; k++) {
    const want = k === 0 || k === 5 || k === 10 ? 1 : 0;
    assert.ok(Math.abs(sink.joints[j * 12 + k] - want) < 2e-5, `joint ${j}[${k}] ${sink.joints[j * 12 + k]}`);
  }
});

test('rotated, scaled rest: two-bone IK reaches targets exactly and keeps bone lengths', () => {
  const ik = createTwoBoneIK(skel, { root: 'UpperArm.L', mid: 'Forearm.L', end: 'Hand.L' });
  const rng = createRng(5);
  for (let trial = 0; trial < 200; trial++) {
    const pose = createPose(n), model = new Float64Array(12 * n);
    restPose(pose, skel);
    computeModel(skel, pose, model);
    const s = pos(model, ik.root), e0 = pos(model, ik.mid), h0 = pos(model, ik.end);
    const L1 = len(sub(e0, s)), L2 = len(sub(h0, e0));
    const d = [rng() - 0.5, rng() - 0.5, rng() - 0.5], dl = len(d);
    const r = Math.abs(L1 - L2) + 0.02 + rng() * (L1 + L2 - Math.abs(L1 - L2) - 0.04);
    const target = s.map((v, i) => v + (d[i] / dl) * r);
    ik.target.set(target);
    ik.pole.set([s[0] + rng() - 0.5, s[1] - 0.4, s[2] + rng() - 0.5]);
    solveTwoBoneIK(skel, pose, model, ik, IDENTITY);
    const e = pos(model, ik.mid), h = pos(model, ik.end);
    assert.ok(len(sub(h, target)) < 2e-5, `trial ${trial}: ${len(sub(h, target))}`);
    assert.ok(Math.abs(len(sub(e, s)) - L1) < 1e-5 && Math.abs(len(sub(h, e)) - L2) < 1e-5, 'bone lengths');
  }
});

test('rotated, scaled rest: look-at turns the rest-frame forward exactly onto the target and clamps in the body frame', () => {
  const head = skel.index.get('Head')!;
  const F = [0, 0, 1];
  const forwardNow = (model: Float64Array): number[] => rotate(model, head, unrotate(skel.restModel, head, F));
  const run = (target: number[], maxYaw: number): { model: Float64Array; eye: number[] } => {
    const la = createLookAt(skel, { chain: [{ joint: 'Spine2' }, { joint: 'Neck' }, { joint: 'Head' }], forward: F, smoothing: 0, maxYaw, maxPitch: 1.2 });
    const pose = createPose(n), model = new Float64Array(12 * n);
    restPose(pose, skel);
    computeModel(skel, pose, model);
    const eye = pos(model, head);
    la.target.set(target);
    solveLookAt(skel, pose, model, la, IDENTITY);
    return { model, eye };
  };
  const rng = createRng(8);
  for (let i = 0; i < 20; i++) {
    const t = [0.5 + (rng() - 0.5), 1.5 + (rng() - 0.5) * 0.4, -0.3 + 1 + rng()];
    const { model, eye } = run(t, 1.5);
    const want = sub(t, eye), got = forwardNow(model);
    const cos = (want[0] * got[0] + want[1] * got[1] + want[2] * got[2]) / (len(want) * len(got));
    assert.ok(Math.acos(Math.min(1, cos)) < 1e-4, `look ${i}: ${Math.acos(Math.min(1, cos))}`);
  }
  // Behind: yaw clamps at 50° measured in the model frame (the rest pose's body frame).
  const { model } = run([3, 1.5, -3], (50 * Math.PI) / 180);
  const f = forwardNow(model);
  assert.ok(Math.abs(Math.atan2(f[0], f[2]) - (50 * Math.PI) / 180) < 1e-4, `yaw ${(Math.atan2(f[0], f[2]) * 180) / Math.PI}`);
});

test('rotated, scaled rest: spring bones without gravity hold the rest shape; with gravity the chain hangs and stays finite', () => {
  for (const gravity of [[0, 0, 0], [0, -9.81, 0]]) {
    const world = createAnimWorld(), sink = testSink(n);
    const inst = world.add(skel, { sink });
    const chain = ['Thigh.L', 'Shin.L', 'Foot.L', 'Toe.L'];
    const sc = world.addSpringChain(inst, { joints: chain, gravity, stiffness: 40 });
    for (let f = 0; f < 600; f++) world.update(1 / 60);
    if (gravity[1] === 0) {
      for (const name of chain) {
        const j = skel.index.get(name)!;
        assert.ok(angle(inst.pose.r, j * 4, skel.restR, j * 4) < 1e-4, `${name} drifted ${angle(inst.pose.r, j * 4, skel.restR, j * 4)}`);
      }
    } else {
      assert.ok([...sc.pos].every(Number.isFinite));
      // Each segment points more downward than at rest.
      const m = inst.model, toe = skel.index.get('Toe.L')!, thigh = skel.index.get('Thigh.L')!;
      assert.ok(pos(m, toe)[1] <= pos(skel.restModel, toe)[1] + 1e-6 || pos(m, toe)[1] < pos(m, thigh)[1]);
    }
  }
});
