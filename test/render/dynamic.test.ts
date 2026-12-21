// The dynamic path against a fake device that records writeBuffer calls:
// dirty-only uploads (sparse writes vs one range), culling, sorting, draw-run
// merging, draw order and growth on spawn.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  despawnDynamic, liveSlot, markDirty, markDirtyRange, prepareDynamic, rewriteDynamic, setDynamicTint, spawnDynamic,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { createAttachments } from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { INSTANCE_BYTES, INSTANCE_FLOATS, I_TINT, I_TRANSFORM, I_USER, TRANSFORM_BYTES } from '../../src/render/instance-layout.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, DRAW_FIELDS } from '../../src/render/draw-list.ts';
import type { MeshArena } from '../../src/render/meshes.ts';
import type { MaterialSet } from '../../src/render/materials.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { fakeContent as fakeArena, fakeMaterials } from './fakes.ts';

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };

interface Write { buffer: { label: string }; offset: number; size: number }

function fakeDevice() {
  const writes: Write[] = [];
  const device = {
    createBuffer: (d: { label: string; size: number }) => ({ label: d.label, size: d.size, destroy() {} }),
    createBindGroup: () => ({}),
    queue: { writeBuffer: (buffer: { label: string }, offset: number, _data: unknown, _dataOffset: number, size: number) => { writes.push({ buffer, offset, size }); } },
  };
  return { device: device as unknown as GPUDevice, writes };
}

/** Two meshes: mesh 0 has one submesh, mesh 1 two (one blended). Unit bounding spheres at the origin. */
function fakeContent(): { arena: MeshArena; materials: MaterialSet } {
  const arena = {
    submeshCount: new Uint16Array([1, 2]),
    firstGeometry: new Uint32Array([0, 1]),
    geometry: { count: 3, material: new Uint32Array([0, 0, 1]), layout: new Uint8Array(3), indexCount: new Uint32Array([36, 60, 30]), features: new Uint32Array(3), morph: new Uint8Array(3), vertexSlot: new Uint16Array(3), indexSlot: new Uint16Array(3) },
    meshInfo: new Float32Array(24).fill(1),
    bounds: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1]),
    cullRadius: new Float32Array([1, 1]),
    uploaded: new Uint8Array([1, 1]),
  } as unknown as MeshArena;
  const materials = {
    alphaOf: new Uint8Array([0, 2]), doubleSidedOf: new Uint8Array(2), featuresOf: new Uint32Array(2), features2Of: new Uint32Array(2), bindGroupOf: new Uint16Array([0, 1]), bindGroups: [{}, {}],
    uvFold: new Uint8Array(2), uv: new Float32Array([1, 1, 0, 0, 1, 1, 0, 0]), uvBakeOf: new Uint16Array(2), names: ['a', 'b'],
  } as unknown as MaterialSet;
  return { arena, materials };
}

function frustum(): Float32Array {
  const view = mat4.lookAt(mat4.create(), [0, 0, 10], [0, 0, 0], [0, 1, 0]);
  const proj = mat4.perspectiveReverseZ(mat4.create(), Math.PI / 2, 1, 0.1);
  return mat4.frustumPlanes(new Float32Array(24), mat4.mul(mat4.create(), proj, view));
}

