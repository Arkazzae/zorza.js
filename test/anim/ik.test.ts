import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createPose, restPose } from '../../src/anim/pose.ts';
import { computeModel } from '../../src/anim/skinning.ts';
import { createTwoBoneIK, solveTwoBoneIK } from '../../src/anim/ik.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { aa, humanoid40, skeletonData } from './fixtures.ts';

const skel = createSkeleton(skeletonData(humanoid40()));
const n = skel.jointCount;
const IDENTITY = Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1);

function pos(model: Float64Array, j: number): number[] {
  return [model[j * 12 + 3], model[j * 12 + 7], model[j * 12 + 11]];
}
const sub = (a: number[], b: number[]): number[] => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a: number[]): number => Math.hypot(a[0], a[1], a[2]);
const dot = (a: number[], b: number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function setup(bend: number): { pose: ReturnType<typeof createPose>; model: Float64Array } {
  const pose = createPose(n);
  restPose(pose, skel);
  // Optionally start with a bent elbow (the rest arm is straight: the degenerate case).
  pose.r.set(aa(0, 1, 0, bend), skel.index.get('Forearm.L')! * 4);
  const model = new Float64Array(12 * n);
  computeModel(skel, pose, model);
  return { pose, model };
}

test('reachable targets are reached exactly, bone lengths kept, elbow on the pole side', () => {
  const ik = createTwoBoneIK(skel, { root: 'UpperArm.L', mid: 'Forearm.L', end: 'Hand.L' });
  const rng = createRng(4);
  const L1 = 0.28, L2 = 0.25;
  for (let trial = 0; trial < 400; trial++) {
    const { pose, model } = setup(trial % 2 === 0 ? 0 : rng() * 2);
    const s = pos(model, ik.root);
    const d = [rng() - 0.5, rng() - 0.5, rng() - 0.5], dl = len(d);
    const r = Math.abs(L1 - L2) + 0.02 + rng() * (L1 + L2 - Math.abs(L1 - L2) - 0.04);
    const target = s.map((v, i) => v + (d[i] / dl) * r);
    ik.target.set(target);
    const pole = [s[0] + rng() - 0.5, s[1] - 0.5, s[2] - 0.5];
    ik.pole.set(pole);
    solveTwoBoneIK(skel, pose, model, ik, IDENTITY);
    const h = pos(model, ik.end), e = pos(model, ik.mid);
    assert.ok(len(sub(h, target)) < 2e-5, `trial ${trial}: hand ${len(sub(h, target))} from target`);
    assert.ok(Math.abs(len(sub(e, s)) - L1) < 1e-5 && Math.abs(len(sub(h, e)) - L2) < 1e-5, 'bone lengths');
    // A full recompute from the edited local pose agrees with the solver's refreshed matrices.
    const check = new Float64Array(12 * n);
    computeModel(skel, pose, check);
    assert.ok(len(sub(pos(check, ik.end), h)) < 1e-5, 'local pose consistent');
    const axis = sub(target, s), al = len(axis);
    const perp = (v: number[]): number[] => { const k = dot(v, axis) / (al * al); return v.map((x, i) => x - axis[i] * k); };
    const pe = perp(sub(e, s)), pp = perp(sub(pole, s));
    if (len(pe) > 1e-3 && len(pp) > 1e-3) assert.ok(dot(pe, pp) > 0, `trial ${trial}: elbow away from the pole`);
  }
});

test('unreachable targets straighten the limb towards them without NaNs; degenerate targets stay finite', () => {
  const ik = createTwoBoneIK(skel, { root: 'UpperArm.L', mid: 'Forearm.L', end: 'Hand.L', maxReach: 0.999 });
  for (const [target, bend] of [[[3, 2, 1], 0], [[-2, 1.5, 0.3], 1], [[0.2, 10, 0], 0.5]] as const) {
    const { pose, model } = setup(bend);
    const s = pos(model, ik.root);
    ik.target.set(target);
    ik.pole.set([NaN, NaN, NaN]);
    solveTwoBoneIK(skel, pose, model, ik, IDENTITY);
    const h = pos(model, ik.end);
    assert.ok(h.every(Number.isFinite), 'finite');
    const toT = sub(target as unknown as number[], s), toH = sub(h, s);
    assert.ok(Math.abs(len(toH) - 0.999 * 0.53) < 1e-5, `reach ${len(toH)}`);
    assert.ok(Math.acos(Math.min(1, dot(toT, toH) / (len(toT) * len(toH)))) < 1e-4, 'points at the target');
  }
  // Target on the shoulder, and on the shoulder with a pole on the arm line.
  for (const pole of [[NaN, NaN, NaN], [1, 1.4, 0]]) {
    const { pose, model } = setup(0);
    ik.target.set(pos(model, ik.root));
    ik.pole.set(pole);
    solveTwoBoneIK(skel, pose, model, ik, IDENTITY);
    assert.ok([...pose.r].every(Number.isFinite) && [...model].every(Number.isFinite), 'finite');
  }
});

test('weight blends with the animated pose; world-space targets use the instance transform', () => {
  const ik = createTwoBoneIK(skel, { root: 'UpperArm.L', mid: 'Forearm.L', end: 'Hand.L' });
  const { pose, model } = setup(0.5);
  const before = Float32Array.from(pose.r);
  ik.weight = 0;
  ik.target.set([0.2, 1.2, 0.3]);
  solveTwoBoneIK(skel, pose, model, ik, IDENTITY);
  assert.deepEqual([...pose.r], [...before], 'weight 0 leaves the pose');
  ik.weight = 1;
  // Instance at (5, 0, −2), turned 90° about Y, scale 1.2: aim at a world point and check in world space.
  const q = aa(0, 1, 0, Math.PI / 2), world = Float32Array.of(5, 0, -2, 1.2, q[0], q[1], q[2], q[3]);
  const target = [5.3, 1.5, -2.1];
  ik.target.set(target);
  solveTwoBoneIK(skel, pose, model, ik, world);
  const h = pos(model, ik.end);
  // model → world: p + s · R · m (R = 90° about Y: (x, y, z) → (z, y, −x))
  const hw = [5 + 1.2 * h[2], 1.2 * h[1], -2 - 1.2 * h[0]];
  assert.ok(len(sub(hw, target)) < 3e-5, `world hand ${hw} vs ${target}`);
});

// Two equal bones (0.25) on dyadic offsets: folded by a 180° middle rotation about Y (components exactly 0 and 1)
// every model-space sum is exact in float64, so the end joint lands exactly on the root joint.
const foldSkel = createSkeleton(skeletonData({
  names: ['Root', 'Mid', 'End'], parents: [-1, 0, 1], offsets: [[0.5, 1, -0.25], [0.25, 0, 0], [0.25, 0, 0]],
}));
const foldIK = (): ReturnType<typeof createTwoBoneIK> => createTwoBoneIK(foldSkel, { root: 'Root', mid: 'Mid', end: 'End' });

/** A limb folded to `gap` radians short of the full 180° (0: exactly folded). */
function foldedLimb(gap: number): { pose: ReturnType<typeof createPose>; model: Float64Array } {
  const pose = createPose(3);
  restPose(pose, foldSkel);
  pose.r.set(gap === 0 ? [0, 1, 0, 0] : aa(0, 1, 0, Math.PI - gap), 4);
  const model = new Float64Array(12 * 3);
  computeModel(foldSkel, pose, model);
  return { pose, model };
}

/** Random reachable target and pole around the root joint `s`. */
function foldTrial(rng: () => number, s: number[]): { target: number[]; pole: number[] } {
  const d = [rng() - 0.5, rng() - 0.5, rng() - 0.5], dl = len(d), r = 0.05 + rng() * 0.4;
  return { target: s.map((v, i) => v + (d[i] / dl) * r), pole: s.map((v) => v + rng() - 0.5) };
}

function checkSolved(pose: ReturnType<typeof createPose>, model: Float64Array, target: number[], label: string): void {
  assert.ok([...pose.r].every((x) => !Number.isNaN(x)), `${label}: NaN in pose.r`);
  const s = pos(model, 0), e = pos(model, 1), h = pos(model, 2);
  assert.ok(len(sub(h, target)) < 2e-5, `${label}: end ${len(sub(h, target))} from target`);
  assert.ok(Math.abs(len(sub(e, s)) - 0.25) < 1e-5 && Math.abs(len(sub(h, e)) - 0.25) < 1e-5, `${label}: bone lengths`);
  const check = new Float64Array(12 * 3);
  computeModel(foldSkel, pose, check);
  assert.ok(len(sub(pos(check, 2), h)) < 1e-5, `${label}: local pose consistent`);
}

test('a completely folded limb with a pole is solved: no NaN, target reached, middle joint on the pole side', () => {
  const ik = foldIK();
  const rng = createRng(21);
  for (let trial = 0; trial < 200; trial++) {
    const { pose, model } = foldedLimb(0);
    assert.deepEqual(pos(model, 2), pos(model, 0), 'folded start: end exactly on the root');
    const s = pos(model, 0), { target, pole } = foldTrial(rng, s);
    ik.target.set(target);
    ik.pole.set(pole);
    solveTwoBoneIK(foldSkel, pose, model, ik, IDENTITY);
    checkSolved(pose, model, target, `trial ${trial}`);
    const axis = sub(target, s), al = len(axis);
    const perp = (v: number[]): number[] => { const k = dot(v, axis) / (al * al); return v.map((x, i) => x - axis[i] * k); };
    const pe = perp(sub(pos(model, 1), s)), pp = perp(sub(pole, s));
    if (len(pe) > 1e-3 && len(pp) > 1e-3) assert.ok(dot(pe, pp) > 0, `trial ${trial}: middle joint away from the pole`);
  }
});

test('a completely folded limb without a pole is solved: no NaN, target reached', () => {
  const ik = foldIK();
  const rng = createRng(22);
  for (let trial = 0; trial < 200; trial++) {
    const { pose, model } = foldedLimb(0);
    assert.deepEqual(pos(model, 2), pos(model, 0), 'folded start: end exactly on the root');
    const { target } = foldTrial(rng, pos(model, 0));
    ik.target.set(target);
    ik.pole.set([NaN, NaN, NaN]);
    solveTwoBoneIK(foldSkel, pose, model, ik, IDENTITY);
    checkSolved(pose, model, target, `trial ${trial}`);
  }
});

test('a limb folded to 1e-7 of exact ends where the exactly folded limb does', () => {
  const ik = foldIK();
  const rng = createRng(23);
  for (let trial = 0; trial < 100; trial++) {
    const exact = foldedLimb(0), near = foldedLimb(4e-7);
    // A gap of 4e-7 rad puts the end about 1e-7 from the root (0.25 · 4e-7), well above the folded threshold.
    const gap = len(sub(pos(near.model, 2), pos(near.model, 0)));
    assert.ok(gap > 5e-8 && gap < 2e-7, `near-folded gap ${gap}`);
    const { target, pole } = foldTrial(rng, pos(exact.model, 0));
    ik.target.set(target);
    ik.pole.set(pole);
    solveTwoBoneIK(foldSkel, exact.pose, exact.model, ik, IDENTITY);
    solveTwoBoneIK(foldSkel, near.pose, near.model, ik, IDENTITY);
    checkSolved(near.pose, near.model, target, `near trial ${trial}`);
    // The solved joints depend only on target and pole (the root swing absorbs the start); the two starts differ by
    // 1e-7 in the end position, so the joints must agree to far less than the 2e-5 reach tolerance.
    for (let j = 0; j < 3; j++) {
      const dj = len(sub(pos(exact.model, j), pos(near.model, j)));
      assert.ok(dj < 1e-5, `trial ${trial}: joint ${j} differs by ${dj}`);
    }
  }
});

test('partial IK blends the requested end rotation in local space along the short arc', () => {
  const ik = createTwoBoneIK(skel, { root: 'UpperArm.L', mid: 'Forearm.L', end: 'Hand.L' });
  ik.target.set([0.2, 1.2, 0.3]);
  ik.endRotation.set(aa(0, 0, 1, 2.4));
  const o = 4 * ik.end;
  const solve = (weight: number) => {
    const { pose, model } = setup(0.5);
    pose.r.set(aa(1, 0, 0, -0.6), o);
    computeModel(skel, pose, model);
    ik.weight = weight;
    solveTwoBoneIK(skel, pose, model, ik, IDENTITY);
    const check = new Float64Array(12 * n);
    computeModel(skel, pose, check);
    assert.deepEqual(model.slice(ik.end * 12, ik.end * 12 + 12), check.slice(ik.end * 12, ik.end * 12 + 12));
    return pose.r.slice(o, o + 4);
  };
  const start = solve(0), full = solve(1);
  const sign = start.reduce((d, x, i) => d + x * full[i], 0) < 0 ? -1 : 1;
  for (const weight of [0.01, 0.5, 0.99]) {
    const expected = Array.from(start, (x, i) => x * (1 - weight) + sign * full[i] * weight);
    const norm = Math.hypot(...expected), actual = solve(weight);
    expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v / norm) < 1e-6, 'weight ' + weight));
  }
});
