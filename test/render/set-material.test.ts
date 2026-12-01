// Material swap on a live dynamic instance (Scene.setMaterial, ARCHITECTURE §15): a submesh, or every submesh, takes
// another of the scene's materials in place. Checked against a fresh set (and a fresh scene) spawned with the final
// materials and the same state: the same draws in the same order, the same record bits (uv0 recomposed with the new
// material's placement and the instance's UV transform, tint, joints, light mask and morph block kept), segments and
// the blend list consistent; within a class and across opaque, mask, blend and additive; on skinned, morphed,
// stretched and mirrored instances in a scene with fog; the shadow marks (a caster whose depth changes, and only
// then); the slot filed under its new materials for reuse; the rules (range, UV fit, a compiled pipeline) failing
// before anything is written; dead handles; and allocation. The fields hold glass too (a feature word with the glass
// bit, ARCHITECTURE §20, piece G1): opaque and mask glass in sort class 3 at the tail of the solids, blended glass
// in the blend list, swapped in and out of every class (glass-check.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createMemory } from '../../src/gpu/resources.ts';
import {
  createDynamicSet, despawnDynamic, itemOf, liveSlot, markDirty, NULL_SLOT, prepareDynamic, rewriteDynamic, S_STATE, setDynamicMaterial,
  setDynamicTint, setDynamicUvTransform, setDynamicVisible, SLOT_INFO, spawnDynamic, type DynamicSet,
} from '../../src/render/dynamic-draws.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../../src/render/draw-list.ts';
import { INSTANCE_FLOATS, I_LIGHT_MASK, I_MATERIAL, I_POS_SCALE, I_TINT, I_TRANSFORM, I_UV0 } from '../../src/render/instance-layout.ts';
import { MESH_FLOATS, MI_UV0, type MeshArena } from '../../src/render/meshes.ts';
import { FEATURE_ADDITIVE, FEATURE_FOG, FEATURE_GLASS, FEATURE_MIRROR, FEATURE_MORPH, FEATURE_STRETCH, type MaterialSet } from '../../src/render/materials.ts';
import { BASE_VARIANTS, createFeatureTable, featureIndex } from '../../src/render/forward-pipelines.ts';
import { keyClass } from '../../src/render/sort.ts';
import { createAttachments } from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, lookAt, type MaterialDesc, type MeshDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { countingDevice, fakeContent, frustum, installFakeWebGpu } from './fakes.ts';
import { checkGlass } from './glass-check.ts';

// ---- a dynamic set with fake content ----

/**
 * Eleven materials on eight texture sets (bind groups), four of them with a placement folded into the record:
 *   0 opaque (group 0), the meshes' own · 1 blended (group 1) · 2 opaque (group 2), placed ×2 ×3 and shifted ·
 *   3 mask, double-sided (group 0) · 4 opaque on group 0 (material 0's key, another material) · 5 mask (group 3),
 *   placed · 6 blended on a group of its own (group 4, as an additive material has), placed;
 *   and glass (FEATURE_GLASS), each alpha mode and cull on a group of its own, as a glass material's bind-group key
 *   holds them: 7 opaque glass (group 5) · 8 mask glass, double-sided (group 6), placed · 9 blended glass (group 7) ·
 *   10 opaque glass on group 5 (material 7's key, another material).
 */
function swapMaterials(): MaterialSet {
  const uv = new Float32Array(11 * 4);
  for (let i = 0; i < 11; i++) uv.set([1, 1, 0, 0], i * 4);
  uv.set([2, 3, 0.25, 0.5], 2 * 4); uv.set([0.5, 0.5, 0.5, 0], 5 * 4); uv.set([4, 1, 0, 0.125], 6 * 4); uv.set([0.5, 2, 0, 0.25], 8 * 4);
  const featuresOf = new Uint32Array(11);
  featuresOf.fill(FEATURE_GLASS, 7);
  return {
    alphaOf: new Uint8Array([0, 2, 0, 1, 0, 1, 2, 0, 1, 2, 0]), doubleSidedOf: new Uint8Array([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0]), featuresOf,
    bindGroupOf: new Uint16Array([0, 1, 2, 0, 0, 3, 4, 5, 6, 7, 5]), bindGroups: [{}, {}, {}, {}, {}, {}, {}, {}],
    uvFold: new Uint8Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 0, 0]), uv, uvBakeOf: new Uint16Array(11), names: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'],
  } as unknown as MaterialSet;
}
const OPAQUE = 0, BLEND = 1, PLACED = 2, MASK = 3, SAME_KEY = 4, MASK_PLACED = 5, BLEND_OWN = 6;
const PANE = 7, PANE_MASK = 8, PANE_BLEND = 9, PANE_SAME_KEY = 10, MATERIALS = 11;
/** What checkGlass reads the materials' words from (every field's set is made of the same eleven). */
const SWAP = swapMaterials();


/** Kinds: 0 one opaque submesh; 1 three, the middle one blended; 2 one blended; 3 two opaque. uv0 ranges of their own (a −0 in kind 1's). */
function swapArena(): MeshArena {
  const { arena } = fakeContent([1, 3, 1, 2], [2, 4]);
  arena.meshInfo.set([2, 1, -0.5, 0.25], MI_UV0);
  arena.meshInfo.set([1, 1, -0, 0], MESH_FLOATS + MI_UV0);
  arena.meshInfo.set([0.5, 2, 0.125, -1], 2 * MESH_FLOATS + MI_UV0);
  arena.meshInfo.set([3, 1, 0, 0.5], 3 * MESH_FLOATS + MI_UV0);
  return arena;
}
const KINDS = [1, 3, 1, 2];

/** The engine's word table as a scene build of these materials leaves it: the glass word numbered. */
function glassTable(): ReturnType<typeof createFeatureTable> {
  const table = createFeatureTable();
  featureIndex(table, FEATURE_GLASS, 'glass');
  return table;
}
const makeSet = (device: GPUDevice, n = 64): DynamicSet => createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, n, n, undefined, glassTable());

