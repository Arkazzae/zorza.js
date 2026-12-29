import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClipData, ReducedClipData } from '../../src/asset/pack-reader.ts';
import { clipMask, createClip, createCursors, sampleClip, sampleJointChannel, type AnimClip } from '../../src/anim/clip.ts';
import { compressClip } from '../../src/anim/compress.ts';
import { blendGraph, compileGraph, createGraphInstance, advanceGraph, sampleGraph, type MotionDesc } from '../../src/anim/graph.ts';
import { createEventQueue } from '../../src/anim/events.ts';
import { createPose, type Pose } from '../../src/anim/pose.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { aa, angle, close, sampledClip, type ChannelSpec } from './fixtures.ts';

// A rest pose that is neutral nowhere, so a joint filled from it instead of from "no difference" shows.
const skel = createSkeleton({
  names: ['root', 'mid', 'tip', 'still'], parents: [-1, 0, 1, 1],
  restTranslation: [0.1, 0.2, 0.3, 0, 1, 0, 0, 0.8, 0.1, 0.4, 0, 0],
  restRotation: [...aa(0, 1, 0, 0.3), ...aa(1, 0, 0, -0.4), ...aa(0, 0, 1, 0.7), ...aa(1, 1, 0, 0.5)],
  restScale: [1, 1, 1, 1.5, 1.5, 1.5, 0.5, 2, 1, 2, 2, 2],
  morphWeights: [0.25, 0.5],
});

// Rotations of one joint turn about one axis, so both a pose and its difference interpolate at a constant rate.
const channels: ChannelSpec[] = [
  { joint: 0, path: 0, value: (t) => [t, 0.2 + 0.5 * t, -t] },
  { joint: 1, path: 1, value: (t) => aa(1, 0, 0, -0.4 + 1.3 * t) },
  { joint: 1, path: 2, value: (t) => [1.5 + t, 1.5, 1.5 - 0.5 * t] },
  { joint: 2, path: 1, value: () => aa(0, 0, 1, 1.9) }, // constant: folded into the base pose
  { joint: 2, path: 0, value: (t) => [0, 0.8, 0.1 + 0.25 * t] },
];

const qmul = (a: ArrayLike<number>, b: ArrayLike<number>): number[] => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

/** The clip made a difference from its first frame beforehand, by hand: t − t0, q0⁻¹·q, s / s0. */
function difference(of: ChannelSpec): ChannelSpec {
  const first = of.value(0);
  if (of.path === 1) return { ...of, value: (t) => qmul([-first[0], -first[1], -first[2], first[3]], of.value(t)) };
  return { ...of, value: (t) => of.value(t).map((v, i) => (of.path === 0 ? v - first[i] : v / first[i])) };
}

/** The same, with two morph weights as one more channel. */
function withWeights(data: ClipData, at: (t: number) => number[]): ClipData {
  const keys = data.trackKeyCount[0], values: number[] = [];
  for (let k = 0; k < keys; k++) values.push(...at(data.data[k]));
  const add = <T extends Uint8Array | Uint16Array | Uint32Array>(a: T, v: number): T => {
    const out = new (a.constructor as new (n: number) => T)(a.length + 1);
    out.set(a);
    out[a.length] = v;
    return out;
  };
  return {
    ...data,
    channelJoint: add(data.channelJoint, 0), channelPath: add(data.channelPath, 3), channelInterpolation: add(data.channelInterpolation, 1),
    channelTrack: add(data.channelTrack, 0), channelFirstValue: add(data.channelFirstValue, data.data.length),
    channelWeights: add(new Uint16Array(data.channelJoint.length), 2),
    data: Float32Array.from([...data.data, ...values]),
  };
}

const posed = withWeights(sampledClip('posed', 1, 8, channels), (t) => [0.25 + t, 0.5]);
const premade = withWeights(sampledClip('delta', 1, 8, channels.map(difference)), (t) => [t, 0]);
const base = sampledClip('base', 2, 8, [{ joint: 3, path: 1, value: (t) => aa(0, 1, 0, t) }]);
const clips: AnimClip[] = [createClip(skel, base), createClip(skel, posed), createClip(skel, premade, { additive: true })];

function near(a: Pose, b: Pose, eps: number, at: string): void {
  for (let i = 0; i < a.t.length; i++) close(a.t[i], b.t[i], eps, `${at}: translation ${i}`);
  for (let i = 0; i < a.s.length; i++) close(a.s[i], b.s[i], eps, `${at}: scale ${i}`);
  for (let j = 0; j < a.jointCount; j++) assert.ok(angle(a.r, j * 4, b.r, j * 4) < eps * 4, `${at}: rotation of joint ${j}`);
  for (let i = 0; i < a.w.length; i++) close(a.w[i], b.w[i], eps, `${at}: weight ${i}`);
}

