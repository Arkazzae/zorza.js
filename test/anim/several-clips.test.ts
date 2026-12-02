import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
// Several clips on one skeleton at once: one graph layer per clip, each after
// the first an override masked with clipMask (src/anim/graph.ts, header).

import { createSkeleton } from '../../src/anim/skeleton.ts';
import { clipMask, createClip, createCursors, sampleClip, type AnimClip } from '../../src/anim/clip.ts';
import { createPose, type Pose } from '../../src/anim/pose.ts';
import { compressClip } from '../../src/anim/compress.ts';
import { compileGraph, type AnimGraph, type GraphDesc, type LayerDesc } from '../../src/anim/graph.ts';
import { createAnimWorld } from '../../src/anim/world.ts';
import { aa, angle, close, humanoid40, humanoidClip, sampledClip, skeletonData } from './fixtures.ts';

// ---------------------------------------------------------------------------
// One clip, mask null: the pose bytes sampleClip wrote before several clips
// could share a skeleton (recorded at 3dbc433), so nothing changed for it.

const spec = humanoid40(), data = skeletonData(spec), hskel = createSkeleton(data);

function goldenClips(): AnimClip[] {
  const linear = humanoidClip(spec, 'linear', 2, 30, 0);
  const mixed = sampledClip('step-cubic', 2, 4, [
    { joint: 3, path: 1, interp: 0, value: (t) => aa(1, 0, 0, t) },
    { joint: 5, path: 0, interp: 0, value: (t) => [t, 0.1, -t] },
    { joint: 10, path: 1, interp: 2, value: (t) => aa(0, 1, 0.3, 1.2 * t), tangent: () => [0.1, 0.2, 0, 0] },
    { joint: 11, path: 2, interp: 2, value: (t) => [1 + t, 1, 1 - 0.2 * t], tangent: () => [1, 0, -0.2] },
    { joint: 12, path: 0, interp: 2, value: (t) => [0.28, 0.05 * t * t, 0], tangent: (t) => [0, 0.1 * t, 0] },
    // Constant and away from the rest pose: folded into the clip's base pose.
    { joint: 20, path: 0, value: () => [0.4, 0.5, 0.6] },
  ]);
  const reduced = compressClip(data, linear);
  return [
    createClip(hskel, linear),
    createClip(hskel, mixed),
    createClip(hskel, { ...reduced.fields, name: 'reduced', skeleton: 0, duration: linear.duration }),
  ];
}

function poseBytes(p: Pose): Uint8Array[] {
  return [new Uint8Array(p.t.buffer, p.t.byteOffset, p.t.byteLength), new Uint8Array(p.r.buffer, p.r.byteOffset, p.r.byteLength), new Uint8Array(p.s.buffer, p.s.byteOffset, p.s.byteLength)];
}

test('one clip sampled with mask null writes the same pose bytes as before', () => {
  const hash = createHash('sha256');
  const pose = createPose(hskel.jointCount);
  for (const clip of goldenClips()) {
    // One cursor set through forward steps, a jump back and the ends; then fresh cursors per time.
    const cursors = createCursors(clip);
    for (const t of [-0.5, 0, 0.3, 0.31, 0.77, 1, 1.5, 1.999, 2, 3, 0.1, 1.25]) {
      sampleClip(clip, cursors, t, pose, null);
      for (const b of poseBytes(pose)) hash.update(b);
      sampleClip(clip, createCursors(clip), t, pose, null);
      for (const b of poseBytes(pose)) hash.update(b);
    }
  }
  assert.equal(hash.digest('hex'), '7a0142843c62bb07d1abee0ca8368d774bb298e6027f009daa91891fb7514e2a');
});

