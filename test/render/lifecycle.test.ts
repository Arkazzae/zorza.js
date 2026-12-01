// Instance lifecycle in the dynamic set (ARCHITECTURE §15): handles and the
// flush point, slot reuse before growth, the sorted list kept consistent
// under mixed churn (against a fresh rebuild every frame) and under rewrites
// in place with other materials (against a fresh set every frame), the order
// of blended items at one distance (against a fresh set on the same slots
// every frame), shadow invalidation records, and the steady-churn acceptance
// run (churn-probe.ts in a child process with --expose-gc: 50 000 instances,
// 2 000 despawned and spawned per frame for 600 frames).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BLEND_MOVES, createDynamicSet, despawnDynamic, handleEpoch, isAliveSince, itemOf, liveSlot, markDirty, MAX_GENERATION, NULL_SLOT, prepareDynamic,
  REMOVED_SPHERES, rewriteDynamic, S_GEN, S_STATE, setDynamicTint, setDynamicVisible, SLOT_INFO, spawnDynamic, type DynamicSet,
} from '../../src/render/dynamic-draws.ts';
import { createAttachments } from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { D_BIND_GROUP, D_GEOMETRY, D_FIRST_INSTANCE, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../../src/render/draw-list.ts';
import { INSTANCE_FLOATS, I_MATERIAL, I_TINT } from '../../src/render/instance-layout.ts';
import { handleSplit } from '../../src/core/handle.ts';
import { countingDevice, fakeContent, fakeMaterials, frustum } from './fakes.ts';

const probe = fileURLToPath(new URL('./churn-probe.ts', import.meta.url));

test('handles: dead at despawn, slot freed at the flush, reused before storage grows, every dead call a no-op', () => {
  const { arena, materials } = fakeContent([1, 2]);
  const { device } = countingDevice();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 8);
  const att = createAttachments();
  // The slot first: a spawn that grows storage replaces set.handles.
  const spawn = (mesh = 0): number => { const slot = spawnDynamic(set, arena, materials, mesh); return set.handles[slot]; };
  const handleSlot = (h: number): number => h & set.slotMask;
  const a = spawn(), b = spawn(1), c = spawn();
  assert.ok(a > 0 && b > 0 && c > 0);
  assert.notEqual(handleSlot(a), NULL_SLOT);
  assert.equal(liveSlot(set, 0), -1, '0 is never a live handle');
  assert.equal(liveSlot(set, handleSlot(a)), -1, 'a bare slot index is not a handle');
  assert.equal(liveSlot(set, NaN), -1);
  assert.equal(liveSlot(set, a + 0.5), -1);
  assert.ok(despawnDynamic(set, b));
  assert.equal(liveSlot(set, b), -1, 'dead at once');
  assert.ok(!despawnDynamic(set, b), 'twice: no-op');
  assert.equal(set.alive, 2);
  // Before the flush the slot is not free: a spawn takes another one.
  const d = spawn(1);
  assert.notEqual(handleSlot(d), handleSlot(b));
  const capacity = set.capacity;
  flushRemovals(set, arena, att);
  assert.equal(set.freeCount, 1);
  // After it, the same kind reuses b's slot and items (newer generation), before storage grows.
  const e = spawn(1);
  assert.equal(handleSlot(e), handleSlot(b));
  assert.notEqual(e, b);
  assert.equal(liveSlot(set, b), -1, 'the old handle stays dead');
  assert.equal(set.capacity, capacity);
  // Writes through dead handles are no-ops at the scene level (liveSlot < 0); visible state is per slot.
  setDynamicTint(set, handleSlot(e), 0.5, 0.5, 0.5, 1);
  assert.equal(set.tint[handleSlot(e) * 4], 0.5);
  // A reused slot starts like a new one: identity transform, default tint, visible.
  setDynamicVisible(set, arena, handleSlot(c), false);
  despawnDynamic(set, c);
  flushRemovals(set, arena, att);
  const f = spawn();
  const s = handleSlot(f), o = s * 8;
  assert.deepEqual(Array.from(set.transforms.subarray(o, o + 8)), [0, 0, 0, 1, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(set.tint.subarray(s * 4, s * 4 + 4)), [1, 1, 1, 1]);
  assert.equal(set.visible[s], 1);
  // Generations wrap after genLimit reuses of one slot, skipping 0, and the wrap is counted; handles stay below 2^30.
  assert.equal(set.slotBits, handleSplit(65535).slotBits, 'the default split: 16 slot bits');
  assert.equal(set.genLimit, 16383);
  let h = f;
  for (let k = 0; k < set.genLimit + 3; k++) {
    despawnDynamic(set, h);
    flushRemovals(set, arena, att);
    h = spawn();
    assert.ok(h > 0 && h < 2 ** 30 && h >>> set.slotBits >= 1);
  }
  assert.equal(set.wraps, 1);
  // maxInstances moves the split: fewer instances, more generations.
  const small = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 8, 1000);
  assert.deepEqual([small.slotBits, small.genLimit], [10, 2 ** 20 - 1]);
  const big = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 8, 1_000_000);
  assert.deepEqual([big.slotBits, big.genLimit], [20, 1023]);
  for (let k = 0; k < 1000; k++) spawnDynamic(small, arena, materials, 0);
  assert.throws(() => spawnDynamic(small, arena, materials, 0), /maxInstances/);
});

