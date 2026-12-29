// Instance.lightMask, Instance.visibility and Instance.castShadows written while the instance lives: what reaches the
// instance records, what picking and shadow views see in the same frame, and that a write allocates nothing.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import {
  prepareDynamic, setDynamicCastShadows, setDynamicLightMask, setDynamicVisibility, spawnDynamic, viewVisibleOf,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { INSTANCE_FLOATS, I_LIGHT_MASK, INSTANCE_BYTES } from '../../src/render/instance-layout.ts';
import { createMeshHit } from '../../src/scene/instance-transform.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { countingDevice, fakeContent, frustum, installFakeWebGpu } from '../render/fakes.ts';

function makeSet(submeshes: number, capacity: number) {
  const { device, counts } = countingDevice();
  const { arena, materials } = fakeContent([submeshes]);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, capacity, capacity * submeshes);
  const planes = frustum();
  const prepare = (): void => prepareDynamic(set, arena, planes, 0, 0, 10);
  return { set, arena, materials, counts, prepare };
}

/** The light masks in the records of slot h, one per submesh. */
function masks(set: ReturnType<typeof makeSet>['set'], h: number): number[] {
  const out: number[] = [];
  let it = set.firstItem[h];
  for (let s = 0; s < set.itemCount[h]; s++, it = set.itemNext[it]) out.push(set.recordsU32[it * INSTANCE_FLOATS + I_LIGHT_MASK]);
  return out;
}

test('a light mask is written into every record of the instance, and only a change uploads', () => {
  const { set, arena, materials, counts, prepare } = makeSet(2, 8);
  const a = spawnDynamic(set, arena, materials, 0), b = spawnDynamic(set, arena, materials, 0, { lightMask: 3 });
  prepare();
  assert.deepEqual([masks(set, a), masks(set, b)], [[0xffffffff, 0xffffffff], [3, 3]]);
  let before = counts.recordBytes;
  setDynamicLightMask(set, a, 0b101);
  prepare();
  assert.deepEqual([masks(set, a), masks(set, b)], [[5, 5], [3, 3]]);
  assert.equal(counts.recordBytes - before, 2 * INSTANCE_BYTES, 'the two records of one instance');
  before = counts.recordBytes;
  setDynamicLightMask(set, a, 5);
  prepare();
  assert.equal(counts.recordBytes - before, 0);
  // The top channel may be written as 1 << 31, which is negative.
  setDynamicLightMask(set, a, 1 << 31);
  assert.deepEqual(masks(set, a), [0x80000000, 0x80000000]);
  setDynamicLightMask(set, a, 0);
  assert.deepEqual(masks(set, a), [0, 0], 'no light at all is allowed');
  for (const bad of [1.5, NaN, 2 ** 32]) assert.throws(() => setDynamicLightMask(set, a, bad), /lightMask: .* is not a 32-bit integer/);
});

test('visibility bits change what a view sees from the next cull, and default bits need no table', () => {
  const { set, arena, materials, prepare } = makeSet(1, 8);
  const a = spawnDynamic(set, arena, materials, 0), b = spawnDynamic(set, arena, materials, 0);
  prepare();
  setDynamicVisibility(set, a, 1);
  assert.equal(set.visibility, null, 'writing the default allocates nothing');
  setDynamicVisibility(set, a, 2);
  assert.deepEqual([...viewVisibleOf(set, 2)].slice(0, set.count), [0, 1, 0]);
  assert.deepEqual([...viewVisibleOf(set, 1)].slice(0, set.count), [0, 0, 1]);
  setDynamicVisibility(set, a, 3);
  assert.equal(viewVisibleOf(set, 1)[a], 1);
  assert.equal(viewVisibleOf(set, 1)[b & set.slotMask], 1);
  assert.throws(() => setDynamicVisibility(set, a, 0), /visibility 0 is not a non-zero 32-bit integer/);
});

