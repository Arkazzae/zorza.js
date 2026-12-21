// Sort class 3 and the engine's glass in the draw lists (ARCHITECTURE §20, piece G1), with a feature word that has the
// glass bit standing for the glass G3 will build (it draws like any material until then): the key order (casters,
// then class 3 with the glass last, the largest key included); the segment bounds and DynamicSet.glassStart through
// spawns, removals, rewrites and swaps, on the incremental path and through every rebuild (a burst, storage growth,
// hole compaction), each frame against a fresh set holding the same instances; statics with a glass material planned
// out of the chunks and spawned into the dynamic set with everything they carry. The shadow side (no glass in a view)
// is in shadow-casters.test.ts, the swaps in set-material.test.ts and the split main pass in split.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, F32 } from '../../src/gpu/resources.ts';
import {
  despawnDynamic, itemOf, liveSlot, markDirty, NULL_SLOT, prepareDynamic, rewriteDynamic, setDynamicMaterial, spawnDynamic, spawnStatics,
  type DynamicSet,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../../src/render/draw-list.ts';
import { createFeatureTable, featureIndex, type FeatureTable } from '../../src/render/forward-pipelines.ts';
import {
  INSTANCE_FLAG_ATLAS_SHIFT, INSTANCE_FLAG_LIGHTMAP, INSTANCE_FLOATS, I_FLAGS, I_LIGHTMAP, I_LIGHT_MASK, I_MATERIAL, I_TINT,
} from '../../src/render/instance-layout.ts';
import { FEATURE_GLASS, FEATURE_MIRROR, FEATURE_STRETCH, type MaterialSet } from '../../src/render/materials.ts';
import type { MeshArena } from '../../src/render/meshes.ts';
import {
  BLEND_KEY, blendDepth, CLASS_NO_CAST, CODE_GLASS, createKeySorter, GLASS_KEY, itemKey, keyClass, NO_CAST_KEY, sortKeys, stateKey,
} from '../../src/render/sort.ts';
import { planStatics, staticReadsTargets } from '../../src/render/static-world.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import type { ResolvedStatic } from '../../src/render/content-defaults.ts';
import { createAttachments } from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { EngineError } from '../../src/core/assert.ts';
import { box, builder, finish } from '../../examples/shared/mesh-gen.ts';
import { countingDevice, fakeContent, frustum } from './fakes.ts';
import { checkGlass } from './glass-check.ts';

test('sort keys: the casters, then class 3, the glass last; a glass key holds its bind group and geometry; blended glass stays class 2', () => {
  const opaque = stateKey(0, 11, 1023, 65535), mask = stateKey(1, 11, 1023, 65535);
  const custom = stateKey(CLASS_NO_CAST, 12, 0, 0), customLast = stateKey(CLASS_NO_CAST, 14, 1023, 65535);
  const glass = itemKey(0, 0, 0, 0, true), largest = itemKey(1, 11, 1023, 65535, true);
  assert.ok(opaque < mask && mask < NO_CAST_KEY, 'every caster below class 3');
  assert.ok(NO_CAST_KEY < custom && custom < customLast && customLast < GLASS_KEY, 'class 3 before the glass: codes 12–14');
  assert.ok(GLASS_KEY === glass && glass < largest, 'the glass last');
  assert.equal(largest, 0xffffffff, 'the largest key is a glass key');
  assert.equal(keyClass(glass), CLASS_NO_CAST);
  assert.equal((glass >>> 26) & 15, CODE_GLASS);
  // Code 15 stands where the base variant stands: alpha mode and cull are its bind group's to tell (§20, G3's key).
  assert.equal(itemKey(0, 3, 7, 9, true), itemKey(1, 5, 7, 9, true));
  assert.equal(itemKey(0, 3, 7, 9, true), stateKey(CLASS_NO_CAST, CODE_GLASS, 7, 9));
  assert.equal(itemKey(2, 4, 7, 9, true), stateKey(2, 4, 7, 9), 'blended glass: class 2, drawn far to near with the blended items');
  for (const alpha of [0, 1, 2]) assert.equal(itemKey(alpha, 4, 7, 9, false), stateKey(alpha, 4, 7, 9), 'any other item: its state key');
  F32[0] = 1;
  assert.equal(keyClass((BLEND_KEY | blendDepth()) >>> 0), 2);
  // The radix sort keeps that order, the top bit included.
  const keys = [largest, glass, customLast, custom, mask, opaque, stateKey(0, 0, 0, 0)], s = createKeySorter(keys.length);
  keys.forEach((k, i) => { s.keys[i] = k; s.values[i] = i; });
  sortKeys(s, keys.length);
  assert.deepEqual(Array.from(s.values), [6, 5, 4, 3, 2, 1, 0]);
});

// ---- a dynamic set with glass ----

/**
 * Seven materials: 0 opaque (group 0) · 1 blended (group 1) · 2 mask (group 2) · 3 opaque glass (group 3) · 4 mask
 * glass (group 4) · 5 opaque glass on group 1023, the largest a key holds · 6 blended glass (group 5). 1 024 groups.
 */
function materials(): MaterialSet {
  const n = 7, g = FEATURE_GLASS;
  return {
    alphaOf: new Uint8Array([0, 2, 1, 0, 1, 0, 2]), doubleSidedOf: new Uint8Array(n), featuresOf: new Uint32Array([0, 0, 0, g, g, g, g]), features2Of: new Uint32Array(7),
    bindGroupOf: new Uint16Array([0, 1, 2, 3, 4, 1023, 5]), bindGroups: new Array(1024).fill({}),
    uvFold: new Uint8Array(n), uv: new Float32Array(n * 4).map((_, i) => (i % 4 < 2 ? 1 : 0)), uvBakeOf: new Uint16Array(n), names: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
  } as unknown as MaterialSet;
}
const OPAQUE = 0, BLEND = 1, MASK = 2, PANE = 3, PANE_MASK = 4, PANE_TOP = 5, PANE_BLEND = 6;
/** The mesh whose single geometry is row 65 535: with PANE_TOP its key is 2³² − 1. */
const TOP_MESH = 65535;

function table(): FeatureTable {
  const t = createFeatureTable();
  featureIndex(t, FEATURE_GLASS, 'glass');
  return t;
}

interface Thing { handle: number; mesh: number; material: number; at: number[] }

/** A set over 65 536 one-submesh meshes, the instances it holds, and a frame checked against a fresh set. */
function field(capacity: number) {
  const { device } = countingDevice();
  const { arena } = fakeContent(new Array(65536).fill(1));
  const mats = materials(), features = table(), att = createAttachments(), planes = frustum(30);
  const make = (n: number): DynamicSet => createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, n, n, undefined, features);
  const set = make(capacity);
  const things: Thing[] = [];
  let serial = 0;
  const place = (s: DynamicSet, slot: number, at: number[]): void => { s.transforms.set(at, slot * 8); markDirty(s, slot); };
  const spawn = (mesh: number, material: number): Thing => {
    // A distance of its own from the eye (0, 0, 30), in view.
    const d = 4 + 0.001 * serial++, at = [Math.sin(serial) * 0.3 * d, Math.cos(serial) * 0.3 * d, 30 - d];
    const slot = spawnDynamic(set, arena, mats, mesh, { materials: [material] });
    place(set, slot, at);
    const t = { handle: set.handles[slot], mesh, material, at };
    things.push(t);
    return t;
  };
  const kill = (t: Thing): void => { despawnDynamic(set, t.handle); things.splice(things.indexOf(t), 1); };
  const swap = (t: Thing, material: number): void => { setDynamicMaterial(set, arena, mats, liveSlot(set, t.handle), material, undefined, null); t.material = material; };
  const rewrite = (t: Thing, material: number): void => {
    const slot = liveSlot(set, t.handle);
    rewriteDynamic(set, arena, mats, slot, { materials: [material] });
    place(set, slot, t.at);
    t.material = material;
  };
  /** The draws: state, and the places of the instances, sorted within a solid draw (a segment keeps no order). */
  const drawsOf = (s: DynamicSet): string[] => {
    const out: string[] = [], d = s.list.data;
    for (let i = 0; i < s.list.count; i++) {
      const o = i * DRAW_FIELDS, members: string[] = [];
      for (let k = 0; k < d[o + D_INSTANCE_COUNT]; k++) {
        const it = s.drawOrder[d[o + D_FIRST_INSTANCE] + k], t = s.itemInstance[it] * 8;
        members.push(`${s.transforms[t]} ${s.transforms[t + 1]} ${s.transforms[t + 2]} material ${s.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL]}`);
      }
      out.push(`pipeline ${d[o + D_PIPELINE]} textures ${d[o + D_BIND_GROUP]} geometry ${d[o + D_GEOMETRY]}: ${(i < s.opaqueEnd ? members.sort() : members).join(', ')}`);
    }
    return out;
  };
  /** Flush, prepare, the checks of glass-check.ts, and the draws and their bounds against a fresh set's. Returns the glass draws. */
  const frame = (label: string): number => {
    flushRemovals(set, arena, att);
    prepareDynamic(set, arena, planes, 0, 0, 30);
    const glass = checkGlass(set, mats, label);
    const f = make(things.length + 1);
    for (const t of things) place(f, spawnDynamic(f, arena, mats, t.mesh, { materials: [t.material] }), t.at);
    prepareDynamic(f, arena, planes, 0, 0, 30);
    assert.deepEqual(drawsOf(set), drawsOf(f), `${label}: the draws`);
    assert.deepEqual([set.glassStart, set.opaqueEnd, set.list.count], [f.glassStart, f.opaqueEnd, f.list.count], `${label}: glassStart, opaqueEnd, draws`);
    assert.deepEqual([set.casterSegs, set.glassSeg], [f.casterSegs, f.glassSeg].map((x, i) => x + (i === 0 ? emptyBelow(set, NO_CAST_KEY) : emptyBelow(set, GLASS_KEY))), `${label}: the bounds, empty segments counted`);
    return glass;
  };
  return { set, arena, mats, things, spawn, kill, swap, rewrite, frame };
}

