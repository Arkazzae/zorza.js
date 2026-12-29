// The culling hierarchies (src/render/cull-tree.ts) against the flat loops they stand in for: over random scenes and
// cameras, after inserts, moves, removals, handle reuse and edits, every list must be the flat loop's, entry for entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChunkTree, InstanceGroups } from '../../src/render/cull-tree.ts';
import { cullChunks, type StaticWorld } from '../../src/render/static-world.ts';
import {
  despawnDynamic, markDirty, markDirtyRange, prepareDynamic, releaseDynamic, setDynamicMaterial, setDynamicVisible, spawnDynamic, type DynamicSet,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { TRANSFORM_FLOATS, writeTransform } from '../../src/render/instance-layout.ts';
import { createFeatureTable, featureIndex } from '../../src/render/forward-variants.ts';
import { FEATURE_GLASS } from '../../src/render/materials.ts';
import { DRAW_FIELDS } from '../../src/render/draw-list.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { countingDevice, fakeContent } from './fakes.ts';

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/** Cameras of every sort: inside and outside the scene, wide and narrow, orthographic, and looking along an axis (zero plane terms). */
function camera(random: () => number, spread: number): Camera {
  const kind = random();
  const c = kind < 0.2 ? createCamera({ projection: 'orthographic', height: 5 + random() * spread, far: 4 * spread })
    : createCamera(kind < 0.4 ? 0.1 : 0.3 + random() * 2);
  const at = (): number => (random() - 0.5) * spread * 1.5;
  if (random() < 0.15) lookAt(c, 0, 0, spread, 0, 0, 0);
  else lookAt(c, at(), at() * 0.3, at(), at(), at() * 0.3, at());
  updateCamera(c, random() < 0.5 ? 1 : 16 / 9);
  return c;
}

// --- Static chunks -------------------------------------------------------------------------------------------------

function box(random: () => number, out: Float32Array, c: number, spread: number): void {
  const kind = random();
  if (kind < 0.04) { out.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c * 6); return; }
  if (kind < 0.05) { out.set([NaN, 0, 0, 1, 1, 1], c * 6); return; }
  const size = kind < 0.08 ? spread * 2 : kind < 0.12 ? 0 : random() * 8;
  for (let k = 0; k < 3; k++) {
    const lo = Math.round((random() - 0.5) * spread * (k === 1 ? 0.2 : 1));
    out[c * 6 + k] = lo;
    out[c * 6 + 3 + k] = lo + size;
  }
}

function assertChunks(tree: ChunkTree, boxes: Float32Array, count: number, planes: Float32Array, order: Int32Array | null, note: string): number {
  const flat = { tree: null, chunkCount: count, chunkAabb: boxes } as unknown as StaticWorld;
  const a = new Int32Array(count), b = new Int32Array(count);
  const n = cullChunks(flat, planes, a, order);
  const m = cullChunks({ ...flat, tree } as StaticWorld, planes, b, order);
  assert.deepEqual(Array.from(b.subarray(0, m)), Array.from(a.subarray(0, n)), note);
  return n;
}

test('chunk tree: the flat loop\'s list over random worlds and cameras, through moves, removals, inserts and reuse', () => {
  let kept = 0, tested = 0, rebuilds = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const random = rng(seed * 977);
    let count = 1 + Math.floor(random() * (seed % 3 === 0 ? 1500 : 200));
    const spread = 40 + random() * 400;
    let boxes = new Float32Array(count * 6);
    for (let c = 0; c < count; c++) box(random, boxes, c, spread);
    const tree = new ChunkTree(boxes, count);
    for (let step = 0; step < 14; step++) {
      for (let v = 0; v < 6; v++) {
        const c = camera(random, spread);
        const order = v === 5 ? Int32Array.from({ length: count }, (_, i) => count - 1 - i) : null;
        kept += assertChunks(tree, boxes, count, c.planes, order, `seed ${seed} step ${step} view ${v}`);
        tested += count;
      }
      // A scene edit: some chunks move, some empty, some emptied ones are filled again, and new ones are appended.
      const touched: number[] = [];
      const share = step % 5 === 4 ? 0.6 : 0.05;
      for (let c = 0; c < count; c++) {
        if (random() >= share) continue;
        if (random() < 0.25) boxes.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c * 6);
        else box(random, boxes, c, spread * (step === 9 ? 6 : 1));
        touched.push(c);
      }
      const grow = step % 3 === 2 ? Math.floor(random() * 30) : step === 7 ? count : 0;
      if (grow > 0) {
        const next = new Float32Array((count + grow) * 6);
        next.set(boxes);
        for (let c = count; c < count + grow; c++) { box(random, next, c, spread); touched.push(c); }
        boxes = next;
        count += grow;
      }
      tree.update(boxes, count, touched);
    }
    rebuilds += tree.rebuilds - 1;
  }
  assert.ok(kept > tested * 0.05 && kept < tested * 0.95, `the cameras saw some and not all: ${kept} of ${tested}`);
  assert.ok(rebuilds > 0, 'quality degraded at least once and the tree was built again');
});