/** Segments sorted and consistent, every live item listed once at its recorded place under its own key or blend flag. */
function check(set: DynamicSet, materials: MaterialSet = SWAP): void {
  let prevKey = -1;
  for (let s = 0; s < set.segCount; s++) {
    assert.ok(set.segKey[s] > prevKey, 'segment keys ascend');
    prevKey = set.segKey[s];
    const start = s === 0 ? 0 : set.segEnd[s - 1];
    for (let p = start; p < set.segEnd[s]; p++) {
      const it = set.sortedSolid[p];
      assert.equal(set.itemKey[it], set.segKey[s], 'item in its key segment');
      assert.equal(set.itemPos[it], p);
      assert.equal(set.itemBlend[it], 0);
    }
  }
  assert.equal(set.segCount === 0 ? 0 : set.segEnd[set.segCount - 1], set.solidCount);
  for (let p = 0; p < set.blendCount; p++) {
    const it = set.blendItems[p];
    assert.equal(set.itemPos[it], p);
    assert.equal(set.itemBlend[it], 1, 'only blended items in the blend list');
    assert.equal(keyClass(set.itemKey[it]), 2);
  }
  checkGlass(set, materials);
  let holes = 0, live = 0;
  for (let it = 0; it < set.itemTotal; it++) if (set.itemPos[it] >= 0 && set.itemInstance[it] === NULL_SLOT) holes++;
  for (let slot = 1; slot < set.count; slot++) {
    if (set.handles[slot] === 0) continue;
    for (let s = 0; s < set.itemCount[slot]; s++) {
      const it = itemOf(set, slot, s);
      assert.ok(set.itemPos[it] >= 0, 'live items are listed');
      live++;
    }
  }
  assert.equal(holes, set.holes, 'hole count');
  assert.equal(set.solidCount + set.blendCount, live + holes);
}

/**
 * What a prepared set draws, in order: the pipeline variant, texture set and geometry of each draw, and the place,
 * material, tint and uv0 words of each instance. An opaque or mask draw is one line with its instances sorted (a
 * segment keeps its items in no order); blended items one line each, as drawn (far to near, ties in slot and submesh order).
 */
function drawsOf(set: DynamicSet, tr: Float32Array = set.transforms): string[] {
  const out: string[] = [], d = set.list.data;
  for (let i = 0; i < set.list.count; i++) {
    const o = i * DRAW_FIELDS, first = d[o + D_FIRST_INSTANCE], n = d[o + D_INSTANCE_COUNT];
    const state = `pipeline ${d[o + D_PIPELINE]} textures ${d[o + D_BIND_GROUP]} geometry ${d[o + D_GEOMETRY]}`;
    const members: string[] = [];
    for (let k = 0; k < n; k++) {
      const it = set.drawOrder[first + k], t = set.itemInstance[it] * 8, r = it * INSTANCE_FLOATS;
      const uv = Array.from(set.records.subarray(r + I_UV0, r + I_UV0 + 4), (x) => (Object.is(x, -0) ? '-0' : String(x))).join(' ');
      const member = `(${tr[t]} ${tr[t + 1]} ${tr[t + 2]}) material ${set.recordsU32[r + I_MATERIAL]} tint ${set.records[r + I_TINT]} uv ${uv}`;
      if (i < set.opaqueEnd) { members.push(member); continue; }
      out.push(`blend ${member} ${state}`);
    }
    if (i < set.opaqueEnd) out.push(`solid ${state}: ${members.sort().join(', ')}`);
  }
  return out;
}

/** Instance h's record words, submesh by submesh, as unsigned bits, the transform slot left out (fresh sets number slots their own way). */
function recordsOf(set: DynamicSet, h: number): number[][] {
  const out: number[][] = [];
  for (let s = 0; s < set.itemCount[h]; s++) {
    const r = itemOf(set, h, s) * INSTANCE_FLOATS, w = Array.from(set.recordsU32.subarray(r, r + INSTANCE_FLOATS));
    w[I_TRANSFORM] = -1;
    out.push(w);
  }
  return out;
}

interface Thing {
  handle: number; kind: number; materials: number[]; tint: number[]; at: number[];
  uv: [number, number, number, number] | null; lightMask: number; jointOffset: number;
}

/** A random field of instances on a set, and the same instances spawned afresh into a set of their own. */
function field(seed: number) {
  const { device } = countingDevice();
  const arena = swapArena(), materials = swapMaterials();
  const set = makeSet(device), att = createAttachments(), planes = frustum(30);
  let x = seed;
  const rand = (n: number): number => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) % n; };
  const things: Thing[] = [];
  let serial = 0;
  const place = (s: DynamicSet, slot: number, at: number[]): void => { s.transforms.set(at, slot * 8); markDirty(s, slot); };
  const own = (kind: number): number[] => Array.from({ length: KINDS[kind] }, (_, s) => arena.geometry.material[arena.firstGeometry[kind] + s]);
  const spawn = (kind: number, mats: number[] | undefined): Thing => {
    // Every instance at a distance of its own from the eye (0, 0, 30), so blended items sort the same way in any set;
    // most of them in view (the frustum's half angle is 45°).
    const dist = 4 + 0.01 * serial++, yaw = (rand(1601) - 800) / 1000, pitch = (rand(1601) - 800) / 1000;
    const at = [dist * Math.sin(yaw) * Math.cos(pitch), dist * Math.sin(pitch), 30 - dist * Math.cos(yaw) * Math.cos(pitch)];
    const tint = [(1 + rand(4)) / 4, 1, 1, (1 + rand(4)) / 4], lightMask = 1 + rand(255), jointOffset = rand(3) * 16;
    const slot = spawnDynamic(set, arena, materials, kind, { materials: mats, tint, lightMask, jointOffset });
    place(set, slot, at);
    // Entries beyond the mesh's submeshes are not read, and a submesh without one keeps its own.
    const held = own(kind).map((m, s) => (mats !== undefined && s < mats.length ? mats[s] : m));
    const t: Thing = { handle: set.handles[slot], kind, materials: held, tint, at, uv: null, lightMask, jointOffset };
    things.push(t);
    return t;
  };
  const randomMaterials = (kind: number): number[] | undefined => (rand(3) === 0 ? Array.from({ length: KINDS[kind] }, () => rand(MATERIALS)) : undefined);
  const swap = (t: Thing, material: number, submesh: number | undefined): void => {
    setDynamicMaterial(set, arena, materials, liveSlot(set, t.handle), material, submesh, null);
    if (submesh === undefined) t.materials.fill(material); else t.materials[submesh] = material;
  };
  const setUv = (t: Thing, uv: [number, number, number, number]): void => {
    setDynamicUvTransform(set, arena, materials, liveSlot(set, t.handle), ...uv);
    t.uv = uv;
  };
  const fresh = (): DynamicSet => {
    const f = makeSet(device);
    for (const t of things) {
      const slot = spawnDynamic(f, arena, materials, t.kind, { materials: t.materials, tint: t.tint, lightMask: t.lightMask, jointOffset: t.jointOffset });
      place(f, slot, t.at);
      if (t.uv !== null) setDynamicUvTransform(f, arena, materials, slot, ...t.uv);
    }
    prepareDynamic(device, f, arena, planes, 0, 0, 30);
    return f;
  };
  /** Flush, prepare, and the set against a fresh one: draws, every instance's record bits, the lists' consistency. */
  const frame = (label: string): void => {
    flushRemovals(set, arena, att);
    prepareDynamic(device, set, arena, planes, 0, 0, 30);
    const f = fresh();
    assert.deepEqual(drawsOf(set), drawsOf(f), `${label}: the draws`);
    things.forEach((t, i) => assert.deepEqual(recordsOf(set, liveSlot(set, t.handle)), recordsOf(f, i + 1), `${label}: the records of instance ${i}`));
    check(set);
  };
  return { device, arena, materials, set, att, planes, rand, things, spawn, randomMaterials, swap, setUv, frame, own, place };
}

