import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createPose, restPose } from '../../src/anim/pose.ts';
import { computeModel } from '../../src/anim/skinning.ts';
import { createLookAt, solveLookAt, type LookAt } from '../../src/anim/look-at.ts';
import { humanoid40, skeletonData } from './fixtures.ts';

const skel = createSkeleton(skeletonData(humanoid40()));
const n = skel.jointCount;
const IDENTITY = Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1);
const head = skel.index.get('Head')!;
const DEG = Math.PI / 180;

function headForward(model: Float64Array): number[] {
  // Rest rotations are identity, so the head's model +Z column is its forward.
  const o = head * 12, f = [model[o + 2], model[o + 6], model[o + 10]], l = Math.hypot(...f);
  return f.map((v) => v / l);
}
function eye(model: Float64Array): number[] {
  return [model[head * 12 + 3], model[head * 12 + 7], model[head * 12 + 11]];
}
const angleBetween = (a: number[], b: number[]): number => {
  const la = Math.hypot(...a), lb = Math.hypot(...b);
  return Math.acos(Math.min(1, Math.max(-1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb))));
};

function solveOnce(la: LookAt, target: number[], dt = 1 / 60): { model: Float64Array; before: number[]; pose: ReturnType<typeof createPose> } {
  const pose = createPose(n);
  restPose(pose, skel);
  const model = new Float64Array(12 * n);
  computeModel(skel, pose, model);
  const before = eye(model);
  la.target.set(target);
  la.dt = dt;
  solveLookAt(skel, pose, model, la, IDENTITY);
  return { model, before, pose };
}

const chain = [{ joint: 'Spine2', weight: 0.2 }, { joint: 'Neck', weight: 0.3 }, { joint: 'Head', weight: 0.5 }];

test('within the limits the tip faces the target exactly, and every chain joint takes a share', () => {
  for (const target of [[0.5, 1.7, 1], [-0.8, 1.3, 0.9], [0.1, 1.9, 0.6]]) {
    const la = createLookAt(skel, { chain, smoothing: 0, maxYaw: 80 * DEG, maxPitch: 60 * DEG });
    const { model, before, pose } = solveOnce(la, target);
    const want = target.map((v, i) => v - before[i]);
    assert.ok(angleBetween(headForward(model), want) < 1e-4, `forward misses by ${angleBetween(headForward(model), want)}`);
    for (const c of chain) {
      const j = skel.index.get(c.joint)!;
      assert.ok(1 - Math.abs(pose.r[j * 4 + 3]) > 1e-6, `${c.joint} did not rotate`);
    }
    // The chain moved the head pivot only a little: still close to the target from where it ends up.
    assert.ok(angleBetween(headForward(model), target.map((v, i) => v - eye(model)[i])) < 3 * DEG);
  }
});

test('yaw and pitch are clamped in the body frame', () => {
  const la = createLookAt(skel, { chain, smoothing: 0, maxYaw: 70 * DEG, maxPitch: 40 * DEG });
  // Behind and to the left: yaw clamps at +70° (towards +X), level.
  let { model } = solveOnce(la, [3, 1.65, -2]);
  let f = headForward(model);
  assert.ok(Math.abs(Math.atan2(f[0], f[2]) - 70 * DEG) < 1e-4, `yaw ${Math.atan2(f[0], f[2]) / DEG}`);
  // Straight up: pitch clamps at 40°.
  la.dir.fill(NaN);
  ({ model } = solveOnce(la, [0, 10, 0.01]));
  f = headForward(model);
  assert.ok(Math.abs(Math.asin(f[1]) - 40 * DEG) < 1e-4, `pitch ${Math.asin(f[1]) / DEG}`);
});

test('smoothing approaches the direction monotonically; a target at the eye changes nothing', () => {
  const la = createLookAt(skel, { chain, smoothing: 10 });
  const pose = createPose(n), model = new Float64Array(12 * n);
  const target = [0.7, 1.4, 0.8];
  let last = Infinity;
  for (let frame = 0; frame < 180; frame++) {
    restPose(pose, skel);
    computeModel(skel, pose, model);
    if (frame === 0) { la.target.set([0, 1.65, 1]); solveLookAt(skel, pose, model, la, IDENTITY); continue; }
    const e = eye(model);
    la.target.set(target);
    solveLookAt(skel, pose, model, la, IDENTITY);
    const a = angleBetween(headForward(model), target.map((v, i) => v - e[i]));
    assert.ok(a <= last + 1e-6, `frame ${frame}: ${a} > ${last}`);
    last = a;
  }
  assert.ok(last < 1e-3, `converged to ${last}`);
  const at = createLookAt(skel, { chain, smoothing: 0 });
  restPose(pose, skel);
  computeModel(skel, pose, model);
  const before = Float32Array.from(pose.r);
  at.target.set(eye(model));
  solveLookAt(skel, pose, model, at, IDENTITY);
  assert.deepEqual([...pose.r], [...before]);
});