test('dynamic set: sparse dirty transforms are uploaded one by one, bulk moves as one range', () => {
  const { device, writes } = fakeDevice();
  const { arena, materials } = fakeContent();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 300, 300);
  for (let i = 0; i < 300; i++) spawnDynamic(set, arena, materials, 0);
  const planes = frustum();
  prepareDynamic(set, arena, planes, 0, 0, 10);
  // first frame: everything spawned is dirty → one transform range + one record range + draw order
  const t0 = writes.filter(w => w.buffer.label === 'dynamic transforms');
  assert.equal(t0.length, 1);
  assert.equal(t0[0].size, 300 * TRANSFORM_BYTES);
  assert.equal(writes.filter(w => w.buffer.label === 'dynamic records')[0].size, 300 * INSTANCE_BYTES);
  writes.length = 0;
  // nothing changed: no transform or record upload, only the draw order
  prepareDynamic(set, arena, planes, 0, 0, 10);
  assert.deepEqual(writes.map(w => w.buffer.label), ['dynamic draw order']);
  assert.equal(set.transformsUploaded, 0);
  writes.length = 0;
  // three moved: three 32-byte writes at their slots
  for (const h of [5, 150, 7]) { set.transforms[h * 8] = 0.5; markDirty(set, h); }
  markDirty(set, 5); // duplicate marks are ignored
  prepareDynamic(set, arena, planes, 0, 0, 10);
  const t1 = writes.filter(w => w.buffer.label === 'dynamic transforms');
  assert.deepEqual(t1.map(w => [w.offset / TRANSFORM_BYTES, w.size]), [[5, 32], [150, 32], [7, 32]]);
  assert.equal(set.transformsUploaded, 3);
  writes.length = 0;
  // bulk: one range for [10, 210)
  markDirtyRange(set, 10, 200);
  markDirty(set, 250);
  prepareDynamic(set, arena, planes, 0, 0, 10);
  const t2 = writes.filter(w => w.buffer.label === 'dynamic transforms');
  assert.equal(t2.length, 1);
  assert.equal(t2[0].offset, 10 * TRANSFORM_BYTES);
  assert.equal(t2[0].size, 241 * TRANSFORM_BYTES);
  assert.equal(set.transformsUploaded, 201);
});

test('dynamic set: culling, state sort, run merging into instanced draws, draw order', () => {
  const { device } = fakeDevice();
  const { arena, materials } = fakeContent();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 2, 2);
  const a = spawnDynamic(set, arena, materials, 1); // two submeshes: opaque + blend
  const b = spawnDynamic(set, arena, materials, 0);
  const c = spawnDynamic(set, arena, materials, 1);
  const hidden = spawnDynamic(set, arena, materials, 0);
  const behind = spawnDynamic(set, arena, materials, 0);
  set.transforms[a * 8] = -2; set.transforms[c * 8] = 2; set.transforms[c * 8 + 2] = -5;
  set.transforms[behind * 8 + 2] = 40; // behind the camera at z = 10
  set.visible[hidden] = 0;
  for (const h of [a, b, c, hidden, behind]) markDirty(set, h);
  assert.ok(set.capacity >= 5 && set.itemCapacity >= 7, 'grew on spawn');
  prepareDynamic(set, arena, frustum(), 0, 0, 10);
  assert.equal(set.culled, 1);
  // visible items: a(2), b(1), c(2) = 5; opaque geometry 0 (b), opaque geometry 1 (a, c) merged,
  // blend geometry 2 (c far first, then a): adjacent equal state, so one instanced draw in back-to-front order
  assert.equal(set.visibleItems, 5);
  const draws = [];
  for (let i = 0; i < set.list.count; i++) {
    const o = i * DRAW_FIELDS;
    draws.push([set.list.data[o + D_GEOMETRY], set.list.data[o + D_FIRST_INSTANCE], set.list.data[o + D_INSTANCE_COUNT]]);
  }
  assert.deepEqual(draws, [[0, 0, 1], [1, 1, 2], [2, 3, 2]]);
  assert.equal(set.opaqueEnd, 2);
  // draw order maps instance_index → record; the blended item of c (farther) comes before a's
  const recordOf = (h: number, sub: number): number => set.firstItem[h] + sub;
  assert.equal(set.drawOrder[3], recordOf(c, 1));
  assert.equal(set.drawOrder[4], recordOf(a, 1));
  // records point at their instance's transform slot
  for (const h of [a, b, c]) for (let s = 0; s < set.itemCount[h]; s++) assert.equal(set.recordsU32[recordOf(h, s) * INSTANCE_FLOATS + I_TRANSFORM], h);
  assert.equal(set.triangles, 12 + 20 * 2 + 10 * 2);
});