test('chunk tree: an empty world and a world of empty chunks', () => {
  const c = camera(rng(5), 50);
  for (const count of [0, 1, 40]) {
    const boxes = new Float32Array(count * 6);
    for (let i = 0; i < count; i++) boxes.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], i * 6);
    assertChunks(new ChunkTree(boxes, count), boxes, count, c.planes, null, `${count} empty`);
    // Looking down an axis, planes have zero terms, for which the flat loop keeps an empty box (NaN): so does the tree.
    const axis = createCamera({ projection: 'orthographic', height: 10 });
    lookAt(axis, 0, 0, 10, 0, 0, 0);
    updateCamera(axis, 1);
    assertChunks(new ChunkTree(boxes, count), boxes, count, axis.planes, null, `${count} empty, axis-aligned`);
  }
});

// --- Stationary instances of a dynamic set -------------------------------------------------------------------------

const SUBMESHES = [1, 2, 3, 1];

function content() {
  const { arena } = fakeContent(SUBMESHES);
  // Materials: two opaque bind groups, a mask, a blend, one that casts no shadow and the engine's glass, so there are
  // several segments, the class-3 and glass ones among them.
  const materials = {
    alphaOf: new Uint8Array([0, 0, 1, 2, 0, 0]), doubleSidedOf: new Uint8Array([0, 1, 0, 0, 0, 0]), featuresOf: new Uint32Array([0, 0, 0, 0, 0, FEATURE_GLASS]), features2Of: new Uint32Array(6),
    bindGroupOf: new Uint16Array([0, 1, 2, 3, 0, 1]), bindGroups: [{}, {}, {}, {}], noCastOf: new Uint8Array([0, 0, 0, 0, 1, 0]),
    uvFold: new Uint8Array(6), uv: new Float32Array(24), uvBakeOf: new Uint16Array(6), names: ['a', 'b', 'c', 'd', 'e', 'f'],
  } as unknown as Parameters<typeof spawnDynamic>[2];
  return { arena, materials };
}

interface Set_ { set: DynamicSet; arena: ReturnType<typeof content>['arena']; materials: ReturnType<typeof content>['materials']; }

function makeSet(): Set_ {
  const { device } = countingDevice();
  const { arena, materials } = content();
  const features = createFeatureTable();
  featureIndex(features, FEATURE_GLASS, 'test');
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 64, 160, undefined, features);
  return { set, arena, materials };
}