test('epochs: a handle kept across a wrap of its slot is told apart from the later instance that repeats it', () => {
  const { arena, materials } = fakeContent([1]);
  const { device } = countingDevice();
  // The most slots a set allows (24 slot bits) leaves 6 generation bits: handles repeat after 63 reuses.
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 8, 2 ** 24 - 1);
  assert.equal(set.genLimit, 63);
  const att = createAttachments();
  const spawn = (): number => { const slot = spawnDynamic(set, arena, materials, 0); return set.handles[slot]; };
  const cycle = (h: number): number => { despawnDynamic(set, h); flushRemovals(set, arena, att); return spawn(); };
  const kept = spawn();
  const keptEpoch = handleEpoch(set, kept);
  assert.equal(keptEpoch, 0);
  assert.ok(isAliveSince(set, kept, keptEpoch));
  assert.ok(!isAliveSince(set, kept, keptEpoch + 1), 'another epoch is another instance');
  let h = kept;
  const seen: number[] = [];
  for (let k = 0; k < set.genLimit - 1; k++) {
    h = cycle(h);
    seen.push(h);
    assert.ok(!set.handles.includes(kept), 'no handle repeats before the wrap');
    assert.equal(liveSlot(set, kept), -1);
    assert.ok(!isAliveSince(set, kept, keptEpoch));
    assert.equal(handleEpoch(set, kept), -1, 'dead handle: no epoch');
  }
  assert.equal(new Set(seen).size, set.genLimit - 1);
  // The genLimit-th reuse wraps: the slot's new instance gets exactly the kept handle.
  h = cycle(h);
  assert.equal(h, kept, 'the handle repeats after genLimit reuses');
  assert.equal(set.wraps, 1);
  assert.ok(liveSlot(set, kept) >= 0, 'isAlive alone cannot tell (the documented limit)');
  assert.ok(!isAliveSince(set, kept, keptEpoch), 'the epoch can');
  assert.equal(handleEpoch(set, h), keptEpoch + 1);
  assert.ok(isAliveSince(set, h, handleEpoch(set, h)));
  // Several wraps later the pair still matches only its own instance.
  for (let k = 0; k < 3 * set.genLimit; k++) h = cycle(h);
  assert.equal(h, kept);
  assert.equal(handleEpoch(set, h), keptEpoch + 4);
  assert.equal(set.wraps, 4);
  for (const e of [keptEpoch, keptEpoch + 1, keptEpoch + 2, keptEpoch + 3, -1, 0.5, NaN]) assert.ok(!isAliveSince(set, h, e));
  // After MAX_GENERATION spawns into one slot its count starts again in epoch 0, where the handle's
  // generation goes on: the next handle differs from the last one (2^31 − 1 is 1 modulo 63, so a
  // restart at 1 would have repeated it), handles stay below 2^30, and the sequence keeps its period.
  const slot = h & set.slotMask;
  despawnDynamic(set, h); flushRemovals(set, arena, att);
  set.slotInfo[slot * SLOT_INFO + S_GEN] = MAX_GENERATION - 1;
  h = spawn();
  assert.equal(set.slotInfo[slot * SLOT_INFO + S_GEN], MAX_GENERATION);
  assert.ok(isAliveSince(set, h, handleEpoch(set, h)));
  const last = h;
  h = cycle(h);
  assert.notEqual(h, last, 'the restart does not repeat the previous handle');
  assert.equal(h >>> set.slotBits, (last >>> set.slotBits) % set.genLimit + 1);
  assert.ok(h > 0 && h < 2 ** 30 && liveSlot(set, last) === -1);
  assert.equal(handleEpoch(set, h), 0);
  assert.ok(isAliveSince(set, h, 0));
  const after: number[] = [h];
  for (let k = 0; k < set.genLimit - 1; k++) after.push(h = cycle(h));
  assert.equal(new Set(after).size, set.genLimit, 'still genLimit distinct handles before one repeats');
  assert.equal(cycle(h), after[0]);
});

test('epochs at the default split: 16 383 reuses before a wrap, the epoch counts them', () => {
  const { arena, materials } = fakeContent([1]);
  const { device } = countingDevice();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 8);
  const att = createAttachments();
  const spawn = (): number => { const slot = spawnDynamic(set, arena, materials, 0); return set.handles[slot]; };
  const kept = spawn(), epoch = handleEpoch(set, kept);
  let h = kept;
  for (let k = 0; k < set.genLimit; k++) { despawnDynamic(set, h); flushRemovals(set, arena, att); h = spawn(); }
  assert.equal(h, kept);
  assert.ok(liveSlot(set, kept) >= 0 && !isAliveSince(set, kept, epoch));
  assert.equal(handleEpoch(set, h), 1);
});