/** The poses of an additive layer playing `motion` over the base clip, at several times. */
function poses(motion: MotionDesc, weight: number): Pose[] {
  const graph = compileGraph({
    layers: [{ states: { b: 'base' } }, { blend: 'additive', weight, states: { m: motion } }],
  }, skel, clips);
  const pose = createPose(skel.jointCount, skel.weightCount), gi = createGraphInstance(graph, pose), events = createEventQueue(4);
  return [0, 0.11, 0.125, 0.4, 0.5].map((dt) => {
    advanceGraph(gi, dt, events, 0);
    sampleGraph(gi);
    blendGraph(gi);
    return { jointCount: pose.jointCount, t: pose.t.slice(), r: pose.r.slice(), s: pose.s.slice(), w: pose.w.slice() };
  });
}

test('a difference made beforehand poses as the clip it was made from, subtracted by the layer', () => {
  for (const weight of [1, 0.35]) {
    const subtracted = poses({ clip: 'posed', reference: 'first' }, weight);
    for (const motion of ['delta', { clip: 'delta', reference: 'none' }] as const) {
      poses(motion, weight).forEach((pose, i) => near(pose, subtracted[i], 1e-5, `weight ${weight}, step ${i}`));
    }
  }
});

test('joints, paths and weights an additive clip leaves out are no difference, not the rest pose', () => {
  const clip = clips[2], out = createPose(skel.jointCount, skel.weightCount);
  sampleClip(clip, createCursors(clip), 0, out, null);
  assert.equal(clip.additive, true);
  assert.deepEqual([...out.t], new Array(12).fill(0));
  assert.deepEqual([...out.s], new Array(12).fill(1));
  for (const j of [0, 3]) assert.deepEqual([...out.r.slice(j * 4, j * 4 + 4)], [0, 0, 0, 1], `rotation of joint ${j}`);
  assert.deepEqual([...out.w], [0, 0]);
  const t = [9, 9, 9];
  sampleJointChannel(clip, 3, 0, 0.5, t, 0);
  assert.deepEqual(t, [0, 0, 0]);
  assert.equal(clips[1].additive, false);
});

test('clipMask of an additive clip takes what differs from no difference', () => {
  // Joint 3 is left out; the two weights after the joints share an animated channel.
  assert.deepEqual([...clipMask(skel, clips[2])], [1, 1, 1, 0, 1, 1]);
  const held = createClip(skel, sampledClip('held', 1, 2, [
    { joint: 3, path: 2, value: () => [1, 1, 1] },
    { joint: 2, path: 0, value: () => [0, 0.8, 0.1] }, // the rest offset, as a difference a real move
    { joint: 0, path: 1, value: () => [0, 0, 0, -1] }, // −identity is identity
  ]), { additive: true });
  assert.deepEqual([...clipMask(skel, held)], [0, 0, 1, 0, 0, 0]);
});

test('a reduced clip can be a difference', () => {
  const sampled = sampledClip('delta', 1, 30, channels.map(difference));
  const c = compressClip(skel, sampled, { tolerance: 1e-4 });
  const data: ReducedClipData = { name: 'delta', skeleton: 0, duration: 1, ...c.fields };
  const reduced = createClip(skel, data, { additive: true }), exact = createClip(skel, sampled, { additive: true });
  const a = createPose(skel.jointCount, skel.weightCount), b = createPose(skel.jointCount, skel.weightCount);
  const ca = createCursors(reduced), cb = createCursors(exact);
  for (let k = 0; k <= 30; k++) {
    sampleClip(reduced, ca, k / 30, a, null);
    sampleClip(exact, cb, k / 30, b, null);
    near(a, b, 2e-3, `frame ${k}`);
  }
});

test('an additive clip is refused where a pose is meant', () => {
  const graph = (layers: Parameters<typeof compileGraph>[0]['layers']) => () => compileGraph({ layers }, skel, clips);
  const over = (motion: MotionDesc) => graph([{ states: { b: 'base' } }, { blend: 'additive', states: { m: motion } }]);
  assert.throws(graph([{ states: { a: 'delta' } }]), /'delta' is additive and plays on additive layers only/);
  assert.throws(graph([{ blend: 'additive', states: { a: 'delta' } }]), /plays on additive layers only/);
  assert.throws(graph([{ states: { b: 'base' } }, { states: { a: 'delta' } }]), /plays on additive layers only/);
  assert.throws(over({ clip: 'delta', reference: 'first' }), /takes no reference but 'none'/);
  assert.throws(over({ clip: 'delta', reference: 'rest' }), /takes no reference but 'none'/);
  assert.throws(over({ clip: 'delta', reference: { clip: 'base' } }), /takes no reference but 'none'/);
  assert.throws(over({ clip: 'posed', reference: 'none' }), /needs a clip made with createClip/);
  assert.throws(over({ clip: 'posed', reference: { clip: 'delta' } }), /reference clip 'delta' is additive/);
  assert.throws(() => createClip(skel, premade, { additive: 1 as unknown as boolean }), /additive must be true or false/);
});