/** Segments below `key` that hold no live item (removals leave holes, and empty segments, until a rebuild): a fresh set has none. */
function emptyBelow(set: DynamicSet, key: number): number {
  let n = 0;
  for (let s = 0; s < set.segCount; s++) {
    if (set.segKey[s] >= key) continue;
    let live = false;
    for (let p = s === 0 ? 0 : set.segEnd[s - 1]; p < set.segEnd[s]; p++) if (set.itemInstance[set.sortedSolid[p]] !== NULL_SLOT) live = true;
    if (!live) n++;
  }
  return n;
}

test('segment bounds and glassStart through spawns, removals, rewrites and swaps, on the incremental path and through every rebuild, with the largest key', () => {
  const f = field(6000), { set } = f;
  // Opaque, mask and blended items, opaque and mask glass, blended glass, and the largest key: each on a mesh of its own.
  for (let m = 0; m < 4; m++) f.spawn(m, OPAQUE);
  f.spawn(4, MASK); f.spawn(5, BLEND); f.spawn(6, PANE); f.spawn(7, PANE); f.spawn(8, PANE_MASK); f.spawn(9, PANE_BLEND);
  const top = f.spawn(TOP_MESH, PANE_TOP);
  assert.equal(f.frame('spawned'), 4, 'four glass draws: two opaque, one mask, the largest key');
  assert.equal(set.segKey[set.segCount - 1], 0xffffffff);
  assert.equal(set.segCount - set.glassSeg, 4);
  let rebuilds = set.rebuilds;
  // Incremental: a key below the glass, after it; one among it; a rewrite and swaps across the bound.
  f.spawn(10, MASK);
  f.spawn(11, OPAQUE);
  assert.equal(f.frame('a mask and an opaque key below the glass, listed after it'), 4);
  f.spawn(12, PANE);
  assert.equal(f.frame('a glass key among the glass'), 5);
  f.rewrite(f.things[0], PANE);
  f.rewrite(f.things.find(t => t.mesh === 6)!, MASK);
  f.frame('rewritten: an opaque instance as glass, a glass one as mask');
  f.swap(top, OPAQUE);
  f.frame('the largest key swapped to opaque');
  f.swap(top, PANE_TOP);
  f.swap(f.things.find(t => t.mesh === 7)!, PANE_BLEND);
  f.swap(f.things.find(t => t.mesh === 9)!, PANE_MASK);
  f.frame('swapped back; opaque glass to blended glass and back');
  assert.equal(set.rebuilds, rebuilds, 'all of it incremental');
  // Removals: every glass instance of one key, and the instances below; their segments stay, empty.
  for (const t of f.things.filter(t => t.mesh === 12 || t.mesh === 11)) f.kill(t);
  f.frame('removed: a glass key emptied and a key below the glass');
  assert.equal(set.rebuilds, rebuilds);
  // A burst: thousands of new keys on both sides of the bound in one frame, more list moves than a rebuild costs.
  const capacity = set.itemCapacity;
  for (let m = 0; m < 5000; m++) f.spawn(100 + m, m % 3 === 0 ? PANE : m % 3 === 1 ? OPAQUE : MASK);
  assert.ok(set.orderDirty && set.itemCapacity === capacity, 'a rebuild is due, and not for growth');
  f.frame('a burst of new keys');
  assert.equal(set.rebuilds, ++rebuilds, 'rebuilt');
  // Compaction: most of the burst removed, holes over a quarter of the list; the rebuild drops their segments.
  const segments = set.segCount;
  for (const t of f.things.filter(t => t.mesh >= 100 && t.mesh < 4800)) f.kill(t);
  f.frame('holes compacted');
  assert.equal(set.rebuilds, ++rebuilds, 'one rebuild');
  assert.ok(set.segCount < segments - 4000, `the emptied segments are gone: ${segments} → ${set.segCount}`);
  // Growth: storage full, then one spawn more, of a new key below the glass. The list is rebuilt.
  f.frame('settled');
  while (set.itemTotal < set.itemCapacity) f.spawn(0, OPAQUE);
  assert.equal(set.rebuilds, rebuilds);
  f.spawn(13, OPAQUE);
  assert.ok(set.itemCapacity > capacity, 'grown');
  f.frame('storage grown');
  assert.equal(set.rebuilds, ++rebuilds, 'one rebuild');
  // And on from there: glass on both sides of the burst's remains, the largest key last.
  f.spawn(14, PANE_MASK);
  f.spawn(15, OPAQUE);
  f.swap(f.things.find(t => t.mesh === 4800)!, PANE_BLEND);
  assert.ok(f.frame('after the growth') > 0);
  assert.equal(set.segKey[set.segCount - 1], 0xffffffff);
});