test('the sorted list stays consistent under mixed churn (kinds with several submeshes, blended ones, material overrides): every live item listed once in its key segment, exactly the live items in view drawn', () => {
  // Six kinds: submesh counts 1, 3, 1, 2, 1, 2; geometry 3 and 9 blended.
  const { arena, materials } = fakeContent([1, 3, 1, 2, 1, 2], [3, 9]);
  const { device } = countingDevice();
  const planes = frustum(30);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 64, 64);
  const att = createAttachments();
  let x = 77;
  const rand = (n: number): number => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) % n; };
  const live: number[] = [];
  const kind = new Map<number, number>();
  const override = [{ materials: [1] }, { materials: [0, 1, 0] }];
  const spawnOne = (): void => {
    const k = rand(6), over = k === 0 && rand(3) === 0 ? override[0] : k === 1 && rand(3) === 0 ? override[1] : undefined;
    const slot = spawnDynamic(set, arena, materials, k, over);
    const t = set.transforms, o = slot * 8;
    t[o] = rand(40) - 20; t[o + 1] = rand(20) - 10; t[o + 2] = rand(20) - 10;
    markDirty(set, slot);
    live.push(set.handles[slot]);
    kind.set(set.handles[slot], k);
  };
  for (let i = 0; i < 300; i++) spawnOne();
  for (let frame = 0; frame < 300; frame++) {
    const n = rand(40);
    for (let k = 0; k < n && live.length > 0; k++) {
      const i = rand(live.length);
      despawnDynamic(set, live[i]);
      live[i] = live[live.length - 1]; live.pop();
    }
    const m = rand(45) + (live.length < 200 ? 20 : 0);
    for (let k = 0; k < m; k++) spawnOne();
    flushRemovals(set, arena, att);
    prepareDynamic(device, set, arena, planes, 0, 0, 30);
    check(set, live.length, planes);
  }
  assert.ok(set.rebuilds < 30, `${set.rebuilds} full rebuilds in 300 frames`);
});

/** Segments sorted and consistent, every live item listed once at its recorded place, and the drawn items exactly the live ones in view. */
function check(set: DynamicSet, alive: number, planes: Float32Array): void {
  let prevKey = -1;
  for (let s = 0; s < set.segCount; s++) {
    assert.ok(set.segKey[s] > prevKey, 'segment keys ascend');
    prevKey = set.segKey[s];
    const start = s === 0 ? 0 : set.segEnd[s - 1];
    for (let p = start; p < set.segEnd[s]; p++) {
      const it = set.sortedSolid[p];
      assert.equal(set.itemKey[it], set.segKey[s], 'item in its key segment');
      assert.equal(set.itemPos[it], p);
    }
  }
  assert.equal(set.segCount === 0 ? 0 : set.segEnd[set.segCount - 1], set.solidCount);
  for (let p = 0; p < set.blendCount; p++) assert.equal(set.itemPos[set.blendItems[p]], p);
  let liveItems = 0, inView = 0;
  for (let slot = 1; slot < set.count; slot++) {
    if (set.handles[slot] === 0) continue;
    // In view: the unit bounding sphere (scale 1) against the five planes, counted independently of the cull loop.
    const o = slot * 8, x = set.transforms[o], y = set.transforms[o + 1], z = set.transforms[o + 2];
    let visible = true;
    for (let p = 0; p < 5; p++) if (planes[p * 4] * x + planes[p * 4 + 1] * y + planes[p * 4 + 2] * z + planes[p * 4 + 3] < -1) visible = false;
    for (let s = 0; s < set.itemCount[slot]; s++) {
      const it = itemOf(set, slot, s);
      assert.equal(set.itemInstance[it], slot);
      assert.ok(set.itemPos[it] >= 0, 'live items are listed');
      liveItems++;
      if (visible) inView++;
    }
  }
  assert.equal(set.visibleItems, inView, 'drawn items = live items in view');
  assert.equal(set.alive, alive);
  let holes = 0;
  for (let it = 0; it < set.itemTotal; it++) if (set.itemPos[it] >= 0 && set.itemInstance[it] === NULL_SLOT) holes++;
  assert.equal(holes, set.holes, 'hole count');
  assert.equal(set.solidCount + set.blendCount, liveItems + holes);
  // Drawn items as (geometry, slot): the same multiset as the live instances in view; runs fully merged.
  const drawn: string[] = [];
  const d = set.list.data;
  for (let i = 0; i < set.list.count; i++) {
    const o = i * DRAW_FIELDS;
    for (let k = 0; k < d[o + D_INSTANCE_COUNT]; k++) drawn.push(`${d[o + D_GEOMETRY]}:${set.itemInstance[set.drawOrder[d[o + D_FIRST_INSTANCE] + k]]}`);
  }
  assert.equal(drawn.length, set.visibleItems);
  assert.equal(new Set(drawn).size, drawn.length, 'no item drawn twice');
  for (const e of drawn) assert.notEqual(Number(e.split(':')[1]), NULL_SLOT, 'no removed item drawn');
}

/**
 * What a prepared set draws, in order, with the pipeline variant, texture set and geometry of each
 * draw and the place, material and tint of each instance. An opaque or mask draw is one line with
 * its instances sorted, since a segment keeps its items in no order. Blended items are one line
 * each, as drawn: far to near, and the submeshes of one instance, which tie in distance, in the
 * mesh's submesh order.
 */
function drawsOf(set: DynamicSet): string[] {
  const out: string[] = [], d = set.list.data, tr = set.transforms;
  for (let i = 0; i < set.list.count; i++) {
    const o = i * DRAW_FIELDS, first = d[o + D_FIRST_INSTANCE], n = d[o + D_INSTANCE_COUNT];
    const state = `pipeline ${d[o + D_PIPELINE]} textures ${d[o + D_BIND_GROUP]} geometry ${d[o + D_GEOMETRY]}`;
    const members: string[] = [];
    for (let k = 0; k < n; k++) {
      const it = set.drawOrder[first + k], t = set.itemInstance[it] * 8, r = it * INSTANCE_FLOATS;
      const at = `(${tr[t]} ${tr[t + 1]} ${tr[t + 2]})`;
      const member = `${at} material ${set.recordsU32[r + I_MATERIAL]} tint ${set.records[r + I_TINT]}`;
      if (i < set.opaqueEnd) { members.push(member); continue; }
      out.push(`blend ${member} ${state}`);
    }
    if (i < set.opaqueEnd) out.push(`solid ${state} from ${first}: ${members.sort().join(', ')}`);
  }
  return out;
}

