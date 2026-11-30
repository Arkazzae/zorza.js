import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accumulatePose, additiveDelta, applyAdditive, blendPose, copyPose, createPose, normalizePose, poseDistance, type Pose,
} from '../../src/anim/pose.ts';
import { createMask, createSkeleton } from '../../src/anim/skeleton.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { aa, angle, close } from './fixtures.ts';

const N = 12;

function randomPose(seed: number): Pose {
  const rng = createRng(seed), p = createPose(N);
  for (let j = 0; j < N; j++) {
    for (let a = 0; a < 3; a++) { p.t[j * 3 + a] = rng() * 2 - 1; p.s[j * 3 + a] = 0.5 + rng(); }
    const q = aa(rng() - 0.5, rng() - 0.5, rng() - 0.5, rng() * 6 - 3);
    // Random sign: blending must not depend on the hemisphere a key was stored in.
    const s = rng() < 0.5 ? -1 : 1;
    for (let a = 0; a < 4; a++) p.r[j * 4 + a] = q[a] * s;
  }
  return p;
}

function samePose(a: Pose, b: Pose, eps: number, msg = ''): void {
  for (let i = 0; i < a.t.length; i++) close(a.t[i], b.t[i], eps, `${msg} t[${i}]`);
  for (let i = 0; i < a.s.length; i++) close(a.s[i], b.s[i], eps, `${msg} s[${i}]`);
  for (let j = 0; j < a.jointCount; j++) assert.ok(angle(a.r, j * 4, b.r, j * 4) < eps * 10, `${msg} r${j} ${angle(a.r, j * 4, b.r, j * 4)}`);
}

test('blending a pose with itself, or with weight 0 / 1, gives the inputs back', () => {
  const a = randomPose(1), b = randomPose(2), out = createPose(N);
  for (const w of [0, 0.3, 1]) { blendPose(out, a, a, w, null); samePose(out, a, 1e-6, `self w=${w}`); }
  blendPose(out, a, b, 0, null); samePose(out, a, 1e-6, 'w=0');
  blendPose(out, a, b, 1, null); samePose(out, b, 1e-6, 'w=1');
});

test('blend weights follow the shortest arc and stay unit length', () => {
  const a = createPose(1), b = createPose(1), out = createPose(1);
  a.r.set(aa(0, 1, 0, 0.2));
  b.r.set(aa(0, 1, 0, 1.4).map((v) => -v)); // other hemisphere
  blendPose(out, a, b, 0.5, null);
  // nlerp of two rotations about one axis stays on the axis, half-way by symmetry.
  assert.ok(angle(out.r, 0, aa(0, 1, 0, 0.8), 0) < 1e-6);
  close(Math.hypot(out.r[0], out.r[1], out.r[2], out.r[3]), 1, 1e-6);
});

test('masks: an empty mask changes nothing, a full mask equals the unmasked blend, a partial mask scales per joint', () => {
  const skel = createSkeleton({
    names: Array.from({ length: N }, (_, i) => `j${i}`), parents: Array.from({ length: N }, (_, i) => (i === 0 ? -1 : i < 6 ? i - 1 : 1)),
    restTranslation: new Array(N * 3).fill(0), restRotation: Array.from({ length: N * 4 }, (_, i) => (i % 4 === 3 ? 1 : 0)), restScale: new Array(N * 3).fill(1),
  });
  const a = randomPose(3), b = randomPose(4), out = createPose(N), ref = createPose(N);
  blendPose(out, a, b, 0.7, createMask(skel, []));
  samePose(out, a, 1e-6, 'none');
  blendPose(out, a, b, 0.7, createMask(skel, ['j0']));
  blendPose(ref, a, b, 0.7, null);
  samePose(out, ref, 1e-6, 'all');
  // Upper body from j2: j2–j5 follow b at full weight, j1 half, the rest stay a.
  const mask = createMask(skel, [{ joint: 'j2' }, { joint: 'j1', weight: 0.5, subtree: false }]);
  assert.deepEqual([...mask.subarray(0, 6)], [0, 0.5, 1, 1, 1, 1]);
  blendPose(out, a, b, 1, mask);
  for (let j = 0; j < N; j++) {
    const expect = mask[j] === 1 ? b : mask[j] === 0 ? a : null;
    if (expect) for (let k = 0; k < 3; k++) close(out.t[j * 3 + k], expect.t[j * 3 + k], 1e-6, `j${j}`);
  }
  close(out.t[3], (a.t[3] + b.t[3]) / 2, 1e-6, 'half');
  // A joint list touches only the listed joints.
  copyPose(out, a);
  blendPose(out, out, b, 1, null, Uint16Array.of(3, 7));
  for (let j = 0; j < N; j++) close(out.t[j * 3], (j === 3 || j === 7 ? b : a).t[j * 3], 1e-6, `list j${j}`);
});