test('a field under random swaps (one submesh or all, any class to any), tints, UV transforms, churn and rewrites: draws and records equal a fresh set\'s', () => {
  for (const seed of [4711, 99, 2026]) {
    const f = field(seed);
    for (let i = 0; i < 160; i++) { const kind = f.rand(4); f.spawn(kind, f.randomMaterials(f.rand(2) === 0 ? kind : f.rand(4))); }
    for (const t of f.things) if (f.rand(3) === 0) f.setUv(t, [0.5, 0.25, (1 + f.rand(4)) / 8, 0.5]);
    f.frame(`seed ${seed}: spawned`);
    for (let frame = 0; frame < 60; frame++) {
      const n = 1 + f.rand(30);
      for (let k = 0; k < n; k++) {
        const t = f.things[f.rand(f.things.length)];
        f.swap(t, f.rand(MATERIALS), f.rand(2) === 0 ? undefined : f.rand(KINDS[t.kind]));
      }
      // A UV transform and a tint after a swap, in the same frame: the record goes up once with all of it.
      for (let k = 0; k < 3; k++) {
        const t = f.things[f.rand(f.things.length)];
        f.setUv(t, [1 + f.rand(3), 1, f.rand(8) / 8, 0]);
        f.swap(t, f.rand(MATERIALS), undefined);
        t.tint = [0.5, (1 + f.rand(4)) / 4, 1, 1];
        setDynamicTint(f.set, liveSlot(f.set, t.handle), t.tint[0], t.tint[1], t.tint[2], t.tint[3]);
      }
      // Churn: swapped instances go and others come, reusing their slots (of their own kind or another).
      for (let k = f.rand(8); k > 0; k--) {
        const i = f.rand(f.things.length);
        despawnDynamic(f.set, f.things[i].handle);
        f.things.splice(i, 1);
      }
      for (let k = f.rand(8); k > 0; k--) { const kind = f.rand(4); f.spawn(kind, f.randomMaterials(kind)); }
      // A rewrite in place after a swap re-keys from the materials it is given (and starts at the identity UV transform).
      if (frame % 5 === 4) {
        const t = f.things[f.rand(f.things.length)], slot = liveSlot(f.set, t.handle);
        const mats = f.randomMaterials(t.kind);
        rewriteDynamic(f.set, f.arena, f.materials, slot, { materials: mats, tint: t.tint, lightMask: t.lightMask, jointOffset: t.jointOffset });
        f.place(f.set, slot, t.at);
        t.materials = mats ?? f.own(t.kind); t.uv = null;
      }
      f.frame(`seed ${seed}, frame ${frame}`);
    }
  }
});

test('within a class: another material of the same key writes the record alone; another key moves the item; the same material does nothing', () => {
  const f = field(7);
  const a = f.spawn(0, undefined), b = f.spawn(0, undefined);
  f.frame('spawned');
  const slot = liveSlot(f.set, a.handle), it = itemOf(f.set, slot, 0), key = f.set.itemKey[it], pos = f.set.itemPos[it];
  f.swap(a, SAME_KEY, undefined);
  assert.equal(f.set.itemKey[it], key, 'material 4 shares material 0\'s state key');
  assert.equal(f.set.itemPos[it], pos, 'and the item keeps its place');
  assert.equal(f.set.listOps, 0);
  assert.deepEqual(Array.from(f.set.coldList.subarray(0, f.set.coldCount)), [it], 'its record, once');
  f.frame('same key');
  f.swap(a, PLACED, 0);
  assert.notEqual(f.set.itemKey[it], key);
  assert.ok(f.set.listOps > 0, 'moved to the segment of its new key');
  f.frame('another key, a placement folded into uv0');
  // The same material again: nothing written, nothing uploaded, nothing moved.
  const epoch = f.set.epoch;
  f.swap(a, PLACED, undefined);
  f.swap(b, OPAQUE, 0);
  assert.equal(f.set.coldCount, 0);
  assert.equal(f.set.listOps, 0);
  assert.equal(f.set.epoch, epoch);
  f.frame('unchanged');
});