test('a rewrite in place with other materials moves the items to their new keys: the draws and their order equal a fresh set\'s, also once the slot is reused', () => {
  // Kinds: 0 one opaque submesh; 1 three, the middle one blended; 2 one blended; 3 two opaque.
  const { arena } = fakeContent([1, 3, 1, 2], [2, 4]);
  const materials = fakeMaterials();
  const { device } = countingDevice();
  const planes = frustum(30);
  const make = (): DynamicSet => createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 64, 64);
  const set = make();
  const att = createAttachments();
  let x = 4711;
  const rand = (n: number): number => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) % n; };
  // For any kind: entries beyond a mesh's submeshes are not read, and a submesh without one keeps the mesh's own.
  const overrides: (readonly number[] | undefined)[] = [undefined, [2], [1], [3], [0], [4], [0, 0, 0], [1, 1, 1], [2, 3, 1], [0, 2]];
  interface Thing { handle: number; kind: number; materials: readonly number[] | undefined; tint: number[]; at: number[]; ahead: boolean }
  const things: Thing[] = [];
  let serial = 0;
  const place = (s: DynamicSet, slot: number, at: number[]): void => { s.transforms.set(at, slot * 8); markDirty(s, slot); };
  const spawnAs = (kind: number, mats: readonly number[] | undefined, ahead = false): Thing => {
    // Every instance at its own distance from the eye (0, 0, 30), a centimetre from the next, so blended items
    // sort far to near the same way in any set; up to 69° off the view axis in yaw and pitch (the frustum's
    // half angle is 45°), or within 29° of it for an instance that has to be in view.
    const dist = 4 + 0.01 * serial++, spread = ahead ? 500 : 1200;
    const yaw = (rand(2 * spread + 1) - spread) / 1000, pitch = (rand(2 * spread + 1) - spread) / 1000;
    const at = [dist * Math.sin(yaw) * Math.cos(pitch), dist * Math.sin(pitch), 30 - dist * Math.cos(yaw) * Math.cos(pitch)];
    const tint = [(1 + rand(4)) / 4, 1, 1, 1];
    const slot = spawnDynamic(set, arena, materials, kind, { materials: mats, tint });
    place(set, slot, at);
    const thing = { handle: set.handles[slot], kind, materials: mats, tint, at, ahead: Math.abs(yaw) <= 0.5 && Math.abs(pitch) <= 0.5 };
    things.push(thing);
    return thing;
  };
  const spawnOne = (): Thing => spawnAs(rand(4), rand(4) === 0 ? overrides[rand(overrides.length)] : undefined);
  const rewrite = (t: Thing, mats: readonly number[] | undefined, tint = t.tint): void => {
    const slot = liveSlot(set, t.handle);
    rewriteDynamic(set, arena, materials, slot, { materials: mats, tint });
    // A rewrite starts from the identity transform, as a spawn does.
    place(set, slot, t.at);
    t.materials = mats; t.tint = tint;
  };
  const remove = (t: Thing): void => { despawnDynamic(set, t.handle); things.splice(things.indexOf(t), 1); };
  /** A set that never held anything else: the same instances spawned once, in the same order. */
  const fresh = (): DynamicSet => {
    const f = make();
    for (const t of things) place(f, spawnDynamic(f, arena, materials, t.kind, { materials: t.materials, tint: t.tint }), t.at);
    prepareDynamic(device, f, arena, planes, 0, 0, 30);
    return f;
  };
  const frame = (label: string): void => {
    flushRemovals(set, arena, att);
    prepareDynamic(device, set, arena, planes, 0, 0, 30);
    assert.deepEqual(drawsOf(set), drawsOf(fresh()), label);
    check(set, things.length, planes);
  };
  /** An instance of `kind` with the mesh's own materials, in view (what is not drawn cannot differ). */
  const plain = (kind: number): Thing => things.find((t) => t.kind === kind && t.materials === undefined && t.ahead) as Thing;

  // The meshes' own materials only: a rewrite cannot change a key and does not look for one.
  for (let i = 0; i < 300; i++) spawnAs(rand(4), undefined);
  frame('after spawning');
  const rebuilds = set.rebuilds;
  const retint = (): void => {
    for (let k = 0; k < 40; k++) { const t = things[rand(things.length)]; rewrite(t, t.materials, [(1 + rand(4)) / 4, 1, 1, 1]); }
    assert.equal(set.listOps, 0, 'no list work for a tint');
  };
  retint();
  assert.ok(!set.overrides, 'no materials named so far: the rewrites took the short path');
  frame('tints only, every material the mesh\'s own');

  // One item through each move: to another opaque key, to mask, to the blend list and back to opaque.
  const a = plain(0);
  rewrite(a, [2]); frame('opaque to another opaque key');
  rewrite(a, [3]); frame('opaque to mask');
  rewrite(a, [1]); frame('mask to blend');
  rewrite(a, [0]); frame('blend to opaque');
  // A mesh whose own material is blended, made opaque and blended again.
  const b = plain(2);
  rewrite(b, [2]); frame('a blended mesh made opaque');
  rewrite(b, undefined); frame('and blended again');
  // Three submeshes (opaque, blended, opaque): only the overridden ones move.
  const c = plain(1);
  rewrite(c, [2]); frame('the first of three submeshes');
  rewrite(c, [0, 0, 0]); frame('the blended one of three made opaque');
  rewrite(c, undefined); frame('the mesh\'s own materials again');

  // The slot of a rewritten instance is of the kind of its new materials: a spawn of the plain mesh that takes
  // the slot later must not keep its items. Materials [2] change the key; [4] only the material, on the same texture set.
  for (const mats of [[2], [4]]) {
    const t = plain(0), slot = liveSlot(set, t.handle);
    assert.equal(set.freeCount, 0);
    rewrite(t, mats); frame(`rewritten with materials ${mats}`);
    remove(t); frame('and removed');
    assert.equal(liveSlot(set, spawnAs(0, undefined, true).handle), slot, 'the plain mesh takes the freed slot');
    frame(`the slot rewritten with materials ${mats}, reused by the plain mesh`);
  }
  // A spawn with the same materials finds the freed slot under their signature and keeps its items where they are.
  const e = plain(0), eSlot = liveSlot(set, e.handle);
  rewrite(e, [2]); remove(e); frame('rewritten with materials 2 and removed');
  assert.equal(liveSlot(set, spawnAs(0, [2], true).handle), eSlot);
  assert.equal(set.listOps, 0, 'no list work: the items are kept');
  frame('the slot reused with the same materials');
  // The bit a spawn of the plain mesh trusts (itemsMatch) follows the materials both ways. With the slot filed
  // under its new signature, only two colliding signatures would show a wrong bit in what is drawn.
  const ownMaterials = (t: Thing): number => set.slotInfo[liveSlot(set, t.handle) * SLOT_INFO + S_STATE] & 1;
  const d = plain(3);
  assert.equal(ownMaterials(d), 1);
  rewrite(d, [0, 2]); frame('the second of two submeshes');
  assert.equal(ownMaterials(d), 0, 'rewritten with materials: no longer the mesh\'s own');
  rewrite(d, undefined); frame('and with none');
  assert.equal(ownMaterials(d), 1, 'rewritten with none: the mesh\'s own again');

  // Spawned with other materials, rewritten with none: the mesh's own again.
  for (const [kind, mats] of [[3, [1]], [2, [2]], [1, [2, 3, 1]]] as const) {
    const t = spawnAs(kind, mats, true);
    frame(`kind ${kind} spawned with materials ${mats}`);
    rewrite(t, undefined); frame('rewritten with none');
    assert.equal(ownMaterials(t), 1);
  }
  for (let i = 0; i < 60; i++) spawnOne();
  frame('more spawned, some with other materials');

  // A tint alone moves nothing, whatever the materials.
  retint();
  frame('tints only');

  // A few rewrites per frame, to any of the overrides: each item moved on its own, never by a rebuild.
  for (let f = 0; f < 30; f++) {
    for (let k = 0; k < 12; k++) rewrite(things[rand(things.length)], overrides[rand(overrides.length)]);
    frame(`mixed rewrites, frame ${f}`);
  }
  assert.equal(set.rebuilds, rebuilds, 'no rebuild of the sorted list up to here');

  // With a rebuild already due (enough spawns in one frame), re-keyed items are left to it.
  while (!set.orderDirty) spawnOne();
  for (let k = 0; k < 20; k++) rewrite(things[rand(things.length)], overrides[rand(overrides.length)]);
  frame('rewrites while a rebuild is due');
  assert.equal(set.rebuilds, rebuilds + 1);

  // So many re-keyed items in one frame that moving them one by one would cost more than a rebuild: the list is rebuilt instead.
  for (const t of things) rewrite(t, overrides[rand(overrides.length)]);
  assert.ok(set.orderDirty, 'the list is left to a rebuild');
  frame('every instance rewritten in one frame');
  assert.equal(set.rebuilds, rebuilds + 2);

  // Rewritten instances come and go with the rest.
  for (let f = 0; f < 30; f++) {
    for (let k = rand(20); k > 0; k--) remove(things[rand(things.length)]);
    for (let k = rand(20); k > 0; k--) spawnOne();
    for (let k = 0; k < 12; k++) rewrite(things[rand(things.length)], overrides[rand(overrides.length)]);
    frame(`removals, spawns and rewrites, frame ${f}`);
  }
});