test('a caster switched off is recorded as a removed one, and switched on as a changed one', () => {
  const { set, arena, materials, prepare } = makeSet(1, 8);
  set.trackMoves = true;
  const a = spawnDynamic(set, arena, materials, 0);
  prepare();
  prepare();
  const slot = a & set.slotMask, epoch = set.epoch;
  setDynamicCastShadows(set, slot, false);
  assert.deepEqual([set.castShadow[slot], set.removedCount, set.epoch - epoch], [0, 1, 1]);
  setDynamicCastShadows(set, slot, false);
  assert.equal(set.removedCount, 1, 'no change, no record');
  set.removedCount = 0;
  setDynamicCastShadows(set, slot, true);
  assert.deepEqual([set.castShadow[slot], set.changedCount], [1, 1]);
  prepare();
  assert.equal(set.moved[slot], 1, 'the shadow views see it as moved in the next frame');
});

test('writing them every frame allocates nothing', () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const N = 300;
  const { set, arena, materials, prepare } = makeSet(1, N);
  set.trackMoves = true;
  const slots = Array.from({ length: N }, () => spawnDynamic(set, arena, materials, 0) & set.slotMask);
  const now = performance.now;
  (performance as unknown as { now: () => number }).now = () => 0;
  try {
    const frame = (f: number): void => {
      for (let i = 0; i < N; i++) {
        setDynamicLightMask(set, slots[i], 1 + ((f + i) & 7));
        setDynamicVisibility(set, slots[i], 1 + ((f + i) & 1));
        setDynamicCastShadows(set, slots[i], ((f + i) & 1) === 0);
      }
      set.removedCount = 0;
      prepare();
    };
    for (let f = 0; f < 600; f++) frame(f);
    let best = Infinity;
    for (let round = 0; round < 3 && best >= 64 * 1024; round++) {
      gc();
      const heap = process.memoryUsage().heapUsed;
      for (let f = 0; f < 300; f++) frame(f);
      best = Math.min(best, process.memoryUsage().heapUsed - heap);
    }
    assert.ok(best < 64 * 1024, `the heap grew ${best} B over 300 frames`);
  } finally {
    (performance as unknown as { now: () => number }).now = now;
  }
});

const box = buildMesh({ name: 'box', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], pick: true });
const content = {
  meshes: [box], materials: [{ name: 'm' }], statics: [],
  lights: [{ kind: 'directional', direction: [0, -1, -1], color: [1, 1, 1], castShadows: true }],
} as unknown as SceneContent;

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: an object reads and writes the three, a pick and the shadow views follow in the same frame`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu ? gpu.canvas : new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    try {
      const scene = await engine.createScene(content);
      const camera = engine.createCamera();
      const o = scene.add(0);
      let frame = 0;
      const draw = (): void => engine.frame(scene, camera, frame++ * 16);
      assert.deepEqual([o.castShadows, o.visibility, o.lightMask], [true, 1, 0xffffffff]);
      for (let k = 0; k < 4; k++) draw();
      assert.equal(engine.stats.shadowViewsUpdated, 0, 'nothing moves: the shadow views are kept');
      o.castShadows = false;
      draw();
      assert.ok(engine.stats.shadowViewsUpdated > 0, 'a caster left');
      draw();
      assert.equal(engine.stats.shadowViewsUpdated, 0);
      o.castShadows = true;
      draw();
      assert.ok(engine.stats.shadowViewsUpdated > 0, 'a caster came');
      const hit = createMeshHit(), ray = [0, 0, 5, 0, 0, -1];
      o.visibility = 4;
      assert.equal(o.visibility, 4);
      assert.equal(scene.pick(ray, hit, 1), false);
      assert.equal(scene.pick(ray, hit, 4), true);
      o.lightMask = 6;
      assert.equal(o.lightMask, 6);
      draw();
      o.remove();
      for (const write of [() => { o.lightMask = 1; }, () => { o.visibility = 1; }, () => { o.castShadows = true; }]) assert.throws(write, /removed/);
      scene.destroy();
    } finally {
      engine.destroy();
      gpu?.restore();
    }
  });
}