test('across classes: opaque → mask → blend → additive-like → opaque, and in and out of glass, one submesh of three; each step equals a fresh set', () => {
  const f = field(11);
  for (let i = 0; i < 12; i++) f.spawn(i % 4, undefined);
  f.frame('spawned');
  const t = f.things.find((x) => x.kind === 1)!;
  f.setUv(t, [0.25, 0.5, 0.75, 0.5]);
  for (const [m, label] of [
    [MASK, 'mask'], [MASK_PLACED, 'another mask, placed'], [BLEND, 'blend'], [BLEND_OWN, 'a blend of its own group, placed'], [OPAQUE, 'opaque'],
    [PLACED, 'opaque, placed'], [PANE, 'opaque glass'], [PANE_SAME_KEY, 'glass of the same key'], [PANE_MASK, 'mask glass, placed'],
    [PANE_BLEND, 'blended glass'], [PANE, 'opaque glass again'], [MASK, 'mask'],
  ] as const) {
    f.swap(t, m, 0);
    f.frame(`submesh 0 → ${label}`);
  }
  // The blended middle submesh to opaque and back, and all three at once.
  f.swap(t, OPAQUE, 1); f.frame('submesh 1 → opaque');
  f.swap(t, BLEND_OWN, undefined); f.frame('all → blend');
  f.swap(t, MASK, undefined); f.frame('all → mask');
  assert.deepEqual(t.materials, [MASK, MASK, MASK]);
});

test('reuse after a swap: the slot is filed under the materials it holds, so a spawn of them keeps its items and a spawn of the mesh\'s own does not', () => {
  const f = field(3);
  const a = f.spawn(1, undefined);
  f.frame('spawned');
  const slot = liveSlot(f.set, a.handle), items = [0, 1, 2].map((s) => itemOf(f.set, slot, s));
  f.swap(a, MASK, 0);
  assert.equal(f.set.slotInfo[slot * SLOT_INFO + S_STATE] & 1, 0, 'no longer of its mesh\'s own materials');
  assert.ok(f.set.overrides, 'and rewrites now look for changed keys');
  f.frame('swapped');
  // No spawn of this set has named materials: a rewrite in place with the mesh's own still moves a swapped item back.
  const other = f.spawn(3, undefined);
  f.frame('another spawned');
  f.swap(other, PLACED, 1);
  f.frame('another swapped');
  const os = liveSlot(f.set, other.handle);
  rewriteDynamic(f.set, f.arena, f.materials, os, { tint: other.tint, lightMask: other.lightMask, jointOffset: other.jointOffset });
  f.place(f.set, os, other.at);
  other.materials = f.own(3);
  f.frame('rewritten with its mesh\'s own materials');
  // Despawned: a spawn with the materials it held takes the slot and keeps its items where they are.
  despawnDynamic(f.set, a.handle); f.things.splice(f.things.indexOf(a), 1);
  f.frame('despawned');
  const ops = f.set.listOps;
  const b = f.spawn(1, [MASK, BLEND, OPAQUE]);
  assert.equal(liveSlot(f.set, b.handle), slot, 'the same slot');
  assert.deepEqual([0, 1, 2].map((s) => itemOf(f.set, slot, s)), items, 'its items');
  assert.equal(f.set.listOps, ops, 'kept in place: no list move');
  f.frame('respawned with the swapped materials');
  // Swapped back to the mesh's own: filed as such, and a plain spawn keeps the items.
  f.swap(b, OPAQUE, 0);
  assert.equal(f.set.slotInfo[slot * SLOT_INFO + S_STATE] & 1, 1);
  despawnDynamic(f.set, b.handle); f.things.splice(f.things.indexOf(b), 1);
  f.frame('despawned again');
  const c = f.spawn(1, undefined);
  assert.equal(liveSlot(f.set, c.handle), slot);
  assert.equal(f.set.listOps, 0, 'a plain spawn keeps the items');
  f.frame('respawned plain');
  // Swapped again and despawned: a plain spawn of the same mesh must not keep the swapped items.
  f.swap(c, BLEND_OWN, 2);
  despawnDynamic(f.set, c.handle); f.things.splice(f.things.indexOf(c), 1);
  f.frame('swapped and despawned');
  const d = f.spawn(1, undefined);
  assert.equal(liveSlot(f.set, d.handle), slot, 'the only free slot');
  assert.ok(f.set.listOps > 0, 're-keyed');
  f.frame('a plain spawn into a slot that held another material');
});

test('shadow marks: a visible caster whose depth changes, and only then; leaving the casters is recorded like hiding', () => {
  const { device } = countingDevice();
  const arena = swapArena(), materials = swapMaterials();
  const set = makeSet(device), planes = frustum(30);
  set.trackMoves = true;
  const caster = spawnDynamic(set, arena, materials, 0);
  const hidden = spawnDynamic(set, arena, materials, 0, { visible: false });
  const quiet = spawnDynamic(set, arena, materials, 0, { castShadows: false });
  prepareDynamic(device, set, arena, planes, 0, 0, 30);
  const step = (h: number, material: number): { changed: boolean; removed: boolean; epoch: boolean } => {
    const epoch = set.epoch;
    setDynamicMaterial(set, arena, materials, h, material, undefined, null);
    const r = { changed: set.changedCount > 0 && set.changedList[0] === h, removed: set.removedCount > 0, epoch: set.epoch !== epoch };
    prepareDynamic(device, set, arena, planes, 0, 0, 30);
    set.removedCount = 0; set.removedOverflow = false; // what the shadow views do with them
    return r;
  };
  const none = { changed: false, removed: false, epoch: false }, marked = { changed: true, removed: false, epoch: true };
  assert.deepEqual(step(caster, SAME_KEY), none, 'opaque → opaque, same key: depth is vertex-only');
  assert.deepEqual(step(caster, PLACED), none, 'opaque → opaque, another key');
  assert.deepEqual(step(caster, MASK), marked, 'opaque → mask: now alpha-tested');
  assert.deepEqual(step(caster, MASK), none, 'the same material: nothing');
  assert.deepEqual(step(caster, MASK_PLACED), marked, 'mask → another mask: another cutout');
  assert.deepEqual(step(caster, OPAQUE), marked, 'mask → opaque');
  assert.deepEqual(step(caster, BLEND), { changed: false, removed: true, epoch: true }, 'opaque → blend: it leaves the casters, recorded like a hidden caster');
  assert.deepEqual(step(caster, BLEND_OWN), none, 'blend → blend: never a caster');
  assert.deepEqual(step(caster, MASK), marked, 'blend → mask: it enters the casters');
  assert.equal(set.moved[caster], 1, 'and counts as moved in the next prepare');
  // Glass casts no shadow (sort class 3): into it from opaque or mask the caster leaves the views, out of it into
  // opaque or mask it enters them, and among glass and blended materials nothing changes.
  const left = { changed: false, removed: true, epoch: true };
  assert.deepEqual(step(caster, PANE), left, 'mask → opaque glass: it leaves the casters');
  assert.deepEqual(step(caster, PANE_SAME_KEY), none, 'glass → glass of the same key');
  assert.deepEqual(step(caster, PANE_MASK), none, 'opaque glass → mask glass: still no caster');
  assert.deepEqual(step(caster, PANE_BLEND), none, 'mask glass → blended glass');
  assert.deepEqual(step(caster, BLEND), none, 'blended glass → blend');
  assert.deepEqual(step(caster, PANE), none, 'blend → opaque glass');
  assert.deepEqual(step(caster, OPAQUE), marked, 'opaque glass → opaque: it enters the casters');
  assert.deepEqual(step(caster, PANE_MASK), left, 'opaque → mask glass');
  assert.deepEqual(step(caster, MASK), marked, 'mask glass → mask');
  // Not drawn, or not casting: the epoch counts the change, nothing is marked.
  assert.deepEqual(step(hidden, MASK), { changed: false, removed: false, epoch: true });
  assert.deepEqual(step(quiet, MASK), { changed: false, removed: false, epoch: true });
  setDynamicVisible(set, arena, hidden, true);
  assert.deepEqual(Array.from(set.changedList.subarray(0, set.changedCount)), [hidden], 'shown later: marked then, as any shown caster');
  prepareDynamic(device, set, arena, planes, 0, 0, 30);
  set.trackMoves = false;
  assert.deepEqual(step(caster, OPAQUE), { changed: false, removed: false, epoch: true }, 'no shadow views: nothing to mark');
});