test('no glass: the bounds are the segment count and glassStart is opaqueEnd, as part A then draws every solid', () => {
  const f = field(16), { set } = f;
  assert.deepEqual([set.casterSegs, set.glassSeg, set.glassStart, set.opaqueEnd], [0, 0, 0, 0], 'an empty set');
  f.spawn(0, OPAQUE); f.spawn(1, MASK); f.spawn(2, BLEND);
  assert.equal(f.frame('no glass'), 0);
  assert.deepEqual([set.casterSegs, set.glassSeg, set.segCount], [2, 2, 2]);
  assert.equal(set.glassStart, set.opaqueEnd);
  assert.equal(set.opaqueEnd, 2);
  // Blended glass is no solid: still none in class 3.
  f.spawn(3, PANE_BLEND);
  assert.equal(f.frame('blended glass only'), 0);
  assert.equal(set.segCount, 2);
  // An item's key class decides its list: class 3 is a solid's.
  const pane = f.spawn(4, PANE);
  f.frame('opaque glass');
  const it = itemOf(set, liveSlot(set, pane.handle), 0);
  assert.equal(keyClass(set.itemKey[it]), CLASS_NO_CAST);
  assert.equal(set.itemBlend[it], 0);
  assert.ok(set.itemPos[it] >= 0 && set.sortedSolid[set.itemPos[it]] === it);
});