test('dynamic set: under an orthographic camera blended items sort far to near along the view axis, not by distance from the eye', () => {
  const { device } = fakeDevice();
  const { arena, materials } = fakeContent();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 2, 2);
  // Eye at z = 10 looking along −Z. A: 12.53 m from the eye, 11 m deep; B: 12.5 m from the eye, 12.5 m deep.
  const a = spawnDynamic(set, arena, materials, 1), b = spawnDynamic(set, arena, materials, 1);
  set.transforms[a * 8] = 6; set.transforms[a * 8 + 2] = -1;
  set.transforms[b * 8 + 2] = -2.5;
  markDirty(set, a); markDirty(set, b);
  const view = mat4.lookAt(mat4.create(), [0, 0, 10], [0, 0, 0], [0, 1, 0]);
  const planes = mat4.frustumPlanes(new Float32Array(24), mat4.mul(mat4.create(), mat4.orthographicReverseZ(mat4.create(), -10, 10, -10, 10, 0.1, 100), view));
  // Both opaque submeshes merge into one draw of two instances (order 0–1); the blended ones follow (2–3).
  const blended = (): number[] => [set.drawOrder[2], set.drawOrder[3]];
  const recordOf = (h: number): number => set.firstItem[h] + 1;
  prepareDynamic(set, arena, planes, 0, 0, 10, false, 0, 0, -1);
  assert.equal(set.visibleItems, 4);
  assert.deepEqual(blended(), [recordOf(b), recordOf(a)], 'B is deeper: drawn first');
  // By distance from the eye (perspective) A is the farther one.
  prepareDynamic(set, arena, planes, 0, 0, 10);
  assert.deepEqual(blended(), [recordOf(a), recordOf(b)]);
});

test('dynamic set: tint updates every record of the instance and uploads only that range', () => {
  const { device, writes } = fakeDevice();
  const { arena, materials } = fakeContent();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 8, 8);
  spawnDynamic(set, arena, materials, 0);
  const h = spawnDynamic(set, arena, materials, 1);
  prepareDynamic(set, arena, frustum(), 0, 0, 10);
  writes.length = 0;
  setDynamicTint(set, h, 0.25, 0.5, 0.75, 1);
  prepareDynamic(set, arena, frustum(), 0, 0, 10);
  const r = writes.filter(w => w.buffer.label === 'dynamic records');
  assert.deepEqual(r.map(w => [w.offset / INSTANCE_BYTES, w.size / INSTANCE_BYTES]), [[1, 2]]);
  for (let s = 0; s < 2; s++) assert.deepEqual(Array.from(set.records.subarray((1 + s) * INSTANCE_FLOATS + I_TINT, (1 + s) * INSTANCE_FLOATS + I_TINT + 4)), [0.25, 0.5, 0.75, 1]);
});

test('spawn fails at load for meshes that were merged away or have too many submeshes', () => {
  const { device } = fakeDevice();
  const { arena, materials } = fakeContent();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 4);
  (arena.uploaded as Uint8Array)[1] = 0;
  assert.throws(() => spawnDynamic(set, arena, materials, 1), /merged into static geometry/);
  (arena.uploaded as Uint8Array)[1] = 1;
  (arena.submeshCount as Uint16Array)[1] = 300;
  assert.throws(() => spawnDynamic(set, arena, materials, 1), /255/);
});