test('a graph of one clip gives the pose bytes of sampleClip with mask null', () => {
  for (const clip of goldenClips()) {
    const world = createAnimWorld({ timings: false });
    const graph = compileGraph({ layers: [{ states: { play: { motion: clip.name, loop: false } } }] }, hskel, [clip]);
    const inst = world.add(hskel, { graph });
    const ref = createPose(hskel.jointCount);
    let shown = 0;
    // Times whose phase and clip time are exact in float32 (the graph keeps clip times as float32).
    for (const t of [0.25, 0.75, 1.5, 2]) {
      world.update(t - shown);
      shown = t;
      sampleClip(clip, createCursors(clip), t, ref, null);
      assert.deepEqual(poseBytes(inst.pose), poseBytes(ref), `${clip.name} at ${t}`);
    }
  }
});

// ---------------------------------------------------------------------------
// A skeleton like the packer's `nodes`: a root and four objects, two of them
// with the same name (masks go by joint index, not by name).

const REST_R2 = aa(0, 0, 1, 0.5);
const skel = createSkeleton({
  name: 'nodes',
  names: ['(root)', 'Cube', 'Cube', 'Cube.001', 'Cube.002'], parents: [-1, 0, 0, 0, 3],
  restTranslation: [0, 0, 0, -3.4, 0, 0, 3.4, 0, 0, 0, 3.4, 0, 0, 0, 1],
  restRotation: [0, 0, 0, 1, 0, 0, 0, 1, ...REST_R2, 0, 0, 0, 1, 0, 0, 0, 1],
  restScale: new Array(15).fill(1),
});

/** Each clip moves one object, as in a file with one animation per object. */
const S = createClip(skel, sampledClip('S', 2, 2, [
  { joint: 1, path: 2, interp: 0, value: (t) => [1 + t, 1 + t, 1 + t] },
  // Constant channels at the rest pose (the rotation stored as −q): S does not own joints 3 and 2 for them.
  { joint: 3, path: 0, value: () => [0, 3.4, 0] },
  { joint: 2, path: 1, value: () => REST_R2.map((v) => -v) },
]));
const R = createClip(skel, sampledClip('R', 2, 2, [
  { joint: 2, path: 1, interp: 2, value: (t) => aa(0, 1, 0, t), tangent: () => [0, 0.1, 0, 0] },
]));
const T = createClip(skel, sampledClip('T', 2, 2, [{ joint: 3, path: 0, value: (t) => [t, 3.4, 0] }]));
/** Only a constant channel away from the rest pose: no animated channel at all. */
const K = createClip(skel, sampledClip('K', 2, 2, [{ joint: 4, path: 0, value: () => [0, 0, 2] }]));
/** Moves the translation of the joint R rotates. */
const O = createClip(skel, sampledClip('O', 2, 2, [{ joint: 2, path: 0, value: (t) => [3.4, t, 0] }]));

const owned = (m: Float32Array): number[] => [...m.keys()].filter((j) => m[j] > 0);

/** The adapter's construction: the first clip is the base layer, every other an override owning its joints. */
function layered(clips: AnimClip[]): AnimGraph {
  const set: Record<string, AnimClip> = {};
  clips.forEach((c, i) => { set[`clip${i}`] = c; });
  const layers: LayerDesc[] = clips.map((c, i) => ({
    name: c.name, ...(i > 0 ? { mask: clipMask(skel, c) } : {}), states: { play: { motion: `clip${i}`, loop: false } },
  }));
  return compileGraph({ layers }, skel, set);
}

/** Joint j of `pose` against joint j of `clip` sampled alone at time t (null: the rest pose). */
function sameJoint(pose: Pose, clip: AnimClip | null, t: number, j: number, what: string): void {
  const ref = createPose(skel.jointCount);
  if (clip) sampleClip(clip, createCursors(clip), t, ref, null);
  else { ref.t.set(skel.restT); ref.r.set(skel.restR); ref.s.set(skel.restS); }
  for (let a = 0; a < 3; a++) {
    close(pose.t[j * 3 + a], ref.t[j * 3 + a], 1e-6, `${what}: joint ${j} t${a}`);
    close(pose.s[j * 3 + a], ref.s[j * 3 + a], 1e-6, `${what}: joint ${j} s${a}`);
  }
  assert.ok(angle(pose.r, j * 4, ref.r, j * 4) < 1e-6, `${what}: joint ${j} rotation`);
}

