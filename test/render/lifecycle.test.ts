// Instance lifecycle in the dynamic set (ARCHITECTURE §15): handles and the
// flush point, slot reuse before growth, the sorted list kept consistent
// under mixed churn (against a fresh rebuild every frame), shadow
// invalidation records, and the steady-churn acceptance run (churn-probe.ts
// in a child process with --expose-gc: 50 000 instances, 2 000 despawned and
// spawned per frame for 600 frames).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createDynamicSet, despawnDynamic, handleEpoch, isAliveSince, itemOf, liveSlot, markDirty, MAX_GENERATION, NULL_SLOT, prepareDynamic,
  REMOVED_SPHERES, S_GEN, setDynamicTint, setDynamicVisible, SLOT_INFO, spawnDynamic, type DynamicSet,
} from '../../src/render/dynamic-draws.ts';
import { createAttachments } from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { D_GEOMETRY, D_FIRST_INSTANCE, D_INSTANCE_COUNT, DRAW_FIELDS } from '../../src/render/draw-list.ts';
import { handleSplit } from '../../src/core/handle.ts';
import { countingDevice, fakeContent, frustum } from './fakes.ts';

const probe = fileURLToPath(new URL('./churn-probe.ts', import.meta.url));

test('handles: dead at despawn, slot freed at the flush, reused before storage grows, every dead call a no-op', () => {
  const { arena, materials } = fakeContent([1, 2]);
  const { device } = countingDevice();
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 4, 8);
  const att = createAttachments();
  const spawn = (mesh = 0): number => set.handles[spawnDynamic(set, arena, materials, mesh)];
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
  const spawn = (): number => set.handles[spawnDynamic(set, arena, materials, 0)];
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
  const spawn = (): number => set.handles[spawnDynamic(set, arena, materials, 0)];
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
    for (let i = 0; i < live; i++) hs[i] = set.handles[spawnDynamic(set, arena, materials, i & 1)];
    let x = 12345, despawn = Infinity, flush = Infinity;
    for (let round = 0; round < 40; round++) {
      const picks = new Int32Array(4096);
      for (let k = 0; k < picks.length; k++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; picks[k] = (x >>> 0) % live; }
      const t0 = performance.now();
      for (let k = 0; k < picks.length; k++) despawnDynamic(set, hs[picks[k]]);
      const t1 = performance.now();
      flushRemovals(set, arena, att);
      const t2 = performance.now();
      for (let k = 0; k < picks.length; k++) if (liveSlot(set, hs[picks[k]]) < 0) hs[picks[k]] = set.handles[spawnDynamic(set, arena, materials, picks[k] & 1)];
      // The fastest round: the least disturbed by other work on the machine.
      despawn = Math.min(despawn, (t1 - t0) / picks.length); flush = Math.min(flush, (t2 - t1) / picks.length);
    }
    return { despawn: despawn * 1e6, flush: flush * 1e6 };
  };
  const small = perOp(10000), large = perOp(200000);
  t.diagnostic(`ns per instance — despawn: ${small.despawn.toFixed(0)} (10 000 live) vs ${large.despawn.toFixed(0)} (200 000 live); flush: ${small.flush.toFixed(0)} vs ${large.flush.toFixed(0)}`);
  // Twenty times the instances; the per-instance cost may rise only with cache misses, not with the count.
  assert.ok(large.despawn < small.despawn * 3 + 50, `despawn ${small.despawn} → ${large.despawn} ns`);
  assert.ok(large.flush < small.flush * 3 + 100, `flush ${small.flush} → ${large.flush} ns`);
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