test('dynamic set: the same spawns, removals, material changes and frames give every draw the same order', () => {
  // The engine does not fix the order of the instances inside an instanced draw (where two interpenetrate, it decides
  // which shows at equal depth), but the calls alone decide it: two sets given the same calls list their instances in
  // the same order, frame after frame. Both backends list through this code (engine-scene.ts spawns, lifecycle.ts
  // releases, both renderers call prepareDynamicAt), so on either one the same calls draw the same image.
  const { arena } = fakeArena([1, 2, 1, 3], [2, 6]);
  const materials = fakeMaterials();
  const att = createAttachments();
  const play = (): { frames: number[][][]; reordered: boolean; reused: number; grew: boolean } => {
    const { device } = fakeDevice();
    // Room for 8 instances: the spawns grow it, and the list is rebuilt then.
    const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 8, 8);
    let seed = 0x5eed;
    const next = (n: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 2 ** 32 * n); };
    const live: number[] = [], frames: number[][][] = [];
    let reordered = false, reused = 0, made = 0;
    for (let f = 0; f < 60; f++) {
      for (let k = next(6); k > 0; k--) {
        const mesh = next(4), slot = spawnDynamic(set, arena, materials, mesh, next(5) === 0 ? { materials: [next(2) === 0 ? 2 : 4] } : undefined);
        if (slot < made) reused++; else made = slot + 1;
        set.transforms[slot * 8] = next(9) - 4; set.transforms[slot * 8 + 2] = -next(5);
        markDirty(set, slot);
        live.push(set.handles[slot]);
      }
      for (let k = next(4); k > 0 && live.length > 0; k--) despawnDynamic(set, live.splice(next(live.length), 1)[0]);
      // Another material on a live instance's first submesh: its item moves to that state's draw.
      if (live.length > 0 && next(3) === 0) {
        const slot = liveSlot(set, live[next(live.length)]);
        rewriteDynamic(set, arena, materials, slot, { materials: [next(2) === 0 ? 2 : 4] });
      }
      flushRemovals(set, arena, att);
      prepareDynamic(set, arena, frustum(), 0, 0, 10);
      const draws: number[][] = [];
      for (let d = 0; d < set.list.count; d++) {
        const o = d * DRAW_FIELDS, first = set.list.data[o + D_FIRST_INSTANCE], n = set.list.data[o + D_INSTANCE_COUNT];
        const slots = Array.from(set.drawOrder.subarray(first, first + n), it => set.recordsU32[it * INSTANCE_FLOATS + I_TRANSFORM]);
        if (slots.some((s, i) => i > 0 && s < slots[i - 1])) reordered = true;
        draws.push([set.list.data[o + D_GEOMETRY], ...slots]);
      }
      frames.push(draws);
    }
    return { frames, reordered, reused, grew: set.capacity > 8 };
  };
  const first = play(), second = play();
  assert.ok(first.reordered && first.reused > 20 && first.grew, `the calls reorder draws (${first.reordered}), reuse slots (${first.reused}) and grow the set (${first.grew})`);
  assert.ok(first.frames.flat().length > 200, 'draws in every frame');
  for (let f = 0; f < first.frames.length; f++) assert.deepEqual(second.frames[f], first.frames[f], `frame ${f}: every draw in the same order`);
});

test('dynamic set: hiding, moving and culling instances keep the order of the rest of their draw', () => {
  // The order inside an instanced draw is not spawn order and the engine does not fix it (docs/guides/
  // scenes-and-instances.md): a spawn into an earlier draw moves the first instance of each later draw to its end.
  // Only spawns, removals and material changes move it, never visibility, transforms or the camera.
  const { device } = fakeDevice();
  const { arena, materials } = fakeContent();
  // Room for every item, so no growth rebuilds the list in spawn order.
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 16, 32);
  // Mesh 0 and mesh 1 spawned in turn, each placed apart along x: mesh 1's opaque draw (geometry 1) comes after mesh
  // 0's, so every spawn of mesh 0 reorders it.
  const spawned: number[] = [];
  for (let i = 0; i < 8; i++) for (const mesh of [0, 1]) {
    const h = spawnDynamic(set, arena, materials, mesh);
    set.transforms[h * 8] = i - 4;
    set.transforms[h * 8 + 1] = mesh;
    markDirty(set, h);
    if (mesh === 1) spawned.push(h);
  }
  const drawOf = (planes: Float32Array): number[] => {
    prepareDynamic(set, arena, planes, 0, 0, 10);
    const o = 1 * DRAW_FIELDS, first = set.list.data[o + D_FIRST_INSTANCE], n = set.list.data[o + D_INSTANCE_COUNT];
    assert.equal(set.list.data[o + D_GEOMETRY], 1);
    return Array.from(set.drawOrder.subarray(first, first + n), it => set.recordsU32[it * INSTANCE_FLOATS + I_TRANSFORM]);
  };
  const before = drawOf(frustum());
  assert.deepEqual([...before].sort((x, y) => x - y), spawned, 'every instance of mesh 1 in its draw');
  assert.notDeepEqual(before, spawned, 'not in spawn order');
  const hidden = new Set([before[3], before[6]]);
  for (const h of hidden) set.visible[h] = 0;
  for (const h of [before[0], before[4], before[7]]) { set.transforms[h * 8 + 2] = -3; markDirty(set, h); }
  // Behind both cameras: culled.
  hidden.add(before[5]);
  set.transforms[before[5] * 8 + 2] = 40;
  markDirty(set, before[5]);
  const view = mat4.lookAt(mat4.create(), [3, 4, 12], [0, 1, 0], [0, 1, 0]);
  const turned = mat4.frustumPlanes(new Float32Array(24), mat4.mul(mat4.create(), mat4.perspectiveReverseZ(mat4.create(), Math.PI / 2, 1, 0.1), view));
  assert.deepEqual(drawOf(turned), before.filter(h => !hidden.has(h)), 'the order of the instances still drawn');
  assert.equal(set.culled, 2, 'both items of the instance behind the camera');
});