/** A base pose rotated per joint by up to ±0.6 rad, each rotation stored with a random sign. */
function nearPose(base: Pose, seed: number): Pose {
  const rng = createRng(seed), p = createPose(N);
  copyPose(p, base);
  for (let j = 0; j < N; j++) {
    const d = aa(rng() - 0.5, rng() - 0.5, rng() - 0.5, rng() * 1.2 - 0.6), o = j * 4, r = base.r;
    const x = d[3] * r[o] + d[0] * r[o + 3] + d[1] * r[o + 2] - d[2] * r[o + 1];
    const y = d[3] * r[o + 1] - d[0] * r[o + 2] + d[1] * r[o + 3] + d[2] * r[o];
    const z = d[3] * r[o + 2] + d[0] * r[o + 1] - d[1] * r[o] + d[2] * r[o + 3];
    const w = d[3] * r[o + 3] - d[0] * r[o] - d[1] * r[o + 1] - d[2] * r[o + 2];
    const sg = rng() < 0.5 ? -1 : 1;
    p.r[o] = x * sg; p.r[o + 1] = y * sg; p.r[o + 2] = z * sg; p.r[o + 3] = w * sg;
    for (let a = 0; a < 3; a++) p.t[j * 3 + a] += rng() - 0.5;
  }
  return p;
}

test('accumulating N poses equals the normalised weighted sum', () => {
  const base = randomPose(5);
  const poses = [nearPose(base, 6), nearPose(base, 7), nearPose(base, 8)], w = [0.5, 0.3, 0.2];
  const acc = createPose(N);
  copyPose(acc, poses[0]);
  let W = w[0];
  for (let k = 1; k < 3; k++) { accumulatePose(acc, poses[k], w[k] / (W + w[k])); W += w[k]; }
  normalizePose(acc);
  for (let j = 0; j < N; j++) {
    for (let a = 0; a < 3; a++) close(acc.t[j * 3 + a], poses.reduce((s, p, k) => s + w[k] * p.t[j * 3 + a], 0), 1e-6, 't');
    const ref = [0, 0, 0, 0];
    poses.forEach((p, k) => {
      const sg = p.r[j * 4] * poses[0].r[j * 4] + p.r[j * 4 + 1] * poses[0].r[j * 4 + 1] + p.r[j * 4 + 2] * poses[0].r[j * 4 + 2] + p.r[j * 4 + 3] * poses[0].r[j * 4 + 3] < 0 ? -1 : 1;
      for (let a = 0; a < 4; a++) ref[a] += w[k] * sg * p.r[j * 4 + a];
    });
    const l = Math.hypot(...ref);
    assert.ok(angle(acc.r, j * 4, ref.map((v) => v / l), 0) < 1e-5, `r${j}`);
  }
});

test('additive: zero delta and zero weight leave the base unchanged; delta(pose, ref) applied to ref gives pose back', () => {
  const base = randomPose(8), pose = randomPose(9), ref = randomPose(10), delta = createPose(N), out = createPose(N);
  additiveDelta(delta, ref, ref);
  for (let j = 0; j < N; j++) {
    for (let a = 0; a < 3; a++) { close(delta.t[j * 3 + a], 0, 1e-7, 'Δt'); close(delta.s[j * 3 + a], 1, 1e-6, 'Δs'); }
    assert.ok(angle(delta.r, j * 4, [0, 0, 0, 1], 0) < 1e-5, 'Δr');
  }
  applyAdditive(out, base, delta, 1, null);
  samePose(out, base, 1e-5, 'zero delta');
  additiveDelta(delta, pose, ref);
  applyAdditive(out, base, delta, 0, null);
  samePose(out, base, 1e-7, 'zero weight');
  applyAdditive(out, ref, delta, 1, null);
  samePose(out, pose, 1e-5, 'round trip');
  // Half weight: half the rotation angle of the delta.
  const one = createPose(1), r1 = createPose(1), d1 = createPose(1), half = createPose(1);
  r1.r.set(aa(1, 0, 0, 0.3)); one.r.set(aa(1, 0, 0, 1.1));
  additiveDelta(d1, one, r1);
  applyAdditive(half, r1, d1, 0.5, null);
  assert.ok(angle(half.r, 0, aa(1, 0, 0, 0.7), 0) < 1e-6);
  assert.ok(poseDistance(one, one) === 0);
});
