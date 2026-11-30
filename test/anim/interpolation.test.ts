import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip, createCursors, decodeKey, sampleClip, sampleJointChannel, PATH_ROTATION } from '../../src/anim/clip.ts';
import { createPose } from '../../src/anim/pose.ts';
import { dequantizeQuat48, quantizeQuat48 } from '../../src/asset/pack-format.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import type { ClipData } from '../../src/asset/pack-reader.ts';
import { aa, angle, close, sampledClip } from './fixtures.ts';

const skel = createSkeleton({
  names: ['a', 'b'], parents: [-1, 0],
  restTranslation: [0, 0, 0, 0, 1, 0], restRotation: [0, 0, 0, 1, 0, 0, 0, 1], restScale: [1, 1, 1, 1, 1, 1],
});

test('linear translation and slerp rotation match analytic values between keys', () => {
  const axis = [0.3, -0.8, 0.52];
  const clip = createClip(skel, sampledClip('c', 1, 1, [
    { joint: 1, path: 0, value: (t) => [2 * t, 4 * t, -6 * t] },
    { joint: 0, path: 1, value: (t) => aa(0, 1, 0, (t * Math.PI) / 2) },
    // 170° between two keys: slerp keeps the axis and moves the angle linearly.
    { joint: 1, path: 1, value: (t) => aa(axis[0], axis[1], axis[2], (t * 170 * Math.PI) / 180) },
  ]));
  const pose = createPose(2), cur = createCursors(clip);
  for (const t of [0, 0.1, 0.25, 0.5, 0.73, 0.9, 1]) {
    sampleClip(clip, cur, t, pose, null);
    close(pose.t[3], 2 * t, 1e-6, 'tx'); close(pose.t[4], 4 * t, 1e-6, 'ty'); close(pose.t[5], -6 * t, 1e-6, 'tz');
    assert.ok(angle(pose.r, 0, aa(0, 1, 0, (t * Math.PI) / 2), 0) < 2e-6, `90° slerp at ${t}`);
    assert.ok(angle(pose.r, 4, aa(axis[0], axis[1], axis[2], (t * 170 * Math.PI) / 180), 0) < 2e-6, `170° slerp at ${t}`);
  }
});

test('rotation keys stored in opposite hemispheres interpolate along the short arc and stay unit', () => {
  const q = aa(0, 0, 1, Math.PI / 2);
  const clip = createClip(skel, sampledClip('c', 1, 1, [
    { joint: 0, path: 1, value: (t) => (t < 0.5 ? [0, 0, 0, 1] : q.map((v) => -v)) },
  ]));
  const pose = createPose(2);
  for (const t of [0.25, 0.5, 0.75]) {
    sampleClip(clip, createCursors(clip), t, pose, null);
    assert.ok(angle(pose.r, 0, aa(0, 0, 1, (t * Math.PI) / 2), 0) < 2e-6, `took the long way at ${t}`);
    close(Math.hypot(pose.r[0], pose.r[1], pose.r[2], pose.r[3]), 1, 1e-6, 'unit');
  }
});

test('step channels hold the previous key until the next key time', () => {
  const clip = createClip(skel, sampledClip('c', 1, 2, [{ joint: 1, path: 0, interp: 0, value: (t) => [1 + 2 * t, 0, 0] }]));
  const pose = createPose(2), cur = createCursors(clip);
  const expect: [number, number][] = [[0, 1], [0.2, 1], [0.49, 1], [0.5, 2], [0.99, 2], [1, 3], [3, 3], [-1, 1]];
  for (const [t, v] of expect) {
    sampleClip(clip, cur, t, pose, null);
    close(pose.t[3], v, 1e-6, `step at ${t}`);
  }
});

test('cubic-spline channels reproduce a cubic polynomial exactly (glTF tangents scaled by key spacing)', () => {
  const f = (t: number): number => 2 * t * t * t - t * t + 0.5 * t + 1;
  const df = (t: number): number => 6 * t * t - 2 * t + 0.5;
  // 1.5 keys per second over 2 s: unequal spacing at the end exercises the td scaling.
  const clip = createClip(skel, sampledClip('c', 2, 1.5, [
    { joint: 1, path: 0, interp: 2, value: (t) => [f(t), -f(t), 0.5 * f(t)], tangent: (t) => [df(t), -df(t), 0.5 * df(t)] },
  ]));
  const pose = createPose(2), cur = createCursors(clip), rng = createRng(1);
  for (let i = 0; i < 200; i++) {
    const t = rng() * 2;
    sampleClip(clip, cur, t, pose, null);
    const e = 2e-5 * Math.max(1, Math.abs(f(t)));
    close(pose.t[3], f(t), e, `x at ${t}`);
    close(pose.t[4], -f(t), e, `y at ${t}`);
    close(pose.t[5], 0.5 * f(t), e, `z at ${t}`);
  }
});

