// Morph weights in the animation module (ARCHITECTURE §8): a skeleton's clips may drive morph weights besides its
// joints. They ride in Pose.w, sample with step, linear and cubic-spline interpolation, blend, accumulate and
// add linearly, are masked per weight after the joints, and reach the scene through AnimWorld.bindMorph. A
// skeleton without them has an empty Pose.w and samples, blends and masks exactly as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClipData } from '../../src/asset/pack-reader.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import {
  accumulatePose, additiveDelta, applyAdditive, blendPose, clipMask, compileGraph, createAnimWorld, createClip, createCursors, createMask,
  createPose, createSkeleton, restPose, sampleClip, type JointSink,
} from '../../src/anim/index.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';

/** One root joint and `weights` morph weights. */
function skeleton(weights: number[], joints = 1) {
  return createSkeleton({
    name: 'weights', names: Array.from({ length: joints }, (_, j) => `j${j}`), parents: Array.from({ length: joints }, (_, j) => j - 1),
    restTranslation: new Array(3 * joints).fill(0), restRotation: Array.from({ length: 4 * joints }, (_, i) => (i % 4 === 3 ? 1 : 0)),
    restScale: new Array(3 * joints).fill(1), morphWeights: weights,
  });
}

/**
 * A clip of one time track (times) and weights channels: [first weight, count, interpolation, values]; values
 * hold count floats per key (3 × count per key for cubicspline). Joint channels may come along: [joint, path, values].
 */
function clip(name: string, times: number[], weights: [number, number, number, number[]][], joints: [number, number, number[]][] = []): ClipData {
  const data: number[] = [...times];
  const channelJoint: number[] = [], channelPath: number[] = [], channelInterpolation: number[] = [], channelFirstValue: number[] = [], channelWeights: number[] = [];
  for (const [joint, path, values] of joints) {
    channelJoint.push(joint); channelPath.push(path); channelInterpolation.push(1); channelFirstValue.push(data.length); channelWeights.push(0);
    data.push(...values);
  }
  for (const [first, count, interp, values] of weights) {
    channelJoint.push(first); channelPath.push(3); channelInterpolation.push(interp); channelFirstValue.push(data.length); channelWeights.push(count);
    data.push(...values);
  }
  const c = channelJoint.length;
  return {
    name, skeleton: 0, duration: times[times.length - 1],
    trackKeyCount: Uint32Array.of(times.length), trackFirstTime: Uint32Array.of(0),
    channelJoint: Uint16Array.from(channelJoint), channelPath: Uint8Array.from(channelPath), channelInterpolation: Uint8Array.from(channelInterpolation),
    channelTrack: new Uint32Array(c), channelFirstValue: Uint32Array.from(channelFirstValue), data: Float32Array.from(data),
    channelWeights: Uint16Array.from(channelWeights),
  };
}

const close = (a: ArrayLike<number>, b: number[], eps = 1e-6): void => {
  assert.equal(a.length, b.length);
  for (let i = 0; i < b.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= eps, `[${i}] ${a[i]} ≠ ${b[i]}`);
};

test('a skeleton without morph weights: empty Pose.w, masks of its joints only, nothing else changes', () => {
  const sk = skeleton([], 3);
  assert.equal(sk.weightCount, 0);
  const p = createPose(3);
  assert.equal(p.w.length, 0);
  assert.equal(createMask(sk, ['j1']).length, 3);
  const c = createClip(sk, clip('c', [0, 1], [], [[1, 0, [0, 0, 0, 1, 2, 3]]]));
  assert.equal(c.weightChannelCount, 0);
  assert.equal(clipMask(sk, c).length, 3);
  sampleClip(c, createCursors(c), 0.5, p, null);
  close(p.t.subarray(3, 6), [0.5, 1, 1.5]);
});

test('weights channels sample with step, linear and cubic-spline interpolation; constant ones fold into the base', () => {
  const sk = skeleton([0.1, 0.2, 0.3, 0.4, 0.5]);
  // Weights 0–1 linear, weight 2 step, weights 3–4 cubic (in-tangents, values, out-tangents per key), all on keys 0, 1, 3.
  const cubic = [0, 0, 0, 1, 0, 0, /**/ 0, 0, 1, 0, 0, 0, /**/ 0, 0, 0, 1, 0, 0];
  const c = createClip(sk, clip('w', [0, 1, 3], [
    [0, 2, 1, [0, 1, 1, 0, 0.5, 0.5]],
    [2, 1, 0, [0, 1, 2]],
    [3, 2, 2, cubic],
  ]));
  assert.equal(c.weightChannelCount, 3);
  const p = createPose(1, 5);
  const cur = createCursors(c);
  sampleClip(c, cur, 0.25, p, null);
  // Hermite between key 0 (value (0, 1), out-tangent 0) and key 1 (value (1, 0), in-tangent 0) at a quarter.
  const h = 3 * 0.25 ** 2 - 2 * 0.25 ** 3;
  close(p.w, [0.25, 0.75, 0, h, 1 - h]);
  sampleClip(c, cur, 2, p, null);
  close(p.w, [0.75, 0.25, 1, 0.5, 0.5]);
  // Past the end: the last key.
  sampleClip(c, cur, 10, p, null);
  close(p.w, [0.5, 0.5, 2, 0, 1]);
  // A constant channel is folded into the base; weights no channel drives keep their rest value.
  const k = createClip(sk, clip('k', [0, 1], [[1, 2, 1, [0.9, 0.8, 0.9, 0.8]]]));
  assert.equal(k.weightChannelCount, 0);
  close(k.baseW, [0.1, 0.9, 0.8, 0.4, 0.5]);
  sampleClip(k, createCursors(k), 0.5, p, null);
  close(p.w, [0.1, 0.9, 0.8, 0.4, 0.5]);
  // A channel past the skeleton's weights is refused at load.
  assert.throws(() => createClip(sk, clip('bad', [0, 1], [[4, 2, 1, [0, 0, 0, 0]]])), /drives morph weights 4…5 of 5/);
});