for (const capacity of [16, 70000]) test(`blended items at one distance draw in one order whatever the set held before: an instance's submeshes in their order, instances by slot (${capacity} slots)`, () => {
  // Kinds: 0 one blended submesh; 1 two blended; 2 three: blended, opaque, blended; 3 one opaque.
  const { arena } = fakeContent([1, 2, 3, 1], [0, 1, 2, 3, 5]);
  const materials = fakeMaterials();
  const { device } = countingDevice();
  const planes = frustum(10);
  // Beyond 65 536 slots the blend list is put in order by two sorts instead of one.
  const make = (): DynamicSet => createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, capacity, 16);
  // Four places around the view axis of the eye (0, 0, 10), all at exactly one distance from it: every blended item
  // ties with every other, so the order between them is the tie order alone. Slot s stands at places[s % 4].
  const places = [[-2, 0, 0], [2, 0, 0], [0, 2, 0], [0, -2, 0]];
  const placeAll = (set: DynamicSet): void => {
    for (let slot = 1; slot < set.count; slot++) if (set.handles[slot] !== 0) { set.transforms.set(places[slot % 4], slot * 8); markDirty(set, slot); }
  };
  /** The draw list as it is, and the draw order as (slot, geometry); within an opaque draw the members as a set. */
  const drawn = (set: DynamicSet): string[] => {
    const out: string[] = [], d = set.list.data;
    for (let i = 0; i < set.list.count; i++) {
      const o = i * DRAW_FIELDS, first = d[o + D_FIRST_INSTANCE], n = d[o + D_INSTANCE_COUNT];
      const members: string[] = [];
      for (let k = 0; k < n; k++) { const it = set.drawOrder[first + k]; members.push(`slot ${set.itemInstance[it]} geometry ${set.itemGeometry[it]}`); }
      if (i < set.opaqueEnd) members.sort();
      out.push(`${i < set.opaqueEnd ? 'solid' : 'blend'} pipeline ${d[o + D_PIPELINE]} textures ${d[o + D_BIND_GROUP]} geometry ${d[o + D_GEOMETRY]} from ${first}: ${members.join(', ')}`);
    }
    return out;
  };
  /** A set that held nothing else: what `set` holds, spawned on the same slots in slot order (free slots spawned and despawned). */
  const fresh = (set: DynamicSet): DynamicSet => {
    const f = make(), att = createAttachments();
    for (let slot = 1; slot < set.count; slot++) {
      const alive = set.handles[slot] !== 0, mats: number[] = [];
      for (let s = 0; alive && s < set.itemCount[slot]; s++) mats.push(set.recordsU32[itemOf(set, slot, s) * INSTANCE_FLOATS + I_MATERIAL]);
      assert.equal(spawnDynamic(f, arena, materials, alive ? set.mesh[slot] : 3, { materials: alive ? mats : undefined, visible: !alive || set.visible[slot] === 1 }), slot);
    }
    for (let slot = 1; slot < set.count; slot++) if (set.handles[slot] === 0) despawnDynamic(f, f.handles[slot]);
    flushRemovals(f, arena, att);
    placeAll(f);
    assert.equal(f.blendOrderDirty, false, 'spawned in slot order, the blend list is in order already');
    prepareDynamic(device, f, arena, planes, 0, 0, 10);
    return f;
  };
  const set = make(), att = createAttachments();
  const frame = (label: string): void => {
    placeAll(set);
    flushRemovals(set, arena, att);
    prepareDynamic(device, set, arena, planes, 0, 0, 10);
    assert.equal(set.blendOrderDirty, false, `${label}: nothing left to sort`);
    assert.deepEqual(drawn(set), drawn(fresh(set)), label);
  };

  // An instance of two blended submeshes keeps their order after an unrelated removal whose slot a spawn of its kind re-keys.
  const one = spawnDynamic(set, arena, materials, 0), two = spawnDynamic(set, arena, materials, 1);
  frame('fresh');
  const order = (): string[] => drawn(set).filter((l) => l.includes(`slot ${two} `)).map((l) => l.replace(/.*geometry (\d+) from.*/, '$1'));
  assert.deepEqual(order(), ['1', '2']);
  despawnDynamic(set, set.handles[one]);
  frame('the instance of one submesh removed');
  assert.equal(spawnDynamic(set, arena, materials, 1), one, 'its slot is re-keyed for two submeshes');
  frame('its slot reused by another kind');
  assert.deepEqual(order(), ['1', '2'], 'geometry 1 before geometry 2, as in a fresh set');
  // The opaque middle submesh of three made blended in place: listed after its neighbours, drawn between them.
  const three = spawnDynamic(set, arena, materials, 2);
  frame('an instance of three submeshes, the middle one opaque');
  rewriteDynamic(set, arena, materials, three, { materials: [1, 1, 1] });
  frame('its middle submesh made blended');
  // A lower slot's items made blended in place while the blend list ends with holes: listed after them, drawn first.
  rewriteDynamic(set, arena, materials, one, { materials: [0, 0] });
  frame('the first instance made opaque');
  const four = spawnDynamic(set, arena, materials, 1);
  frame('another instance of two blended submeshes, on a new slot');
  despawnDynamic(set, set.handles[four]);
  frame('removed: its items end the blend list as holes');
  rewriteDynamic(set, arena, materials, one, {});
  frame('the first instance blended again');

  const live = (): number[] => { const l: number[] = []; for (let s = 1; s < set.count; s++) if (set.handles[s] !== 0) l.push(s); return l; };
  // Removed in one frame and replaced by their own kind in the next, in the engine's order (the game's update spawns
  // and despawns, then the flush releases): after the list was sorted while it held the removed ones' items, the
  // reused slots' items are in their place, and nothing is sorted again.
  for (let k = 0; k < 12; k++) spawnDynamic(set, arena, materials, k % 3);
  frame('twelve more blended instances');
  const ownKind = (): number[] => live().filter((s) => set.mesh[s] !== 3 && (set.slotInfo[s * SLOT_INFO + S_STATE] & 1) !== 0);
  let gone: number[] = [];
  for (let f = 0; f < 6; f++) {
    for (const kind of gone) spawnDynamic(set, arena, materials, kind);
    if (f > 0) assert.equal(set.blendOrderDirty, false, `own-kind churn, frame ${f}: the reused slots' items are in place`);
    gone = [];
    for (let k = 0; k < 3; k++) { const l = ownKind(), s = l[(f * 7 + k * 5) % l.length]; gone.push(set.mesh[s]); despawnDynamic(set, set.handles[s]); }
    // Once: a blended item made opaque in place leaves the middle of the list, which is sorted in this frame, with holes in it.
    if (f === 0) { const s = ownKind().find((h) => set.mesh[h] === 0)!; rewriteDynamic(set, arena, materials, s, { materials: [0] }); assert.ok(set.blendOrderDirty); }
    frame(`own-kind churn, frame ${f}`);
  }

  // Churn of every kind, materials made blended or opaque in place, hidden and shown, storage growing, the list rebuilt.
  let x = 99;
  const rand = (n: number): number => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) % n; };
  const overrides: (readonly number[] | undefined)[] = [undefined, undefined, [1], [0], [1, 0, 1], [0, 1, 1], [1, 1, 1], [3, 1]];
  const rebuilds = set.rebuilds;
  for (let f = 0; f < 200; f++) {
    for (let k = rand(6); k > 0; k--) spawnDynamic(set, arena, materials, rand(4), { materials: overrides[rand(overrides.length)] });
    for (let k = rand(5); k > 0; k--) { const l = live(); if (l.length > 2) despawnDynamic(set, set.handles[l[rand(l.length)]]); }
    for (let k = rand(3); k > 0; k--) { const l = live(); rewriteDynamic(set, arena, materials, l[rand(l.length)], { materials: overrides[rand(overrides.length)] }); }
    for (let k = rand(3); k > 0; k--) { const l = live(), s = l[rand(l.length)]; setDynamicVisible(set, arena, s, set.visible[s] === 0); }
    // Now and then the lists are rebuilt (as when holes pile up): blended items are then listed in item order.
    if (rand(8) === 0) set.orderDirty = true;
    frame(`churn frame ${f}`);
  }
  if (capacity === 16) assert.ok(set.capacity > capacity + 1, `instance storage grew: ${set.capacity} slots`);
  assert.ok(set.rebuilds > rebuilds, `the list was rebuilt (${set.rebuilds - rebuilds} times)`);

  // Many blended items out of order in one frame: up to BLEND_MOVES are merged back one by one, more sort the whole list.
  const many: number[] = [];
  for (let k = 0; k < BLEND_MOVES + 30; k++) many.push(spawnDynamic(set, arena, materials, 0));
  frame('many more instances of one blended submesh');
  for (const n of [BLEND_MOVES - 20, BLEND_MOVES + 30]) {
    const some = many.slice(0, n);
    // Made opaque in place: each leaves the blend list, its last item moving into its place.
    for (const s of some) rewriteDynamic(set, arena, materials, s, { materials: [0] });
    frame(`${n} blended items made opaque`);
    // Blended again, the last slot first: each is listed after a later slot's.
    for (const s of some.reverse()) rewriteDynamic(set, arena, materials, s, { materials: [1] });
    assert.equal(set.blendMoveCount > BLEND_MOVES, n > BLEND_MOVES, `${n} items out of order: ${n > BLEND_MOVES ? 'sorted' : 'merged back'}`);
    frame(`${n} items blended again in reverse slot order`);
  }
});