test('cubic rotations are the normalised Hermite curve', () => {
  // Hand-built two-key clip: in-tangent, value, out-tangent per key.
  const v0 = aa(1, 0, 0, 0.2), v1 = aa(0, 1, 0, 0.9), b0 = [0.1, 0.4, -0.2, 0], a1 = [-0.3, 0.2, 0.1, 0.05];
  const data = Float32Array.from([0, 2, 0, 0, 0, 0, ...v0, ...b0, ...a1, ...v1, 0, 0, 0, 0]);
  const clipData: ClipData = {
    name: 'c', skeleton: 0, duration: 2, trackKeyCount: Uint32Array.of(2), trackFirstTime: Uint32Array.of(0),
    channelJoint: Uint16Array.of(0), channelPath: Uint8Array.of(1), channelInterpolation: Uint8Array.of(2),
    channelTrack: Uint32Array.of(0), channelFirstValue: Uint32Array.of(2), data,
  };
  const clip = createClip(skel, clipData);
  const pose = createPose(2);
  for (const t of [0, 0.3, 1, 1.7, 2]) {
    const s = t / 2, td = 2, s2 = s * s, s3 = s2 * s;
    const h = [2 * s3 - 3 * s2 + 1, (s3 - 2 * s2 + s) * td, -2 * s3 + 3 * s2, (s3 - s2) * td];
    const q = [0, 1, 2, 3].map((i) => h[0] * Math.fround(v0[i]) + h[1] * Math.fround(b0[i]) + h[2] * Math.fround(v1[i]) + h[3] * Math.fround(a1[i]));
    const l = Math.hypot(...q);
    sampleClip(clip, createCursors(clip), t, pose, null);
    for (let i = 0; i < 4; i++) close(pose.r[i], q[i] / l, 1e-6, `q[${i}] at ${t}`);
  }
});

test('constant channels are folded into the base pose; masked joints keep it', () => {
  const clip = createClip(skel, sampledClip('c', 1, 10, [
    { joint: 0, path: 0, value: () => [5, 6, 7] },
    { joint: 1, path: 0, value: (t) => [t, 0, 0] },
  ]));
  assert.equal(clip.channelCount, 1, 'the constant channel is not evaluated per frame');
  assert.deepEqual([...clip.baseT.subarray(0, 3)], [5, 6, 7]);
  const pose = createPose(2);
  sampleClip(clip, createCursors(clip), 0.5, pose, Float32Array.of(1, 0));
  assert.deepEqual([...pose.t.subarray(0, 3)], [5, 6, 7]);
  assert.deepEqual([...pose.t.subarray(3, 6)], [0, 1, 0], 'joint masked out: base (rest) translation');
});

test('sampleJointChannel (no cursor) agrees with sampleClip on every channel', () => {
  const clip = createClip(skel, sampledClip('c', 1.3, 24, [
    { joint: 0, path: 0, value: (t) => [Math.sin(t * 3), t, Math.cos(t * 2)] },
    { joint: 1, path: 1, value: (t) => aa(1, 2, 3, Math.sin(t * 4) * 2) },
    { joint: 1, path: 2, interp: 0, value: (t) => [1 + t, 1, 1 - t / 2] },
  ]));
  const pose = createPose(2), cur = createCursors(clip), out = new Float64Array(4), rng = createRng(7);
  for (let i = 0; i < 300; i++) {
    const t = rng() * 1.5 - 0.1;
    sampleClip(clip, cur, t, pose, null);
    sampleJointChannel(clip, 0, 0, t, out, 0);
    for (let a = 0; a < 3; a++) close(out[a], pose.t[a], 1e-6, 't');
    sampleJointChannel(clip, 1, PATH_ROTATION, t, out, 0);
    assert.ok(angle(out, 0, pose.r, 4) < 1e-5, 'r');
    sampleJointChannel(clip, 1, 2, t, out, 0);
    for (let a = 0; a < 3; a++) close(out[a], pose.s[3 + a], 1e-6, 's');
  }
});

test('the runtime rotation decoder matches the pack-format dequantiser bit for bit', () => {
  const rng = createRng(3), words = new Uint16Array(3), a = new Float64Array(4), b = new Float64Array(4);
  let worst = 0;
  for (let i = 0; i < 20000; i++) {
    const q = [rng() * 2 - 1, rng() * 2 - 1, rng() * 2 - 1, rng() * 2 - 1];
    const l = Math.hypot(...q);
    quantizeQuat48(q[0] / l, q[1] / l, q[2] / l, q[3] / l, words, 0);
    dequantizeQuat48(words[0], words[1], words[2], a, 0);
    decodeKey(words, 0, PATH_ROTATION, new Float32Array(6), 0, b, 0);
    for (let k = 0; k < 4; k++) assert.equal(a[k], b[k]);
    worst = Math.max(worst, angle(a, 0, q.map((v) => v / l), 0));
  }
  assert.ok(worst < 1e-4, `48-bit rotation error ${worst} rad`);
});