test('weights blend, accumulate and add linearly; a mask weighs them after the joints, a mask of joints leaves them alone', () => {
  const sk = skeleton([0, 0], 2);
  const a = createPose(2, 2), b = createPose(2, 2), out = createPose(2, 2);
  a.w.set([0.2, 1]); b.w.set([0.6, 0]);
  blendPose(out, a, b, 0.25, null);
  close(out.w, [0.3, 0.75]);
  const mask = createMask(sk, ['j1']);
  assert.equal(mask.length, 4);
  close(mask, [0, 1, 0, 0]);
  blendPose(out, a, b, 1, mask);
  close(out.w, [0.2, 1]);
  mask[3] = 0.5;
  blendPose(out, a, b, 1, mask);
  close(out.w, [0.2, 0.5]);
  // Joints only: the weights stay those of `a`.
  blendPose(out, a, b, 1, Float32Array.of(1, 1));
  close(out.w, [0.2, 1]);
  out.w.set(a.w);
  accumulatePose(out, b, 0.5);
  close(out.w, [0.4, 0.5]);
  const ref = createPose(2, 2);
  restPose(ref, sk);
  additiveDelta(out, b, ref);
  close(out.w, [0.6, 0]);
  applyAdditive(out, a, out, 0.5, null);
  close(out.w, [0.5, 1]);
});

test('graph: crossfades blend the weights; override layers masked with clipMask replace only the weights their clip drives', () => {
  const sk = skeleton([0, 0, 0]);
  const open = createClip(sk, clip('open', [0, 1], [[0, 2, 1, [1, 1, 1, 1]], [2, 1, 1, [0, 0]]]));
  const shut = createClip(sk, clip('shut', [0, 1], [[0, 2, 1, [0, 0.5, 0, 0.5]]]));
  const blink = createClip(sk, clip('blink', [0, 1], [[2, 1, 1, [0, 1]]]));
  const m = clipMask(sk, blink);
  close(m, [0, 0, 0, 1]);
  const world = createAnimWorld({ timings: false });
  const graph = compileGraph({
    params: { closed: 'float' },
    layers: [
      { states: { face: { motion: { blend1d: 'closed', points: [{ motion: 'open', at: 0 }, { motion: 'shut', at: 1 }] } } } },
      { mask: m, states: { blink: { motion: 'blink' } } },
    ],
  }, sk, { open, shut, blink });
  const inst = world.add(sk, { graph });
  world.setParam(inst, 0, 0.5);
  world.update(0.5);
  close(inst.pose.w, [0.5, 0.75, 0.5]);
});

test('a morph binding without a joint sink writes the evaluated pose to its live target', () => {
  const world = createAnimWorld({ timings: false });
  const inst = world.add(skeleton([0, 0.5]));
  const calls: number[] = [];
  const target = {
    alive: true,
    setMorphWeights(weights: ArrayLike<number>, offset: number) { calls.push(weights[offset]); },
  };
  world.bindMorph(inst, target, 1);
  world.update(0);
  assert.deepEqual(calls, [0.5]);
  target.alive = false;
  inst.dirty = true;
  world.update(0);
  assert.deepEqual(calls, [0.5]);
});

test('the world writes the bound instances\' weights only on updates that evaluate the pose', () => {
  const sk = skeleton([0, 0.5]);
  const calls: number[][] = [];
  const sink: JointSink = {
    joints: new Float32Array(12 * 8), markJoints() {},
  };
  const target = (id: number) => ({
    alive: true,
    setMorphWeights(weights: ArrayLike<number>, offset: number) { calls.push([id, offset, weights[offset]]); },
  });
  const c = createClip(sk, clip('w', [0, 2], [[0, 2, 1, [0, 0, 1, 1]]]));
  const graph = compileGraph({ layers: [{ states: { a: { motion: 'w', loop: false } } }] }, sk, { w: c });
  const world = createAnimWorld({ timings: false });
  const inst = world.add(sk, { graph, sink, jointOffset: 0 });
  assert.throws(() => world.bindMorph(inst, target(7), 2), /has no morph weight 2/);
  world.bindMorph(inst, target(7), 0);
  world.bindMorph(inst, target(9), 1);
  world.update(1);
  assert.deepEqual(calls, [[7, 0, 0.5], [9, 1, 0.5]]);
  calls.length = 0;
  world.update(5);
  assert.deepEqual(calls, [[7, 0, 1], [9, 1, 1]]);
  // Held at its end: the pose does not change, nothing is evaluated, nothing is written.
  calls.length = 0;
  world.update(1);
  assert.deepEqual(calls, []);
});