test('a removed shadow caster leaves its bounding sphere for the shadow views; a moved one or too many refresh every view', () => {
  const { arena, materials } = fakeContent([1]);
  const { device } = countingDevice();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 200, 200);
  set.trackMoves = true;
  const att = createAttachments();
  const hs: number[] = [];
  for (let i = 0; i < 100; i++) {
    const slot = spawnDynamic(set, arena, materials, 0);
    set.transforms[slot * 8] = i; set.transforms[slot * 8 + 3] = 2;
    hs.push(set.handles[slot]);
  }
  prepareDynamic(device, set, arena, frustum(), 0, 0, 10);
  const epoch = set.epoch;
  despawnDynamic(set, hs[7]);
  flushRemovals(set, arena, att);
  assert.ok(set.epoch > epoch);
  assert.equal(set.removedCount, 1);
  assert.deepEqual(Array.from(set.removedSpheres.subarray(0, 4)), [7, 0, 0, 2]);
  assert.ok(!set.removedOverflow);
  // Moved in the same frame: its drawn position is unknown, so every view refreshes.
  set.transforms[liveSlot(set, hs[8]) * 8] = 50;
  markDirty(set, liveSlot(set, hs[8]));
  despawnDynamic(set, hs[8]);
  flushRemovals(set, arena, att);
  assert.ok(set.removedOverflow);
  set.removedOverflow = false; set.removedCount = 0;
  for (let i = 10; i < 10 + REMOVED_SPHERES + 1; i++) despawnDynamic(set, hs[i]);
  flushRemovals(set, arena, att);
  assert.ok(set.removedOverflow);
  // Hiding a caster is recorded like a removal (a hidden view member must refresh its views).
  set.removedOverflow = false; set.removedCount = 0;
  const hidden = liveSlot(set, hs[90]);
  setDynamicVisible(set, arena, hidden, false);
  assert.equal(set.removedCount, 1);
  assert.deepEqual(Array.from(set.removedSpheres.subarray(0, 4)), [90, 0, 0, 2]);
  setDynamicVisible(set, arena, hidden, true);
  assert.equal(set.removedCount, 1, 'showing records nothing');
  // A spawn into a reused slot always counts as moved for the shadow views.
  prepareDynamic(device, set, arena, frustum(), 0, 0, 10);
  const slot = spawnDynamic(set, arena, materials, 0);
  prepareDynamic(device, set, arena, frustum(), 0, 0, 10);
  assert.equal(set.moved[slot], 1);
});