// ---- statics that read group 3 ----

const at = (mesh: number, x: number, z: number, extra: Partial<ResolvedStatic> = {}): ResolvedStatic =>
  ({ mesh, position: [x, 0.5, z], rotation: [0, 0, 0, 1], scale: 1, ...extra });

test('planStatics: statics with a glass material get no chunk and are neither merged nor instanced; the others are planned as without them', () => {
  const mk = (material: number, second?: number): MeshDesc => {
    const b = builder(); box(b, 1, 1, 1, 1);
    const m = finish(b, 'b', { material });
    return second === undefined ? m : { ...m, submeshes: [{ ...m.submeshes[0], indexCount: 18 }, { ...m.submeshes[0], firstIndex: 18, indexCount: m.submeshes[0].indexCount - 18, material: second }] };
  };
  // Material 2 is glass. Meshes: 0 and 1 plain, 2 glass, 3 half glass (its second submesh), 4 plain.
  const meshes = [mk(0), mk(1), mk(2), mk(0, 2), mk(0)];
  const readsTargets = (m: number): boolean => m === 2;
  const statics = [
    at(0, 1, 1), at(1, 5, 3), at(2, 2, 2), at(0, 20, 1), at(3, 3, 3), at(4, 2, -3),
    at(0, 4, 4, { materials: [2] }), at(2, 6, 6, { materials: [0] }), at(1, 400, 400), at(2, 300, 300),
  ];
  assert.deepEqual(statics.map(s => staticReadsTargets(meshes, s, readsTargets)), [false, false, true, false, true, false, true, false, false, true]);
  const glassy = [2, 4, 6, 9], kept = statics.flatMap((_, i) => (glassy.includes(i) ? [] : [i]));
  for (const merge of [true, false]) {
    const plan = planStatics(meshes, statics, 16, merge, () => true, readsTargets);
    const alone = planStatics(meshes, kept.map(i => statics[i]), 16, merge, () => true);
    assert.deepEqual(plan.spawned, glassy, 'spawned in content order');
    for (const i of glassy) assert.equal(plan.chunkOfStatic[i], -1, `static ${i}: no chunk`);
    assert.equal(plan.chunkCount, alone.chunkCount, 'no chunk of their own: the far glass static at (300, 300) made none');
    assert.deepEqual(Array.from(plan.chunkCasts), Array.from(alone.chunkCasts));
    assert.deepEqual(kept.map(i => plan.chunkOfStatic[i]), Array.from(alone.chunkOfStatic));
    assert.deepEqual(plan.instanced, alone.instanced.map(j => kept[j]), 'instanced: numbered back to the content');
    assert.deepEqual(plan.merged.map(m => ({ ...m, sources: [...m.sources] })), alone.merged.map(m => ({ ...m, sources: m.sources.map(j => kept[j]) })), 'merged: the same groups');
    assert.equal(plan.mergedMeshes.length, alone.mergedMeshes.length);
    for (const i of glassy) {
      assert.ok(!plan.instanced.includes(i) && !plan.merged.some(m => m.sources.includes(i)), `static ${i}: neither instanced nor merged`);
    }
  }
  // Without the predicate, or with none reading group 3, the plan is the one it always was.
  const none = planStatics(meshes, statics, 16, true, () => true);
  assert.deepEqual(none.spawned, []);
  assert.deepEqual(planStatics(meshes, statics, 16, true, () => true, () => false), none);
});