test('dynamic set: the cull keeps exactly the scattered instances whose spheres touch the frustum', () => {
  // The cull loop has no branch on its outcome (it reads signs); this compares it with the plain
  // comparison on instances scattered in and out of view in no order, hidden ones, scales that
  // are zero, negative and large, and spheres resting exactly on a plane.
  const { device } = fakeDevice();
  const { arena, materials } = fakeContent();
  const N = 4000;
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, N, N);
  const planes = frustum();
  let seed = 7;
  const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  const slots: number[] = [];
  for (let i = 0; i < N; i++) {
    const h = spawnDynamic(set, arena, materials, 0);
    slots.push(h);
    const o = h * 8;
    set.transforms[o] = (rnd() - 0.5) * 60; set.transforms[o + 1] = (rnd() - 0.5) * 60; set.transforms[o + 2] = (rnd() - 0.5) * 60;
    set.transforms[o + 3] = i % 11 === 0 ? 0 : i % 13 === 0 ? -1.5 : i % 17 === 0 ? 25 : 0.5 + rnd();
    if (i % 7 === 0) set.visible[h] = 0;
    markDirty(set, h);
  }
  // On a plane exactly: centre on the left plane's zero set with radius 0 (distance 0, not below −0), and the camera position.
  const edge = slots[1], eye = slots[2];
  set.transforms.set([0, 0, 10, 0], eye * 8);
  set.transforms.set([-3, 0, 7, 0], edge * 8); // the 90° frustum's left plane passes through (−3, 0, 7) from the eye at z = 10
  const radius = arena.cullRadius[0];
  const expected: number[] = [];
  let culled = 0;
  for (const h of slots) {
    if (set.visible[h] === 0) continue;
    const o = h * 8, x = set.transforms[o], y = set.transforms[o + 1], z = set.transforms[o + 2], r = -radius * set.transforms[o + 3];
    let inside = true;
    for (let p = 0; p < 5; p++) if (planes[p * 4] * x + planes[p * 4 + 1] * y + planes[p * 4 + 2] * z + planes[p * 4 + 3] < r) inside = false;
    if (inside) expected.push(set.firstItem[h]); else culled++;
  }
  prepareDynamic(set, arena, planes, 0, 0, 10);
  assert.ok(expected.length > N / 20 && culled > N / 20, `a mixed set: ${expected.length} in view, ${culled} culled`);
  assert.equal(set.visibleItems, expected.length);
  assert.equal(set.culled, culled);
  assert.deepEqual(Array.from(set.drawOrder.subarray(0, set.visibleItems)), expected, 'the items in view, in spawn order');
  assert.equal(set.list.count, 1, 'one state, one instanced draw');
  assert.equal(set.list.data[D_INSTANCE_COUNT], expected.length);
  assert.equal(set.triangles, (arena.geometry.indexCount[0] / 3) * expected.length);
});

test('reusing items refreshes user words and visibility of sampled targets', () => {
  const { device } = fakeDevice(), { arena, materials } = fakeContent();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 2, 4);
  set.targetMaterials = new Uint32Array([0, 1]);
  set.targetBits = new Uint32Array(1);
  const slot = spawnDynamic(set, arena, materials, 1, { user: [1, 2, 3], visibility: 1 });
  const item = set.firstItem[slot];
  for (const user of [[4, 5, 6], undefined]) {
    despawnDynamic(set, set.handles[slot]);
    flushRemovals(set, arena, createAttachments());
    assert.equal(spawnDynamic(set, arena, materials, 1, { user, visibility: 2 }), slot);
    assert.equal(set.firstItem[slot], item);
    for (const it of [item, set.itemNext[item]]) {
      const o = it * INSTANCE_FLOATS + I_USER;
      assert.deepEqual([...set.records.subarray(o, o + 3)], user ?? [0, 0, 0]);
    }
    assert.equal(set.targetBits[0], 3);
  }
});