test('despawn is O(1) and the flush O(1) per instance: their time per instance does not grow with the scene', (t) => {
  const { arena, materials } = fakeContent([1, 2]);
  const { device } = countingDevice();
  const perOp = (live: number): { despawn: number; flush: number } => {
    const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, live + 4096, 2 * live + 8192);
    const att = createAttachments();
    const hs = new Int32Array(live);
    for (let i = 0; i < live; i++) { const slot = spawnDynamic(set, arena, materials, i & 1); hs[i] = set.handles[slot]; }
    let x = 12345, despawn = Infinity, flush = Infinity;
    for (let round = 0; round < 40; round++) {
      const picks = new Int32Array(4096);
      for (let k = 0; k < picks.length; k++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; picks[k] = (x >>> 0) % live; }
      const t0 = performance.now();
      for (let k = 0; k < picks.length; k++) despawnDynamic(set, hs[picks[k]]);
      const t1 = performance.now();
      flushRemovals(set, arena, att);
      const t2 = performance.now();
      for (let k = 0; k < picks.length; k++) {
        if (liveSlot(set, hs[picks[k]]) >= 0) continue;
        const slot = spawnDynamic(set, arena, materials, picks[k] & 1);
        hs[picks[k]] = set.handles[slot];
      }
      // The fastest round: the least disturbed by other work on the machine.
      despawn = Math.min(despawn, (t1 - t0) / picks.length); flush = Math.min(flush, (t2 - t1) / picks.length);
    }
    return { despawn: despawn * 1e6, flush: flush * 1e6 };
  };
  const small = perOp(10000), large = perOp(200000);
  t.diagnostic(`ns per instance — despawn: ${small.despawn.toFixed(0)} (10 000 live) vs ${large.despawn.toFixed(0)} (200 000 live); flush: ${small.flush.toFixed(0)} vs ${large.flush.toFixed(0)}`);
  // Twenty times the instances; the per-instance cost may rise only with cache misses, not with the count:
  // to at most three times the small scene's, plus a slack. The slack that fits the reference machine
  // (Apple M5: 16 → 25 and 38 → 101 ns) is asserted with ZORZA_TIMING=1; elsewhere it is ten times larger.
  // On an Intel i7-12700K the flush read 16–18 → 63–101 ns at a load average near 3 and 21 → 165 at 38,
  // over the tight bound of 163. The factor stays at three (at twenty a cost proportional to the scene
  // would pass), so the loose bound still catches a despawn or a release that walks the scene: with such
  // a loop put in on purpose they read 3 819 → 102 504 ns per despawn and 8 634 → 131 687 ns per released
  // instance. One pass over the scene per flush is not caught with either slack: this test spreads it
  // over 4 096 removals (24 → 112 ns with one in checkHoles).
  const slack = process.env.ZORZA_TIMING === '1' ? 1 : 10;
  const despawnBound = small.despawn * 3 + 50 * slack, flushBound = small.flush * 3 + 100 * slack;
  assert.ok(large.despawn < despawnBound, `despawn ${small.despawn} → ${large.despawn} ns (bound ${despawnBound} ns)`);
  assert.ok(large.flush < flushBound, `flush ${small.flush} → ${large.flush} ns (bound ${flushBound} ns)`);
});