test('clipMask marks the joints a clip moves: animated channels and constants away from the rest pose', () => {
  assert.deepEqual(owned(clipMask(skel, S)), [1], 'constants at the rest pose (also as −q) do not count');
  assert.deepEqual(owned(clipMask(skel, R)), [2]);
  assert.deepEqual(owned(clipMask(skel, T)), [3]);
  assert.deepEqual(owned(clipMask(skel, K)), [4], 'a constant channel away from the rest pose counts');
  assert.deepEqual(owned(clipMask(skel, S, clipMask(skel, T))), [1, 3], 'one array collects several clips');
  // The same clip reduced by the packer moves the same joints.
  const reduced = compressClip(skel, sampledClip('T', 2, 2, [{ joint: 3, path: 0, value: (t) => [t, 3.4, 0] }]));
  assert.deepEqual(owned(clipMask(skel, createClip(skel, { ...reduced.fields, name: 'T', skeleton: 0, duration: 2 }))), [3]);
  const other = createSkeleton({ names: ['a'], parents: [-1], restTranslation: [0, 0, 0], restRotation: [0, 0, 0, 1], restScale: [1, 1, 1] });
  assert.throws(() => clipMask(other, T), /another skeleton/);
  assert.throws(() => clipMask(skel, T, new Float32Array(3)), /3 entries for 5 joints/);
});

test('a layer mask given as per-joint weights is checked and copied at compile time', () => {
  const desc = (mask: Float32Array): GraphDesc => ({ layers: [{ states: { s: 'S' } }, { mask, states: { t: 'T' } }] });
  assert.throws(() => compileGraph(desc(new Float32Array(4)), skel, [S, T]), /mask has 4 weights for 5 joints/);
  assert.throws(() => compileGraph(desc(Float32Array.of(0, 0, 0, 1.5, 0)), skel, [S, T]), /mask weight 1.5 of joint 3/);
  assert.throws(() => compileGraph(desc(Float32Array.of(0, 0, 0, NaN, 0)), skel, [S, T]), /of joint 3 is not in \[0, 1\]/);
  const mask = clipMask(skel, T);
  const graph = compileGraph(desc(mask), skel, [S, T]);
  mask.fill(1);
  assert.deepEqual([...(graph.layers[1].mask as Float32Array)], [0, 0, 0, 1, 0]);
  assert.deepEqual([...(graph.layers[1].joints as Uint16Array)], [3], 'the layer blends only the joints its clip moves');
});

test('several clips play at once through the world, each on the joints it animates', () => {
  const clips = [S, R, T, K];
  const world = createAnimWorld({ timings: false });
  const inst = world.add(skel, { graph: layered(clips) });
  let shown = 0;
  for (const t of [0.3, 0.75, 1.2, 1.2, 2, 2.5]) {
    world.update(t - shown);
    shown = t;
    const at = Math.min(t, 2);
    sameJoint(inst.pose, null, at, 0, `t=${t}`);
    clips.forEach((c, i) => sameJoint(inst.pose, c, at, i + 1, `t=${t} clip ${c.name}`));
  }
  // Past the end every state holds its last frame: the last update changed nothing and skipped the instance.
  assert.equal(world.stats.unchanged, 1);
});

test('where two clips animate one joint, the later layer sets the whole joint', () => {
  // R rotates joint 2 and O translates it. Masks are per joint, so the two paths do not combine.
  for (const [first, second] of [[R, O], [O, R]]) {
    const world = createAnimWorld({ timings: false });
    const inst = world.add(skel, { graph: layered([first, second]) });
    world.update(0.75);
    sameJoint(inst.pose, second, 0.75, 2, `${first.name} then ${second.name}`);
  }
  const world = createAnimWorld({ timings: false });
  const inst = world.add(skel, { graph: layered([R, O]) });
  world.update(0.75);
  close(inst.pose.t[7], 0.75, 1e-6, 'O moves joint 2');
  assert.ok(angle(inst.pose.r, 8, REST_R2, 0) < 1e-6, 'and O, not R, sets its rotation: the rest rotation');
});