/** Applies one random operation; the same random stream applies it alike to both sets. */
function operate(s: Set_, random: () => number, spread: number, handles: number[]): void {
  const { set, arena, materials } = s;
  const kind = random();
  const pick = (): number => handles.length === 0 ? -1 : handles[Math.floor(random() * handles.length)];
  const pose = (slot: number, scale = 0.2 + random() * 3): void => {
    writeTransform(set.transforms, slot, (random() - 0.5) * spread, (random() - 0.5) * spread * 0.2, (random() - 0.5) * spread, 0, 0, 0, 1, scale);
    markDirty(set, slot);
  };
  if (kind < 0.55) {
    // A spawn, most of them statics; a reused slot and handle when one is free.
    const mesh = Math.floor(random() * SUBMESHES.length);
    const overrides = random() < 0.5 ? Array.from({ length: SUBMESHES[mesh] }, () => Math.floor(random() * 6)) : undefined;
    const isStatic = random() < 0.85;
    const slot = spawnDynamic(set, arena, materials, mesh, { materials: overrides, visibility: random() < 0.1 ? 2 : undefined });
    if (isStatic) set.staticSlot[slot] = 1;
    pose(slot);
    handles.push(slot);
  } else if (kind < 0.67) {
    const h = pick();
    if (h < 0 || set.handles[h] === 0) return;
    despawnDynamic(set, set.handles[h]);
    handles.splice(handles.indexOf(h), 1);
    for (let k = 0; k < set.pendingCount; k++) releaseDynamic(set, arena, set.pending[k]);
    set.pendingCount = 0;
  } else if (kind < 0.75) {
    const h = pick();
    if (h >= 0) pose(h);
  } else if (kind < 0.8) {
    const h = pick();
    if (h >= 0) setDynamicVisible(set, arena, h, random() < 0.4);
  } else if (kind < 0.85) {
    const h = pick();
    if (h >= 0) setDynamicMaterial(set, arena, materials, h, Math.floor(random() * 6), undefined);
  } else if (kind < 0.88) {
    // A bulk write with its range.
    if (set.count < 3) return;
    const first = 1 + Math.floor(random() * (set.count - 2)), n = Math.min(set.count - first, 1 + Math.floor(random() * 5));
    for (let h = first; h < first + n; h++) set.transforms[h * TRANSFORM_FLOATS] += 3;
    markDirtyRange(set, first, n);
  } else if (kind < 0.9) {
    const h = pick();
    if (h >= 0) pose(h, set.transforms[h * TRANSFORM_FLOATS + 3] * 2);
  }
}

function snapshot(set: DynamicSet) {
  return {
    draws: Array.from(set.list.data.subarray(0, set.list.count * DRAW_FIELDS)), order: Array.from(set.drawOrder.subarray(0, set.visibleItems)),
    glassStart: set.glassStart, opaqueEnd: set.opaqueEnd, visibleItems: set.visibleItems, culled: set.culled, triangles: set.triangles,
  };
}

test('instance groups: the flat loop\'s draws over random scenes and cameras, through spawns, removals, moves, hides and material swaps', () => {
  let grouped = 0, frames = 0, rebuilds = 0, seen = 0, glass = 0;
  for (let seed = 1; seed <= 16; seed++) {
    const flat = makeSet(), tree = makeSet(), handlesA: number[] = [], handlesB: number[] = [];
    const a = rng(seed * 131), b = rng(seed * 131), cameras = rng(seed);
    const spread = 40 + seed * 20;
    const build = seed % 3 === 0 ? 700 : 150;
    for (let i = 0; i < build; i++) { operate(flat, a, spread, handlesA); operate(tree, b, spread, handlesB); }
    prepareDynamic(flat.set, flat.arena, camera(rng(1), spread).planes, 0, 0, 0);
    prepareDynamic(tree.set, tree.arena, camera(rng(1), spread).planes, 0, 0, 0);
    tree.set.groups = new InstanceGroups(tree.set);
    // Every view through the groups, however much it keeps; odd seeds leave the choice to the groups.
    if (seed % 2 === 0) tree.set.groups.share = 1;
    for (let step = 0; step < 60; step++) {
      // Rare changes, and now and then a burst, as a scene edit makes.
      const ops = step % 17 === 16 ? 120 : Math.floor(cameras() * 4);
      for (let i = 0; i < ops; i++) { operate(flat, a, spread, handlesA); operate(tree, b, spread, handlesB); }
      const c = camera(cameras, spread), mask = cameras() < 0.1 ? 1 : 0xffffffff;
      const p = c.position;
      prepareDynamic(flat.set, flat.arena, c.planes, p[0], p[1], p[2], false, 0, 0, 0, mask);
      prepareDynamic(tree.set, tree.arena, c.planes, p[0], p[1], p[2], false, 0, 0, 0, mask);
      assert.deepEqual(snapshot(tree.set), snapshot(flat.set), `seed ${seed} step ${step}`);
      frames++;
      seen += flat.set.visibleItems;
      if (flat.set.glassStart < flat.set.opaqueEnd) glass++;
      if (tree.set.groups.members > 0 && mask === 0xffffffff) grouped++;
    }
    rebuilds += tree.set.groups.rebuilds - 1;
  }
  assert.ok(grouped > frames * 0.7 && seen > 0, `the groups had members in ${grouped} of ${frames} frames`);
  assert.ok(glass > 100, `glass was in view in ${glass} frames`);
  assert.ok(rebuilds > 0, 'the groups were built again after the scene changed');
});

