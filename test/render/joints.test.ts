// The joint range allocator (renderer.ts allocateJoints / freeJoints) and the
// animation world's remove: freed ranges are reused first fit and reset to
// identity, neighbours merge, the top shrinks back, double frees are ignored,
// and spawning and removing animated instances in a loop never grows the
// joint buffer or the world.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { allocateJoints, type RenderScene, type Renderer } from '../../src/render/renderer.ts';
import { freeJoints, IDENTITY_JOINTS, JOINT_FLOATS } from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createAnimWorld, type JointSink } from '../../src/anim/world.ts';
import { countingDevice } from './fakes.ts';
import { humanoid40, skeletonData } from '../anim/fixtures.ts';

function fakeScene(capacity: number): { r: Renderer; scene: RenderScene; buffers: { n: number } } {
  const { device } = countingDevice();
  const buffers = { n: 0 };
  const joints = new Float32Array((IDENTITY_JOINTS + capacity) * JOINT_FLOATS);
  for (let j = 0; j < IDENTITY_JOINTS + capacity; j++) joints[j * 12] = joints[j * 12 + 5] = joints[j * 12 + 10] = 1;
  const scene = {
    joints, jointBuffer: { destroy() {} }, jointHigh: IDENTITY_JOINTS, jointDirtyFirst: 0, jointDirtyEnd: 0,
    jointFreeFirst: new Int32Array(16), jointFreeCount: new Int32Array(16), jointFreeRanges: 0, jointPeak: IDENTITY_JOINTS,
    dynamic: createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 4),
  } as unknown as RenderScene;
  const r = {
    mem: createMemory(),
    device: { createBuffer: () => { buffers.n++; return { destroy() {} }; }, createBindGroup: () => ({}), queue: { writeBuffer() {} } },
  } as unknown as Renderer;
  return { r, scene, buffers };
}

const isIdentity = (j: Float32Array, first: number, count: number): boolean => {
  for (let k = first; k < first + count; k++) for (let e = 0; e < 12; e++) if (j[k * 12 + e] !== (e === 0 || e === 5 || e === 10 ? 1 : 0)) return false;
  return true;
};

test('freed joint ranges are reused first fit, reset to identity, merged with neighbours and given back at the top', () => {
  const { r, scene } = fakeScene(64);
  const a = allocateJoints(r, scene, 10), b = allocateJoints(r, scene, 20), c = allocateJoints(r, scene, 5);
  assert.deepEqual([a, b, c], [IDENTITY_JOINTS, IDENTITY_JOINTS + 10, IDENTITY_JOINTS + 30]);
  scene.joints.fill(7, b * 12, (b + 20) * 12); // b's owner wrote matrices
  freeJoints(scene, b, 20);
  freeJoints(scene, b, 20); // twice: ignored
  freeJoints(scene, b + 5, 3); // inside a free range: ignored
  freeJoints(scene, 3, 4); // the identity block: ignored
  assert.equal(scene.jointFreeRanges, 1);
  scene.jointDirtyFirst = 0; scene.jointDirtyEnd = 0;
  const d = allocateJoints(r, scene, 15);
  assert.equal(d, b, 'first fit');
  assert.ok(isIdentity(scene.joints, d, 15), 'reset to identity');
  assert.deepEqual([scene.jointDirtyFirst, scene.jointDirtyEnd], [d, d + 15], 'and marked for upload');
  assert.deepEqual([scene.jointFreeFirst[0], scene.jointFreeCount[0]], [b + 15, 5]);
  // Freeing a (and then d) merges with the free remainder; freeing c brings the top all the way down.
  freeJoints(scene, a, 10);
  freeJoints(scene, d, 15);
  assert.equal(scene.jointFreeRanges, 1);
  assert.deepEqual([scene.jointFreeFirst[0], scene.jointFreeCount[0]], [IDENTITY_JOINTS, 30]);
  freeJoints(scene, c, 5);
  assert.equal(scene.jointFreeRanges, 0);
  assert.equal(scene.jointHigh, IDENTITY_JOINTS);
  // Joints handed out again at the top are reset too (their last owner wrote them).
  scene.joints.fill(9, IDENTITY_JOINTS * 12, (IDENTITY_JOINTS + 35) * 12);
  const e = allocateJoints(r, scene, 35);
  assert.equal(e, IDENTITY_JOINTS);
  assert.ok(isIdentity(scene.joints, e, 35));
});

test('spawning and removing animated instances in a loop reuses joint ranges: the buffer and the world do not grow', () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const { r, scene, buffers } = fakeScene(512);
  const sink: JointSink = {
    get joints() { return scene.joints; },
    markJoints(first, count) { void first; void count; },
    allocateJoints: (n) => allocateJoints(r, scene, n),
    freeJoints: (first, n) => freeJoints(scene, first, n),
  };
  const big = createSkeleton(skeletonData(humanoid40()));
  const spec = humanoid40();
  const small = createSkeleton(skeletonData({ names: spec.names.slice(0, 9), parents: spec.parents.slice(0, 9), offsets: spec.offsets.slice(0, 9) }));
  const world = createAnimWorld({ timings: false });
  const live: ReturnType<typeof world.add>[] = [];
  let x = 99;
  const rand = (): number => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 4294967296; };
  const cycle = (): void => {
    // Up to 8 live instances of two skeleton sizes; one random add or remove per step.
    if (live.length > 0 && (live.length >= 8 || rand() < 0.5)) {
      const i = Math.floor(rand() * live.length);
      const gone = live[i];
      live[i] = live[live.length - 1]; live.pop();
      const id = gone.id;
      world.remove(gone);
      assert.equal(world.get(id), null);
      world.remove(gone); // twice: no-op
    } else live.push(world.add(rand() < 0.5 ? big : small, { sink }));
    world.update(1 / 60);
  };
  for (let k = 0; k < 2000; k++) cycle();
  const capacity = scene.joints.length, created = buffers.n, high = scene.jointHigh;
  gc();
  const heap = process.memoryUsage().heapUsed;
  for (let k = 0; k < 20000; k++) cycle();
  gc();
  const grown = process.memoryUsage().heapUsed - heap;
  assert.equal(scene.joints.length, capacity, 'the joint array did not grow');
  assert.equal(buffers.n, created, 'no joint buffer was created');
  assert.ok(scene.jointHigh <= Math.max(high, IDENTITY_JOINTS + 8 * big.jointCount + 8 * small.jointCount), `top of the joints ${scene.jointHigh}`);
  assert.ok(world.instances.length <= 8);
  for (const inst of live) assert.equal(world.get(inst.id), inst);
  assert.ok(grown < 256 * 1024, `the heap grew ${grown} B over 20 000 add/remove steps`);
});