test('spawnStatics: a glass static becomes a dynamic instance with its materials, tint, light mask, shadow flag, place, per-axis scale and lightmap', () => {
  const { device } = countingDevice();
  // Rows: 0 mesh 0; 1 mesh 1; 2 and 3 mesh 1's stretch and mirror twins.
  const { arena } = fakeContent([1, 1, 1, 1]);
  (arena as { twinGeometry: Int32Array }).twinGeometry = Int32Array.from([-1, 2, -1, -1]);
  arena.geometry.features[2] = FEATURE_STRETCH;
  arena.geometry.features[3] = (FEATURE_STRETCH | FEATURE_MIRROR) >>> 0;
  const features = table();
  for (const w of [FEATURE_STRETCH, FEATURE_STRETCH | FEATURE_MIRROR]) { featureIndex(features, w, 'twin'); featureIndex(features, w | FEATURE_GLASS, 'glass twin'); }
  const listed = Uint8Array.from([0, 1, 0, 0]);
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 8, 8, undefined, features, { arena, listed });
  const mats = materials();
  const statics = [
    at(0, 1, 2, { materials: [PANE_MASK], tint: [0.5, 0.25, 1, 0.75], lightMask: 5, castShadows: false, rotation: [0, 0.6, 0, 0.8], scale: 2.5 }),
    at(1, -3, 4, { materials: [PANE], scale: [2, -1, 0.5], lightmap: { atlas: 3, scale: [0.5, 0.25], offset: [0.125, 0.75] } }),
  ];
  spawnStatics(set, arena as MeshArena, mats, statics, [0, 1]);
  assert.equal(set.alive, 2);
  const [a, b] = [1, 2];
  // The first: a uniform scale, its tint, light mask and shadow flag; mask glass in class 3.
  assert.deepEqual(Array.from(set.transforms.subarray(a * 8, a * 8 + 8)), [1, 0.5, 2, 2.5, 0, 0.6000000238418579, 0, 0.800000011920929]);
  assert.equal(set.castShadow[a], 0);
  const ia = itemOf(set, a, 0), ra = ia * INSTANCE_FLOATS;
  assert.deepEqual(Array.from(set.records.subarray(ra + I_TINT, ra + I_TINT + 4)), [0.5, 0.25, 1, 0.75]);
  assert.equal(set.recordsU32[ra + I_LIGHT_MASK], 5);
  assert.equal(set.recordsU32[ra + I_MATERIAL], PANE_MASK);
  assert.equal(set.recordsU32[ra + I_FLAGS], 0, 'no lightmap');
  assert.equal(keyClass(set.itemKey[ia]), CLASS_NO_CAST);
  // The second: a per-axis scale with one negative axis, so its mirror row; its lightmap in its record.
  assert.equal(set.transforms[b * 8 + 3], 2, 'word 3: the largest |axis|');
  assert.deepEqual(Array.from(set.st!.ratios.subarray(b * 4, b * 4 + 3)), [1, -0.5, 0.25]);
  assert.equal(set.st!.mirrored[b], 1);
  const ib = itemOf(set, b, 0), rb = ib * INSTANCE_FLOATS;
  assert.equal(set.itemGeometry[ib], 3, 'the mirror row');
  assert.equal(set.itemKey[ib], itemKey(0, 0, 3, 3, true));
  assert.equal(set.castShadow[b], 1);
  assert.deepEqual(Array.from(set.records.subarray(rb + I_LIGHTMAP, rb + I_LIGHTMAP + 4)), [0.5, 0.25, 0.125, 0.75]);
  assert.equal(set.recordsU32[rb + I_FLAGS], INSTANCE_FLAG_LIGHTMAP | (3 << INSTANCE_FLAG_ATLAS_SHIFT));
  // Both queued for upload, and drawn as glass.
  for (const it of [ia, ib]) assert.equal(set.coldMark[it], 1);
  prepareDynamic(set, arena as MeshArena, frustum(30), 0, 0, 30);
  checkGlass(set, mats, 'spawned statics');
  // A per-axis scale on a mesh the dynamic set does not list fails, naming the mesh (the scene build lists it).
  assert.throws(() => spawnStatics(set, arena as MeshArena, mats, [at(0, 0, 0, { materials: [PANE], scale: [1, 2, 1] })], [0]),
    (e: Error) => e instanceof EngineError && /setScale: \(1, 2, 1\) on an instance of mesh 0: unequal or negative components need stretch: true on the mesh/.test(e.message));
});