test('through the pack: a weights animation on a mesh without a skin plays on its \'weights\' skeleton as the file keys it', async () => {
  const g = new GltfBuilder();
  const pos = [0, 0, 0, 1, 0, 0, 0, 1, 0], nrm = [0, 0, 1, 0, 0, 1, 0, 0, 1];
  const prim = {
    attributes: { POSITION: g.accessor(pos, 'VEC3', { minMax: true }), NORMAL: g.accessor(nrm, 'VEC3') },
    targets: [{ POSITION: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3') }, { POSITION: g.accessor([1, 0, 0, 1, 0, 0, 1, 0, 0], 'VEC3') }],
  };
  const node = g.node({ mesh: g.mesh({ primitives: [prim], weights: [0.25, 0] }) });
  const input = g.accessor([0, 1, 2], 'SCALAR', { minMax: true });
  const output = g.accessor([0, 0, 1, 0.5, 0.5, 1], 'SCALAR');
  g.animation({ name: 'pulse', samplers: [{ input, output, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node, path: 'weights' } }] });
  g.scene([node]);
  const pack = await openPack(buildPack([{ file: 'pulse.glb', bytes: g.glb() }], { codecs: nodeCodecs }).bytes);
  const toc = pack.toc.meshes[0];
  assert.ok(toc.morph && toc.morph.skeleton >= 0);
  const sk = createSkeleton(await pack.skeleton(toc.morph.skeleton));
  assert.equal(sk.weightCount, 2);
  close(sk.restW, [0.25, 0]);
  const c = createClip(sk, await pack.clip(pack.toc.models[0].clips[0]));
  const p = createPose(sk.jointCount, sk.weightCount);
  sampleClip(c, createCursors(c), 0.5, p, null);
  close(p.w.subarray(toc.morph.firstWeight, toc.morph.firstWeight + 2), [0.5, 0.25]);
  sampleClip(c, createCursors(c), 1.5, p, null);
  close(p.w.subarray(toc.morph.firstWeight, toc.morph.firstWeight + 2), [0.75, 0.75]);
});

test('several models in one pack: a morphed mesh and its weights clip name their skeleton by its index in the pack', async () => {
  // Model A moves a plain node (a skeleton made from nodes); model B animates morph weights only.
  const a = new GltfBuilder();
  const tri = { POSITION: a.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: a.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3') };
  const moved = a.node({ mesh: a.mesh({ primitives: [{ attributes: tri }] }), name: 'lid' });
  a.animation({
    name: 'open', channels: [{ sampler: 0, target: { node: moved, path: 'translation' } }],
    samplers: [{ input: a.accessor([0, 1], 'SCALAR', { minMax: true }), output: a.accessor([0, 0, 0, 0, 1, 0], 'VEC3') }],
  });
  a.scene([moved]);
  const b = new GltfBuilder();
  const prim = {
    attributes: { POSITION: b.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: b.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3') },
    targets: [{ POSITION: b.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3') }],
  };
  const node = b.node({ mesh: b.mesh({ primitives: [prim] }), name: 'face' });
  b.animation({
    name: 'smile', channels: [{ sampler: 0, target: { node, path: 'weights' } }],
    samplers: [{ input: b.accessor([0, 1], 'SCALAR', { minMax: true }), output: b.accessor([0, 1], 'SCALAR') }],
  });
  b.scene([node]);
  const pack = await openPack(buildPack([{ file: 'box.glb', bytes: a.glb() }, { file: 'face.glb', bytes: b.glb() }], { codecs: nodeCodecs }).bytes);
  const toc = pack.toc;
  assert.equal(toc.skeletons.length, 2);
  const weights = toc.skeletons.findIndex((s) => s.model === 1);
  assert.equal(weights, 1);
  assert.equal(toc.skeletons[weights].name, 'weights');
  const face = toc.meshes.find((m) => m.model === 1)!;
  assert.equal(face.morph!.skeleton, weights);
  assert.equal(toc.models[1].skeleton, weights);
  const clipIndex = toc.models[1].clips[0];
  assert.equal(toc.clips[clipIndex].skeleton, weights);
  // The other model's skeleton and clip are untouched by it.
  assert.equal(toc.skeletons[0].morphWeights, undefined);
  assert.equal(toc.clips[toc.models[0].clips[0]].skeleton, 0);
  const sk = createSkeleton(await pack.skeleton(weights));
  const c = createClip(sk, await pack.clip(clipIndex));
  const p = createPose(sk.jointCount, sk.weightCount);
  sampleClip(c, createCursors(c), 0.25, p, null);
  close(p.w, [0.25]);
});