test('the rules: material and submesh in range, checked before anything is written', () => {
  const f = field(5);
  const t = f.spawn(1, undefined);
  f.frame('spawned');
  const slot = liveSlot(f.set, t.handle), before = recordsOf(f.set, slot);
  const call = (m: number, s?: number) => () => setDynamicMaterial(f.set, f.arena, f.materials, slot, m, s, null);
  for (const m of [-1, MATERIALS, 1.5, NaN]) assert.throws(call(m), (e: Error) => e instanceof EngineError && /setMaterial: material .* out of range \(the scene has 11 materials\)/.test(e.message), `material ${m}`);
  for (const s of [-1, 3, 0.5, NaN]) assert.throws(call(MASK, s), (e: Error) => e instanceof EngineError && /setMaterial: submesh .* out of range \(mesh 1 has 3 submeshes\)/.test(e.message), `submesh ${s}`);
  // A material whose textures expect UVs its geometry was not packed with: submesh 0's own material has the same
  // texture transform baked into its UVs (it fits there), submesh 1's has none, so the call fails at submesh 1 and
  // submesh 0, checked and fitting, keeps its material too.
  f.materials.uvBakeOf[PLACED] = 1; f.materials.uvBakeOf[OPAQUE] = 1;
  f.materials.featuresOf[PLACED] = 1; // textured
  assert.throws(call(PLACED), (e: Error) => e instanceof EngineError && /setMaterial: mesh 1 submesh 1: material 2 \(c\) cannot replace material 1 \(b\)/.test(e.message));
  f.materials.uvBakeOf[PLACED] = 0; f.materials.uvBakeOf[OPAQUE] = 0;
  f.materials.featuresOf[PLACED] = 0;
  assert.deepEqual(recordsOf(f.set, slot), before, 'nothing written');
  assert.equal(f.set.coldCount, 0);
  // No pipeline: a geometry whose word has a bit above 11 that no table numbered (submesh 2's row here), so the call
  // fails at submesh 2, and submeshes 0 and 1 keep theirs.
  const g2 = f.arena.firstGeometry[1] + 2;
  f.arena.geometry.features[g2] = FEATURE_MORPH;
  assert.throws(call(MASK), (e: Error) => e instanceof EngineError && /setMaterial: material 3 \(d\) on mesh 1 submesh 2: the scene has no pipeline for it on this geometry \(feature word 0x2000000\); pipelines are compiled when a scene is built/.test(e.message));
  f.arena.geometry.features[g2] = 0;
  assert.deepEqual(recordsOf(f.set, slot), before, 'nothing written');
  assert.equal(f.set.coldCount, 0);
  f.frame('after the failures');
});