test('instance groups: a moved static leaves its group at once and is found where it went', () => {
  const { set, arena, materials } = makeSet();
  for (let i = 0; i < 40; i++) {
    const slot = spawnDynamic(set, arena, materials, 0);
    set.staticSlot[slot] = 1;
    writeTransform(set.transforms, slot, 1000 + i, 0, 0, 0, 0, 0, 1, 1);
    markDirty(set, slot);
  }
  const c = createCamera(1);
  lookAt(c, 0, 0, 10, 0, 0, 0);
  updateCamera(c, 1);
  set.groups = new InstanceGroups(set);
  prepareDynamic(set, arena, c.planes, 0, 0, 10);
  assert.equal(set.visibleItems, 0);
  assert.equal(set.groups.members, 40);
  writeTransform(set.transforms, 7, 0, 0, 0, 0, 0, 0, 1, 1);
  markDirty(set, 7);
  prepareDynamic(set, arena, c.planes, 0, 0, 10);
  assert.equal(set.visibleItems, 1);
  assert.equal(set.drawOrder[0], set.firstItem[7]);
  assert.equal(set.groups.members, 39);
});

test('instance groups: conservative for displacement, mirrors and stretched scales, as the flat sphere is', () => {
  const flat = makeSet(), tree = makeSet();
  for (const s of [flat, tree]) {
    const random = rng(9);
    for (let i = 0; i < 200; i++) {
      const slot = spawnDynamic(s.set, s.arena, s.materials, 0);
      s.set.staticSlot[slot] = 1;
      // What stretch and displacement leave on a slot: a larger radius, and word 3 the largest axis scale.
      s.set.cullRadius[slot] = 1 + random() * 20;
      writeTransform(s.set.transforms, slot, (random() - 0.5) * 300, 0, (random() - 0.5) * 300, 0, 0, 0, 1, random() * 5);
    }
  }
  tree.set.groups = new InstanceGroups(tree.set);
  tree.set.groups.share = 1;
  const cameras = rng(3);
  for (let v = 0; v < 200; v++) {
    const c = camera(cameras, 300);
    prepareDynamic(flat.set, flat.arena, c.planes, 0, 0, 0);
    prepareDynamic(tree.set, tree.arena, c.planes, 0, 0, 0);
    assert.deepEqual(snapshot(tree.set), snapshot(flat.set), `view ${v}`);
  }
});

test('instance groups: coincident statics and a far outlier give the flat lists, and the rest is still grouped by place', () => {
  const flat = makeSet(), tree = makeSet();
  for (const s of [flat, tree]) {
    const random = rng(21);
    const put = (x: number, y: number, z: number): void => {
      const slot = spawnDynamic(s.set, s.arena, s.materials, 0);
      s.set.staticSlot[slot] = 1;
      writeTransform(s.set.transforms, slot, x, y, z, 0, 0, 0, 1, 1);
      markDirty(s.set, slot);
    };
    // One instance a million units out puts all the others into one cell of the first grid.
    put(1e6, 0, 0);
    for (let i = 0; i < 200; i++) put(10, 0, 10);
    for (let i = 0; i < 3000; i++) put((random() - 0.5) * 400, 0, (random() - 0.5) * 400);
  }
  tree.set.groups = new InstanceGroups(tree.set);
  const near = createCamera(0.5);
  lookAt(near, 150, 2, 150, 200, 2, 200);
  updateCamera(near, 1);
  // Grouped by place, a narrow view of one corner rejects nearly all of the field and goes through the groups.
  assert.equal(tree.set.groups.takes(tree.set, near.planes), true);
  tree.set.groups.share = 1;
  const cameras = rng(4);
  for (let v = 0; v < 60; v++) {
    const c = v === 0 ? near : camera(cameras, 400);
    prepareDynamic(flat.set, flat.arena, c.planes, 0, 0, 0);
    prepareDynamic(tree.set, tree.arena, c.planes, 0, 0, 0);
    assert.deepEqual(snapshot(tree.set), snapshot(flat.set), `view ${v}`);
  }
});
