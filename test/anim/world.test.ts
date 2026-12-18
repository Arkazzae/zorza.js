import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip, createCursors, sampleClip } from '../../src/anim/clip.ts';
import { createPose } from '../../src/anim/pose.ts';
import { computeModel, writeSkin } from '../../src/anim/skinning.ts';
import { compileGraph } from '../../src/anim/graph.ts';
import { createAnimWorld } from '../../src/anim/world.ts';
import { aa, humanoid40, humanoidClip, sampledClip, skeletonData, testSink } from './fixtures.ts';

const spec = humanoid40();
const skel = createSkeleton(skeletonData(spec));
const n = skel.jointCount;
const clipA = createClip(skel, humanoidClip(spec, 'A', 2, 30, 0));
const tipOnly = createClip(skel, sampledClip('tip', 1, 30, [{ joint: skel.index.get('Toe.R')!, path: 1, value: (t) => aa(1, 0, 0, t) }]));

test('the rest pose writes identity skinning matrices and marks the instance range', () => {
  const world = createAnimWorld(), sink = testSink(4 * n);
  sink.allocateJoints(7);
  const inst = world.add(skel, { sink });
  assert.equal(inst.jointOffset, 7);
  world.update(1 / 60);
  assert.deepEqual(sink.marks, [[7, n]]);
  for (let j = 0; j < n; j++) {
    for (let k = 0; k < 12; k++) {
      const v = sink.joints[(7 + j) * 12 + k], want = k === 0 || k === 5 || k === 10 ? 1 : 0;
      assert.ok(Math.abs(v - want) < 1e-6, `joint ${j}[${k}] = ${v}`);
    }
  }
});

test('world output equals the manual pipeline (sample → hierarchy → skin)', () => {
  const world = createAnimWorld(), sink = testSink(n);
  const inst = world.add(skel, { graph: compileGraph({ layers: [{ states: { a: 'A' } }] }, skel, [clipA]), sink });
  for (let i = 0; i < 10; i++) world.update(0.05);
  const pose = createPose(n), model = new Float64Array(12 * n), joints = new Float32Array(12 * n);
  sampleClip(clipA, createCursors(clipA), 0.5, pose, null);
  computeModel(skel, pose, model);
  writeSkin(skel, model, joints, 0);
  for (let i = 0; i < joints.length; i++) assert.ok(Math.abs(joints[i] - sink.joints[i]) < 1e-5, `[${i}]`);
  assert.equal(world.stats.evaluated, 1);
  assert.ok(world.stats.ms.total >= 0 && world.stats.mean.total >= 0);
  void inst;
});

test('invisible instances advance their graph but write nothing; becoming visible writes again', () => {
  const world = createAnimWorld(), sink = testSink(n);
  const inst = world.add(skel, { graph: compileGraph({ layers: [{ states: { a: 'A' } }] }, skel, [clipA]), sink });
  world.update(0.1);
  inst.visible = false;
  sink.marks.length = 0;
  const before = Float32Array.from(sink.joints);
  for (let i = 0; i < 5; i++) world.update(0.1);
  assert.deepEqual(sink.marks, []);
  assert.deepEqual([...sink.joints], [...before]);
  assert.equal(world.stats.invisible, 1);
  assert.ok(Math.abs(inst.graph!.layers[0].phase - 0.3) < 1e-9, 'graph kept time');
  inst.visible = true;
  world.update(0.1);
  assert.deepEqual(sink.marks, [[0, n]]);
});

test('unchanged instances are skipped; trackChanges marks only the joints that moved', () => {
  const world = createAnimWorld({ trackChanges: true }), sink = testSink(n);
  const graph = compileGraph({ params: { rate: { type: 'float', value: 1 } }, layers: [{ states: { a: { motion: 'tip', speed: 'rate' } } }] }, skel, [tipOnly]);
  const inst = world.add(skel, { graph, sink });
  world.update(0.1);
  assert.deepEqual(sink.marks, [[0, n]], 'first write covers everything');
  sink.marks.length = 0;
  world.update(0.1);
  const toe = skel.index.get('Toe.R')!;
  assert.deepEqual(sink.marks, [[toe, 1]], 'only the animated leaf changed');
  world.setParam(inst, graph.param('rate'), 0);
  sink.marks.length = 0;
  world.update(0.1);
  world.update(0.1);
  assert.deepEqual(sink.marks, []);
  assert.equal(world.stats.unchanged, 1);
  inst.dirty = true;
  world.update(0.1);
  assert.equal(world.stats.evaluated, 1, 'dirty forces an evaluation');
});

test('without a graph the game writes `input`; procedural layers never feed back into it', () => {
  const world = createAnimWorld(), sink = testSink(n);
  const inst = world.add(skel, { sink });
  const head = skel.index.get('Head')!;
  inst.input.r.set(aa(0, 1, 0, 0.3), head * 4);
  inst.dirty = true;
  const look = world.addLookAt(inst, { chain: [{ joint: 'Neck' }, { joint: 'Head' }], smoothing: 0 });
  look.target.set([2, 1.6, 1]);
  for (let i = 0; i < 3; i++) world.update(1 / 60);
  assert.deepEqual([...inst.input.r.subarray(head * 4, head * 4 + 4)], [...aa(0, 1, 0, 0.3)].map(Math.fround));
  assert.notDeepEqual([...inst.pose.r.subarray(head * 4, head * 4 + 4)], [...inst.input.r.subarray(head * 4, head * 4 + 4)]);
});

test('IK reads the refreshed hand after a look-at on its forearm', () => {
  const world = createAnimWorld(), inst = world.add(skel, { sink: testSink(n) });
  world.addLookAt(inst, { chain: [{ joint: 'Forearm.L' }], smoothing: 0 }).target.set([1, 1, 0.1]);
  const ik = world.addTwoBoneIK(inst, { root: 'UpperArm.L', mid: 'Forearm.L', end: 'Hand.L' });
  const shoulder = skel.restModel, a = ik.root * 12;
  ik.target.set([shoulder[a + 3] + 0.2, shoulder[a + 7] - 0.2, shoulder[a + 11] + 0.2]);
  world.update(1 / 60);
  const h = ik.end * 12;
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(inst.model[h + 3 + 4 * i] - ik.target[i]) < 2e-5);
});