test('no allocation, and what a call costs: 10 000 instances swapped every frame, within and across classes', (t) => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const { device } = countingDevice();
  const N = 10000;
  const materials = swapMaterials();
  for (const subs of [1, 4]) {
    const { arena } = fakeContent([subs]);
    arena.meshInfo.set([2, 1, -0.5, 0.25], MI_UV0);
    const set = makeSet(device, N);
    const slots = new Int32Array(N);
    for (let i = 0; i < N; i++) slots[i] = spawnDynamic(set, arena, materials, 0);
    for (let i = 0; i < N; i += 3) setDynamicUvTransform(set, arena, materials, slots[i], 0.5, 0.5, 0.25, 0);
    const planes = frustum();
    prepareDynamic(device, set, arena, planes, 0, 0, 10);
    // Opaque, opaque placed, mask, blended, mask placed, blended placed, and glass of each mode: every class change and every list.
    const cycle = [OPAQUE, PLACED, MASK, BLEND, MASK_PLACED, BLEND_OWN, SAME_KEY, PANE, PANE_MASK, PANE_BLEND];
    const frame = (f: number): void => { for (let i = 0; i < N; i++) setDynamicMaterial(set, arena, materials, slots[i], cycle[(f + i) % cycle.length], undefined, null); };
    const now = performance.now;
    (performance as unknown as { now: () => number }).now = () => 0;
    let grown = 0;
    try {
      for (let f = 0; f < 200; f++) { frame(f); prepareDynamic(device, set, arena, planes, 0, 0, 10); }
      gc();
      const heap = process.memoryUsage().heapUsed;
      for (let f = 0; f < 200; f++) { frame(f); prepareDynamic(device, set, arena, planes, 0, 0, 10); }
      grown = process.memoryUsage().heapUsed - heap;
      assert.ok(grown < 64 * 1024, `the heap grew ${grown} B over 200 frames of 10 000 swaps`);
    } finally {
      (performance as unknown as { now: () => number }).now = now;
    }
    check(set);
    // Cost: the fastest of five rounds of 20 frames of M calls, the calls timed apart from the prepare that follows
    // them. M = 1 000, so the list moves stay incremental, as they would for a game's few swaps a frame. A swap that
    // moves the item to another key's segment, one that keeps its key, a call with the material the instance has, and
    // setTint for scale.
    const M = 1000;
    const time = (fn: (f: number) => void): number => {
      let best = Infinity;
      for (let round = 0; round < 5; round++) {
        let c = 0;
        for (let f = 0; f < 20; f++) {
          const a = performance.now();
          fn(f);
          c += performance.now() - a;
          prepareDynamic(device, set, arena, planes, 0, 0, 10);
        }
        best = Math.min(best, c / 20);
      }
      return best;
    };
    const ns = (ms: number): string => (ms * 1e6 / M).toFixed(0);
    const moving = time((f) => { for (let i = 0; i < M; i++) setDynamicMaterial(set, arena, materials, slots[i], f & 1 ? PLACED : OPAQUE, undefined, null); });
    const keeping = time((f) => { for (let i = 0; i < M; i++) setDynamicMaterial(set, arena, materials, slots[i], f & 1 ? SAME_KEY : OPAQUE, undefined, null); });
    const unchanged = time(() => { for (let i = 0; i < M; i++) setDynamicMaterial(set, arena, materials, slots[i], OPAQUE, undefined, null); });
    const tint = time((f) => { for (let i = 0; i < M; i++) setDynamicTint(set, slots[i], 1, f & 1 ? 0.5 : 1, 1, 1); });
    t.diagnostic(`${subs} submesh(es), ${N} instances, ${M} calls a frame: ${ns(moving)} ns a call moving to another key, `
      + `${ns(keeping)} ns keeping its key, ${ns(unchanged)} ns unchanged; setTint ${ns(tint)} ns; the heap grew ${grown} B over 200 frames of ${N} swaps`);
  }
});

// ---- a scene on the fake device: real materials, feature words, fog, skinned, morphed and stretched meshes ----

const image = (): ImageBitmap => ({ width: 8, height: 8, close() {} }) as unknown as ImageBitmap;

function quad(name: string, materials: number[], layout: 'static' | 'skinned' = 'static', morph = false): MeshDesc {
  const stride = layout === 'skinned' ? 32 : 24;
  const vertices = new Uint8Array(4 * stride);
  const dv = new DataView(vertices.buffer);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], k) => {
    dv.setUint16(k * stride, u * 65535, true);
    dv.setUint16(k * stride + 2, v * 65535, true);
    dv.setUint16(k * stride + 6, 65535, true);
    dv.setInt16(k * stride + 12, 32767, true);
    dv.setUint16(k * stride + 16, u * 65535, true);
    dv.setUint16(k * stride + 18, v * 65535, true);
  });
  const tri = [0, 1, 2, 0, 2, 3];
  const indices = new Uint16Array(materials.flatMap(() => tri));
  return {
    name, layout, vertexCount: 4, vertices, indices: new Uint8Array(indices.buffer), indexFormat: 'uint16',
    aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [-0.5, 0.25], uvMax: [1.5, 1.25],
    submeshes: materials.map((material, k) => ({ firstIndex: 6 * k, indexCount: 6, material })),
    ...(morph ? { morph: { targetCount: 2, attributes: 1, deltas: new Uint8Array(2 * 4 * 2 * 4), scales: [0.5, 0, 0, 0.25, 0, 0] } } : {}),
  };
}

function mat(name: string, m: Partial<MaterialDesc> = {}): MaterialDesc {
  return {
    name, baseColorFactor: [1, 1, 1, 1], emissiveFactor: [0, 0, 0], roughnessFactor: 0.5, metallicFactor: 0,
    normalScale: 1, occlusionStrength: 1, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false, ...m,
  };
}

const GRASS = 0, DRY = 1, WET = 2, FENCE = 3, GLASS = 4, GLOW = 5, UNFOGGED = 6, SHINY = 7, BAKED = 8;
function farm(): SceneContent {
  return {
    meshes: [
      quad('tile', [GRASS]), quad('post', [GRASS, GLASS]), quad('walker', [GRASS], 'skinned'), quad('flag', [FENCE], 'static', true), quad('fence', [FENCE]),
      quad('stretched walker', [DRY], 'skinned'), quad('ground', [GRASS]),
    ],
    textures: [
      { name: 'albedo', usage: 'baseColor', colorSpace: 'srgb', image: image() },
      { name: 'normal', usage: 'normal', colorSpace: 'linear', image: image() },
    ],
    materials: [
      mat('grass', { baseColorTexture: 0, uvScaleOffset: [4, 4, 0, 0] }),
      mat('dry soil', { baseColorTexture: 0, normalTexture: 1, uvScaleOffset: [2, 2, 0.5, 0], roughnessFactor: 0.9 }),
      mat('wet soil', { baseColorTexture: 0, normalTexture: 1, normalUv: affineOfTransform({ offset: [0.1, 0], rotation: 0, scale: [2, 2] }), roughnessFactor: 0.2 }),
      mat('fence', { baseColorTexture: 0, alphaMode: 'mask', doubleSided: true, uvScaleOffset: [3, 3, 0, 0] }),
      mat('glass', { alphaMode: 'blend', baseColorFactor: [0.6, 0.8, 1, 0.4] }),
      mat('glow', { alphaMode: 'additive', unlit: true, baseColorTexture: 0, doubleSided: true }),
      mat('unfogged', { fog: false, baseColorFactor: [0.2, 0.3, 0.9, 1] }),
      mat('shiny', { specular: { factor: 0.5, colorFactor: [1, 0.6, 0.6] } }),
      mat('baked', { baseColorTexture: 0, uvBaked: [0, 1, -1, 0, 0] }),
    ],
    statics: [{ mesh: 6, position: [0, -1, 0], rotation: [0, 0, 0, 1], scale: 8 }],
    lights: [{ kind: 'directional', position: [0, 10, 0], range: 0, direction: [0.2, -1, -0.3], color: [1, 1, 1], intensity: 3, castShadows: true, layer: 0 }],
  };
}