test('steady churn: 50 000 instances, 2 000 despawned and spawned per frame for 600 frames', (t) => {
  // A long warm-up: functions used a few times per frame (attach, detach) are optimised late, and compiling allocates.
  const r = spawnSync(process.execPath, ['--expose-gc', probe, '--warmup', '1000'], { encoding: 'utf8', timeout: 300000 });
  assert.equal(r.status, 0, r.stderr);
  const p = JSON.parse(r.stdout.trim().split('\n').pop() as string);
  t.diagnostic(`${p.bytesPerFrame.toFixed(1)} B per frame, ${p.gcs} GCs; ${p.staleChecked} stale handles checked; generations up to ${p.maxGeneration}; `
    + `${(p.uploadBytesPerFrame / 1024).toFixed(0)} KiB uploaded in ${p.writesPerFrame.toFixed(0)} writes per frame; ${p.rebuildsDuringRun} rebuilds`);
  assert.equal(p.grew, false, `storage grew after warm-up: ${p.sizesBefore} → ${p.sizesAfter}`);
  assert.equal(p.gcs, 0, 'no garbage collection during the run');
  assert.ok(p.bytesPerFrame < 64, `${p.bytesPerFrame} B per frame`);
  assert.equal(p.staleAccepted, 0);
  assert.equal(p.liveRejected, 0);
  assert.equal(p.mismatches, 0, 'the draw list equals a fresh set holding the live instances');
  assert.equal(p.draws, p.freshDraws, 'runs merge as well as in a fresh set');
  assert.equal(p.rebuildsDuringRun, 0, 'steady churn never rebuilds the sorted list');
});