interface Placed { mesh: number; materials: number[]; at: [number, number, number]; tint: number[]; uv: [number, number, number, number] | null; scale: [number, number, number] | null; weights: number[] | null; skinned: boolean }

/** Spawns `things` into `scene` (joints allocated per skinned instance, in order) and gives each its state; returns the handles. */
function populate(scene: Scene, things: Placed[], spawnWith: (t: Placed) => number[] | undefined): number[] {
  return things.map((t) => {
    const jointOffset = t.skinned ? scene.allocateJoints(4) : 0;
    const h = scene.spawn(t.mesh, { materials: spawnWith(t), tint: t.tint, lightMask: 5, jointOffset, ...(t.weights ? { morphWeights: t.weights } : {}) });
    scene.setPosition(h, ...t.at);
    if (t.scale) scene.setScale(h, ...t.scale);
    if (t.uv) scene.setUvTransform(h, ...t.uv);
    return h;
  });
}

test('a scene with fog: swaps on plain, skinned, morphed, stretched and mirrored instances equal a fresh scene with the final materials', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 12, 0, 0, 0);
    const options = { fog: { density: 0.02 }, stretch: ['fence', 'stretched walker'], dynamicCapacity: 64 };
    const scene = await engine.createScene(farm(), options);
    const things: Placed[] = [];
    let k = 0;
    const add = (mesh: number, materials: number[], extra: Partial<Placed> = {}): void => {
      things.push({ mesh, materials, at: [-6 + (k % 7) * 2, 0, -1 - 0.37 * k], tint: [1, 0.5 + 0.05 * k, 1, 0.75], uv: null, scale: null, weights: null, skinned: false, ...extra });
      k++;
    };
    add(0, [GRASS]); add(0, [GRASS], { uv: [0.25, 0.5, 0.75, 0.5] }); add(0, [GRASS]); add(0, [DRY]);
    add(1, [GRASS, GLASS]); add(1, [GRASS, GLASS], { uv: [1, 1, 0.3, 0] });
    add(2, [GRASS], { skinned: true }); add(5, [DRY], { skinned: true, scale: [1, 2, 0.5] });
    add(3, [FENCE], { weights: [0.5, 0.25] });
    add(4, [FENCE], { scale: [-1, 1, 1] }); add(4, [FENCE], { scale: [2, 0.5, 1], uv: [0.5, 0.5, 0, 0.25] });
    const handles = populate(scene, things, () => undefined);
    // An attached child (tile 1 under tile 0): the swaps of both leave the row as it is.
    const OFFSET = [0.25, 1, 0, 1, 0, 0, 0, 1];
    assert.ok(scene.attach(handles[1], handles[0], { offset: OFFSET }));
    engine.frame(scene, camera, 16);
    // The swaps: within opaque (texture sets, placements, a placed normal map, specular, fog opted out), opaque ↔ mask
    // ↔ blend ↔ additive, one submesh of two, on skinned, morphed, stretched and mirrored instances.
    const swaps: [number, number, number | undefined][] = [
      [0, DRY, undefined], [1, WET, undefined], [2, FENCE, undefined], [3, GLOW, undefined],
      [4, UNFOGGED, 1], [4, SHINY, 0], [5, GLOW, 1], [5, FENCE, 0],
      [6, WET, undefined], [7, GLASS, undefined], [8, GRASS, undefined], [9, GLOW, undefined], [10, DRY, 0],
    ];
    for (const [i, m, s] of swaps) {
      scene.setMaterial(handles[i], m, s);
      if (s === undefined) things[i].materials.fill(m); else things[i].materials[s] = m;
    }
    // Some swapped back to what they had, through another class on the way.
    scene.setMaterial(handles[2], GLASS); scene.setMaterial(handles[2], GRASS); things[2].materials = [GRASS];
    engine.frame(scene, camera, 32);
    const fresh = await engine.createScene(farm(), options);
    const freshHandles = populate(fresh, things, (t) => t.materials);
    fresh.attach(freshHandles[1], freshHandles[0], { offset: OFFSET });
    engine.frame(fresh, camera, 48);
    engine.frame(scene, camera, 64);
    const a = scene.internal.dynamic, b = fresh.internal.dynamic;
    assert.deepEqual(drawsOf(a), drawsOf(b), 'the draws');
    things.forEach((t, i) => {
      const sa = scene.slotOf(handles[i]), sb = fresh.slotOf(freshHandles[i]);
      assert.equal(sa, sb);
      const items = (d: typeof a, s: number): number[][] => Array.from({ length: d.itemCount[s] }, (_, j) => {
        const it = itemOf(d, s, j);
        return [d.itemVariant[it], d.itemBindGroup[it], d.itemGeometry[it], d.itemKey[it], d.itemBlend[it], ...d.recordsU32.subarray(it * INSTANCE_FLOATS, (it + 1) * INSTANCE_FLOATS)];
      });
      assert.deepEqual(items(a, sa), items(b, sb), `instance ${i} (mesh ${t.mesh}): variant, texture set, geometry row, key and record`);
      assert.deepEqual(Array.from(a.transforms.subarray(sa * 8, sa * 8 + 8)), Array.from(b.transforms.subarray(sb * 8, sb * 8 + 8)), `instance ${i}: its transform`);
      if (a.st !== null) {
        assert.deepEqual(Array.from(a.st.ratios.subarray(sa * 4, sa * 4 + 4)), Array.from(b.st!.ratios.subarray(sb * 4, sb * 4 + 4)), `instance ${i}: its ratios`);
        assert.equal(a.st.mirrored[sa], b.st!.mirrored[sb], `instance ${i}: its mirror`);
      }
    });
    check(a, scene.internal.materials);
    // What the comparison covers: fog, additive, morph, stretch and mirror words among the swapped items, and state kept.
    const words = new Set<number>();
    for (const h of handles) for (let j = 0; j < a.itemCount[scene.slotOf(h)]; j++) words.add(a.features!.words[(a.itemVariant[itemOf(a, scene.slotOf(h), j)] / BASE_VARIANTS) | 0]);
    for (const bit of [FEATURE_FOG, FEATURE_ADDITIVE, FEATURE_MORPH, FEATURE_STRETCH, FEATURE_MIRROR]) assert.ok([...words].some((w) => (w & bit) !== 0), `a word with bit 0x${bit.toString(16)}`);
    const morphed = scene.slotOf(handles[8]), mirrored = scene.slotOf(handles[9]);
    assert.notEqual(a.recordsU32[itemOf(a, morphed, 0) * INSTANCE_FLOATS + I_POS_SCALE + 3], 0, 'the morphed instance keeps its block');
    assert.equal(a.st!.mirrored[mirrored], 1, 'the mirrored one stays on its mirror row');
    assert.equal(scene.parentOf(handles[1]), handles[0], 'the attachment stays');
    // The morphed instance's weights and block: what it was spawned with, as in the fresh scene.
    const block = (d: typeof a, s: number): number[] => {
      const m = d.morph!, header = m.blockOf[s], k = (header - 1) / m.blockSize;
      return [...m.weights.subarray(k * m.meshes.maxTargets, (k + 1) * m.meshes.maxTargets), ...m.data.subarray(header * 4, (header + m.blockSize) * 4)];
    };
    assert.deepEqual(block(a, morphed).slice(0, 2), [0.5, 0.25]);
    assert.deepEqual(block(a, morphed), block(b, fresh.slotOf(freshHandles[8])), 'the morph weights and block');
    assert.equal(a.recordsU32[itemOf(a, scene.slotOf(handles[6]), 0) * INSTANCE_FLOATS + I_LIGHT_MASK], 5);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    fresh.destroy();
    scene.destroy();
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a scene: the shadow views refresh when a caster\'s depth changes and stay idle when it does not; rules and dead handles', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 12, 0, 0, 0);
    const scene = await engine.createScene(farm(), { dynamicCapacity: 16 });
    const tile = scene.spawn('tile'), post = scene.spawn('post');
    scene.setPosition(tile, 0, 0, 0); scene.setPosition(post, 1.5, 0, 0);
    let now = 0;
    const frame = (): number => { engine.frame(scene, camera, (now += 16)); return engine.stats.shadowViewsUpdated; };
    for (let i = 0; i < 4; i++) frame();
    assert.equal(frame(), 0, 'a still scene: every view idle');
    scene.setMaterial(tile, DRY);
    assert.equal(frame(), 0, 'opaque → opaque: no view refreshed');
    scene.setMaterial(tile, FENCE);
    assert.ok(frame() > 0, 'opaque → mask: refreshed');
    assert.equal(frame(), 0);
    scene.setMaterial(tile, GLASS);
    assert.ok(frame() > 0, 'mask → blend: refreshed (the caster left)');
    scene.setMaterial(tile, GLOW);
    assert.equal(frame(), 0, 'blend → additive: no view refreshed');
    scene.setMaterial(tile, GRASS);
    assert.ok(frame() > 0, 'additive → opaque: refreshed (the caster came back)');
    assert.equal(frame(), 0);

    // The rules, on the scene: range, fit, and a pipeline the build compiled.
    assert.throws(() => scene.setMaterial(tile, 9), /setMaterial: material 9 out of range \(the scene has 9 materials\)/);
    assert.throws(() => scene.setMaterial(post, GRASS, 2), /setMaterial: submesh 2 out of range \(mesh 1 has 2 submeshes\)/);
    assert.throws(() => scene.setMaterial(post, BAKED), /setMaterial: mesh 1 submesh 0: material 8 \(baked\) cannot replace material 0 \(grass\)/);
    // Every material of the scene has its pipeline on every mesh, from the build. Without one (taken out here), the
    // call fails naming the material, before anything changes.
    const dyn = scene.internal.dynamic, pipelines = scene.internal.dynamicResources.pipelines;
    const slot = scene.slotOf(post), held = (): number[] => [0, 1].map((j) => dyn.recordsU32[itemOf(dyn, slot, j) * INSTANCE_FLOATS + I_MATERIAL]);
    scene.setMaterial(post, SHINY, 1);
    const variant = dyn.itemVariant[itemOf(dyn, slot, 1)];
    scene.setMaterial(post, GLASS, 1);
    assert.deepEqual(held(), [GRASS, GLASS]);
    const pipeline = pipelines[variant];
    assert.ok(pipeline !== undefined, 'compiled at build');
    delete pipelines[variant];
    try {
      assert.throws(() => scene.setMaterial(post, SHINY), (e: Error) => e instanceof EngineError
        && /setMaterial: material 7 \(shiny\) on mesh 1 submesh 0: the scene has no pipeline for it on this geometry \(feature word 0x200\); pipelines are compiled when a scene is built, for its materials on its meshes, and never in a frame/.test(e.message));
    } finally {
      pipelines[variant] = pipeline;
    }
    assert.deepEqual(held(), [GRASS, GLASS], 'nothing changed');

    // Dead and stale handles: no-ops, even with arguments that would fail on a live one.
    const gone = scene.spawn('tile');
    frame();
    scene.despawn(gone);
    const records = Array.from(dyn.recordsU32);
    scene.setMaterial(gone, GLASS);
    scene.setMaterial(gone, 99);
    scene.setMaterial(0, GLASS);
    frame();
    const reused = scene.spawn('tile');
    assert.equal(scene.slotOf(reused), dyn.handles.indexOf(reused), 'the slot is reused');
    scene.setMaterial(gone, FENCE);
    assert.equal(dyn.recordsU32[itemOf(dyn, scene.slotOf(reused), 0) * INSTANCE_FLOATS + I_MATERIAL], GRASS, 'the stale handle did not reach the new instance');
    assert.equal(records.length, dyn.recordsU32.length);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    scene.destroy();
    scene.setMaterial(tile, DRY);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});
