// The caster cull of the shadow views (shadow-maps.ts, cullCasters), driven
// through prepareShadows on a fake device. Its loop has no branch on the
// outcome (it reads signs) and makes one draw per state segment, so every
// view's draws and order are compared with plain comparisons and a run merge
// per item, and what prepareShadows concludes from the kept casters (a view
// is refreshed or left alone) with a plain scan of them. The engine's glass (a feature word with the glass bit,
// ARCHITECTURE §20, piece G1) sorts after the casters in class 3 and is in no view: the reference leaves it out by its
// material, and the cull loops never reach its segments.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  despawnDynamic, markDirty, markDirtyRange, NULL_SLOT, prepareDynamic, rewriteDynamic, setDynamicMaterial, setDynamicTint, setDynamicUvTransform,
  setDynamicVisible, spawnDynamic,
  type DynamicSet, type SpawnOptions,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { createFeatureTable, featureIndex, type FeatureTable } from '../../src/render/forward-pipelines.ts';
import { INSTANCE_FLOATS, I_MATERIAL } from '../../src/render/instance-layout.ts';
import { LIGHT_FLOATS, L_POS, writeLight, type LightList } from '../../src/render/lights.ts';
import { createLightList } from '../../src/render/lights-webgpu.ts';
import * as shadowFrame from '../../src/render/shadow-pass.ts';
import { bindShadowScene, prepareShadows } from '../../src/render/shadow-pass.ts';
import { createShadowSystem, SHADOW_CASCADE, SHADOW_SPOT, type ShadowSystem } from '../../src/render/shadow-maps.ts';
import type { ShadowPipelines } from '../../src/render/shadow-pipelines.ts';
import type { StaticWorld } from '../../src/render/static-world.ts';
import { DRAW_FIELDS, D_GEOMETRY, D_INSTANCE_COUNT } from '../../src/render/draw-list.ts';
import { FRAME_FLOATS } from '../../src/render/material-layout.ts';
import { ALPHA_MASK, FEATURE_GLASS, type MaterialSet } from '../../src/render/materials.ts';
import { LAYOUT_SKINNED, type MeshArena } from '../../src/render/meshes.ts';
import { TIERS } from '../../src/render/quality.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { createAttachments } from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { keyClass } from '../../src/render/sort.ts';
import { countingDevice, fakeContent, fakeMaterials } from './fakes.ts';
import { checkGlass } from './glass-check.ts';

/**
 * fakeMaterials' five and glass (FEATURE_GLASS), each alpha mode on a texture set of its own: 5 opaque glass, 6 mask
 * glass, 7 blended glass. Spawns with these overrides read the same indices as the fixture's own materials.
 */
function glassMaterials(): MaterialSet {
  const m = fakeMaterials() as unknown as Record<string, unknown>;
  const grow = <T extends Uint8Array | Uint16Array | Uint32Array>(a: T, extra: number[]): T => { const b = new (a.constructor as new (n: number) => T)(a.length + extra.length); b.set(a); b.set(extra, a.length); return b; };
  return {
    ...m,
    alphaOf: grow(m.alphaOf as Uint8Array, [0, 1, 2]), doubleSidedOf: grow(m.doubleSidedOf as Uint8Array, [0, 0, 0]),
    featuresOf: grow(m.featuresOf as Uint32Array, [FEATURE_GLASS, FEATURE_GLASS, FEATURE_GLASS]), bindGroupOf: grow(m.bindGroupOf as Uint16Array, [3, 4, 5]), features2Of: grow(m.features2Of as Uint32Array, [0, 0, 0]),
    bindGroups: [{}, {}, {}, {}, {}, {}], uvFold: grow(m.uvFold as Uint8Array, [0, 0, 0]), uv: new Float32Array(32).map((_, i) => (i % 4 < 2 ? 1 : 0)),
    uvBakeOf: grow(m.uvBakeOf as Uint16Array, [0, 0, 0]), names: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
  } as unknown as MaterialSet;
}
const GLASS_MATERIALS = glassMaterials();
const PANE = 5, PANE_MASK = 6, PANE_BLEND = 7;
/** Whether item `it` holds a glass material: told by its record, as the reference must not trust the keys. */
const isGlass = (set: DynamicSet, it: number): boolean => (GLASS_MATERIALS.featuresOf[set.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL]] & FEATURE_GLASS) !== 0;

const SPOT = { x: 0, y: 20, z: 0, range: 30 };
const SKINNED = 4, NO_CASTERS = 1;
/** The skinned casters' rig: the joints from 300 on, and the write of it a frame with `jointsDirty` makes. */
const RIG: SpawnOptions = { jointOffset: 300 }, RIG_END = 364;

interface Fixture {
  device: GPUDevice; set: DynamicSet; arena: MeshArena; materials: MaterialSet; sys: ShadowSystem; lights: LightList; camera: Camera;
  slots: number[]; handles: number[]; edge: { at: number; outside: number; inside: number }; skinned: number[];
  render(jointsDirty?: boolean, from?: number, end?: number): void;
}

/**
 * A sun with two cascades and a spot light pointing straight down, over 2 400 instances scattered
 * in and out of every view in no order. Meshes 0–2 are opaque (2 has two submeshes), 3 is blended
 * (never listed), 4 is skinned; every instance of mesh 1 is spawned not casting, so its segment
 * keeps nothing in any view while its neighbours do. Unit cull radii, so a sphere can rest
 * exactly at the spot light's range.
 */
function fixture(itemCapacity = 1024, features: FeatureTable | null = null): Fixture {
  const { device } = countingDevice();
  const { arena, materials } = fakeContent([1, 1, 2, 1, 1], [4]);
  (arena.meshLayout as Uint8Array)[SKINNED] = LAYOUT_SKINNED;
  (arena.geometry.layout as Uint8Array)[arena.firstGeometry[SKINNED]] = LAYOUT_SKINNED;
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 512, itemCapacity, undefined, features);
  const lights = createLightList(device, createMemory(), 4);
  writeLight(lights, 0, { kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, layer: 0, castShadows: true, shadow: { cascades: 2, distance: 60 } });
  writeLight(lights, 1, { kind: 'spot', position: [SPOT.x, SPOT.y, SPOT.z], direction: [0, -1, 0], color: [1, 1, 1], intensity: 50, range: SPOT.range, layer: 0, innerAngle: 0.6 * 0.8, outerAngle: 0.6, castShadows: true });
  const pipelines = { viewLayout: {}, depth: [], clear: {} } as unknown as ShadowPipelines;
  const sys = createShadowSystem(device, createMemory(), pipelines, TIERS.high, lights, {} as GPUTextureView, undefined, shadowFrame);
  const world = { chunkCount: 0, chunkAabb: new Float32Array(0), bounds: new Float32Array([-50, -12, -50, 50, 4, 50]), shadowBundles: [], shadowDraws: new Uint32Array(0) } as unknown as StaticWorld;
  bindShadowScene(sys, world, set, arena, materials.bindGroups, {} as GPUBindGroupLayout);
  const camera = createCamera();
  lookAt(camera, 0, 30, 40, 0, 0, 0);
  updateCamera(camera, 16 / 9);

  let seed = 7;
  const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  const slots: number[] = [], handles: number[] = [];
  const add = (mesh: number, x: number, y: number, z: number, scale: number, opts?: SpawnOptions): number => {
    const slot = spawnDynamic(set, arena, materials, mesh, opts);
    set.transforms.set([x, y, z, scale], slot * 8);
    markDirty(set, slot);
    slots.push(slot); handles.push(set.handles[slot]);
    return slot;
  };
  for (let i = 0; i < 2400; i++) {
    const mesh = i % 4;
    const scale = i % 23 === 0 ? 0 : i % 29 === 0 ? -1.5 : i % 31 === 0 ? 12 : 0.5 + rnd();
    add(mesh, (rnd() - 0.5) * 90, rnd() * 3, (rnd() - 0.5) * 90, scale, mesh === NO_CASTERS || i % 17 === 0 ? { castShadows: false } : i % 13 === 0 ? { visible: false } : undefined);
  }
  // On the spot light's axis: a sphere exactly at its range ((30 + 1)² = 31², kept), one a millimetre beyond and one a millimetre inside.
  const edge = { at: add(0, 0, SPOT.y - 31, 0, 1), outside: add(0, 0, SPOT.y - 31.001, 0, 1), inside: add(0, 0, SPOT.y - 30.999, 0, 1) };
  // Skinned casters beside the spot light's cone, inside the sun's cascades.
  const skinned = [add(SKINNED, 20, 0, 14, 1, RIG), add(SKINNED, 21, 0, 16, 1, RIG), add(SKINNED, 22, 0, 12, 1, RIG)];
  const att = createAttachments();
  const layers = new Float32Array(8).fill(1), f = new Float32Array(FRAME_FLOATS);
  return {
    device, set, arena, materials, sys, lights, camera, slots, handles, edge, skinned,
    // The renderer's order: the removal flush, the dynamic set, the shadow views.
    render(jointsDirty = false, from = 300, end = RIG_END) {
      flushRemovals(set, arena, att);
      prepareDynamic(set, arena, camera.planes, camera.position[0], camera.position[1], camera.position[2]);
      prepareShadows(sys, lights, camera, layers, jointsDirty ? from : 0, jointsDirty ? end : 0, f);
    },
  };
}

interface Kept { draws: number[]; order: number[]; slots: Set<number>; dirty: boolean }

/**
 * View v by the plain rules: comparisons per plane, the range for a local light (`range` replaces
 * the light's own), and equal consecutive states merged into one draw.
 */
function reference(fx: Fixture, v: number, jointsDirty: boolean, range?: number): Kept {
  const { set, arena, sys, lights } = fx;
  const planes = sys.planes[v], local = sys.kind[v] !== SHADOW_CASCADE, lo = sys.lightOf[v] * LIGHT_FLOATS + L_POS;
  const lx = lights.f32[lo], ly = lights.f32[lo + 1], lz = lights.f32[lo + 2], lr = range ?? lights.f32[lo + 3];
  const base = v * sys.itemCapacity, tr = set.transforms;
  const draws: number[] = [], order: number[] = [], kept = new Set<number>();
  let dirty = false, pv = -1, pb = -1, pg = -1;
  for (let k = 0; k < set.solidCount; k++) {
    const it = set.sortedSolid[k], h = set.itemInstance[it];
    if (set.visible[h] === 0 || set.castShadow[h] === 0 || isGlass(set, it)) continue;
    const o = h * 8, x = tr[o], y = tr[o + 1], z = tr[o + 2], rad = arena.cullRadius[set.mesh[h]] * tr[o + 3], r = -rad;
    let inside = true;
    for (let p = 0; p < 5; p++) if (planes[p * 4] * x + planes[p * 4 + 1] * y + planes[p * 4 + 2] * z + planes[p * 4 + 3] < r) inside = false;
    if (!inside) continue;
    if (local) {
      const dx = x - lx, dy = y - ly, dz = z - lz, rr = lr + rad;
      if (dx * dx + dy * dy + dz * dz > rr * rr) continue;
    }
    const vv = set.itemVariant[it], b = set.itemBindGroup[it], g = set.itemGeometry[it];
    if (vv === pv && b === pb && g === pg) draws[draws.length - DRAW_FIELDS + D_INSTANCE_COUNT]++;
    else { draws.push(vv, b, g, base + order.length, 1); pv = vv; pb = b; pg = g; }
    order.push(it);
    kept.add(h);
    if (set.moved[h] !== 0 || (h >= set.movedRangeFirst && h < set.movedRangeEnd) || (jointsDirty && arena.meshLayout[set.mesh[h]] === LAYOUT_SKINNED)) dirty = true;
  }
  return { draws, order, slots: kept, dirty };
}

/** Every view's draw list and order range against the reference; returns the references. */
function checkViews(fx: Fixture, jointsDirty: boolean, label: string): Kept[] {
  const { sys } = fx, refs: Kept[] = [];
  for (let v = 0; v < sys.viewCount; v++) {
    const ref = reference(fx, v, jointsDirty), list = sys.lists[v], base = v * sys.itemCapacity;
    assert.deepEqual(Array.from(list.data.subarray(0, list.count * DRAW_FIELDS)), ref.draws, `${label}: draws of view ${v}`);
    assert.deepEqual(Array.from(sys.order.subarray(base, base + ref.order.length)), ref.order, `${label}: order of view ${v}`);
    assert.equal(sys.dynCount[v], ref.order.length, `${label}: caster count of view ${v}`);
    refs.push(ref);
  }
  return refs;
}

const updatedViews = (sys: ShadowSystem): number[] => Array.from(sys.updateList.subarray(0, sys.updateCount)).sort((a, b) => a - b);

test('shadow views keep the hook words directly after their projection matrix', () => {
  const { sys, render } = fixture();
  sys.animated = true;
  sys.materialStride = 17;
  sys.fieldStride = 3;
  render();
  assert.ok(sys.viewCount > 1);
  for (let view = 0; view < sys.viewCount; view++) {
    const start = view * 64;
    assert.deepEqual(sys.viewData.slice(start, start + 16), sys.viewProjOf[view]);
    assert.deepEqual([...sys.viewData.slice(start + 16, start + 20)], [0, 17, 3, 0]);
  }
});

test('shadow views: the caster cull keeps exactly the casters the plain comparisons keep, one draw per state segment', () => {
  const fx = fixture(), { sys, set } = fx;
  assert.equal(sys.viewCount, 3);
  assert.deepEqual(Array.from(sys.kind), [SHADOW_CASCADE, SHADOW_CASCADE, SHADOW_SPOT]);
  fx.render();
  assert.equal(set.segCount, 5, 'five opaque states: meshes 0 and 1, the two submeshes of mesh 2, mesh 4');
  assert.equal(set.segEnd[set.segCount - 1], set.solidCount);
  assert.deepEqual(updatedViews(sys), [0, 1, 2], 'the first frame fills every view');
  const refs = checkViews(fx, false, 'first frame');
  const spot = refs[2];
  for (let v = 0; v < 3; v++) {
    const n = refs[v].order.length, geometries = refs[v].draws.filter((_, i) => i % DRAW_FIELDS === D_GEOMETRY);
    assert.ok(n > 20 && n < set.solidCount - 20, `view ${v} keeps some of the items and not all: ${n} of ${set.solidCount}`);
    // The segment of mesh 1 (it never casts) lies between segments that keep something.
    assert.deepEqual(geometries.slice(0, 3), [0, 2, 3], `view ${v}: one draw per segment that kept anything`);
  }
  assert.ok(spot.slots.has(fx.edge.at), 'a sphere exactly at the range is kept');
  assert.ok(spot.slots.has(fx.edge.inside));
  assert.ok(!spot.slots.has(fx.edge.outside), 'one a millimetre beyond the range is not kept');
  assert.ok(reference(fx, 2, false, 1e6).slots.has(fx.edge.outside), 'and the range alone rejects it: it is inside the planes');
  for (const s of fx.skinned) assert.ok(!spot.slots.has(s) && (refs[0].slots.has(s) || refs[1].slots.has(s)), 'the skinned casters are in the cascades only');

  // Hidden, shown, despawned (holes in the sorted list), respawned, rescaled and moved casters, with storage growing: still the plain result.
  const { arena, materials } = fx;
  let seed = 99, holes = 0;
  const pick = (n: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
  for (let frame = 0; frame < 12; frame++) {
    for (let c = 0; c < 150; c++) {
      const i = pick(2400), slot = fx.slots[i], alive = set.handles[slot] === fx.handles[i], op = pick(6);
      if (!alive) {
        if (op > 2) continue;
        const fresh = spawnDynamic(set, arena, materials, pick(4));
        set.transforms.set([(pick(90) - 45), pick(3), (pick(90) - 45), 1], fresh * 8);
        markDirty(set, fresh);
        fx.slots[i] = fresh; fx.handles[i] = set.handles[fresh];
      } else if (op === 0) setDynamicVisible(set, arena, slot, pick(2) === 0);
      else if (op === 1 || op === 2) despawnDynamic(set, fx.handles[i]);
      else if (op === 3) { set.transforms[slot * 8 + 3] = [0, -2, 0.75, 9][pick(4)]; markDirty(set, slot); }
      else { set.transforms[slot * 8] += pick(40) - 20; set.transforms[slot * 8 + 2] += pick(40) - 20; markDirty(set, slot); }
    }
    fx.render();
    holes = Math.max(holes, set.holes);
    const after = checkViews(fx, false, `churn frame ${frame}`);
    for (const ref of after) assert.ok(!ref.slots.has(NULL_SLOT), 'no removed item is drawn');
  }
  assert.ok(holes > 20, `removed items stayed in the sorted list as holes: ${holes}`);
});

test('shadow views: a view is refreshed exactly when a caster it kept moved, lies in the bulk range or is skinned while joints change', () => {
  const fx = fixture(), { sys, set } = fx;
  fx.render();
  const first = checkViews(fx, false, 'first frame');
  const spot = first[2];
  // Nothing changed: no view culls again.
  fx.render();
  assert.equal(sys.updated, 0);
  assert.equal(sys.idle, 3);

  // Expected from a plain scan: a view is refreshed when a kept caster changed or its count did.
  const frame = (label: string, jointsDirty: boolean, act: () => void): number[] => {
    const before = Array.from(sys.dynCount);
    act();
    fx.render(jointsDirty);
    const refs = checkViews(fx, jointsDirty, label);
    const expected = [0, 1, 2].filter(v => refs[v].dirty || refs[v].order.length !== before[v]);
    assert.deepEqual(updatedViews(sys), expected, `${label}: refreshed views`);
    assert.equal(sys.idle, 3 - expected.length, `${label}: idle views`);
    return expected;
  };
  const nudge = (slot: number): void => { set.transforms[slot * 8 + 1] += 0.125; markDirty(set, slot); };
  const inCascadeOnly = fx.slots.find(s => !spot.slots.has(s) && first[1].slots.has(s) && set.transforms[s * 8 + 3] > 0.5 && set.transforms[s * 8 + 3] < 2)!;
  const inSpot = fx.slots.find(s => spot.slots.has(s) && set.transforms[s * 8 + 3] > 0.5 && set.transforms[s * 8 + 3] < 2)!;
  const unseen = fx.slots.find(s => set.castShadow[s] === 0 && set.visible[s] === 1)!;

  // A caster of a cascade that the spot view does not hold: the spot view culls again and stays as it is.
  let got = frame('a caster outside the spot view moves', false, () => nudge(inCascadeOnly));
  assert.ok(got.includes(1) && !got.includes(2), `refreshed ${got}`);
  got = frame('a caster of the spot view moves', false, () => nudge(inSpot));
  assert.ok(got.includes(2), `refreshed ${got}`);
  // An instance that does not cast moves: every view culls again, none is refreshed.
  got = frame('an instance that does not cast moves', false, () => nudge(unseen));
  assert.deepEqual(got, []);
  // Skinned casters count as changed while joints are written, in the views that hold them only.
  got = frame('joints written', true, () => {});
  assert.ok(got.length > 0 && !got.includes(2), `refreshed ${got}`);
  // A bulk range counts as moved without being compared: over the skinned casters' slots, then over everything.
  got = frame('a bulk range over casters outside the spot view', false, () => markDirtyRange(set, fx.skinned[0], 3));
  assert.ok(got.length > 0 && !got.includes(2), `refreshed ${got}`);
  got = frame('a bulk range over every instance', false, () => markDirtyRange(set, 1, set.count));
  assert.deepEqual(got, [0, 1, 2]);
  // A marked instance whose transform did not change is not a move.
  got = frame('a transform marked but unchanged', false, () => markDirty(set, inSpot));
  assert.deepEqual(got, []);
});

test('a single caster returning to its pre-bulk pose refreshes the cached spot shadow', () => {
  const fx = fixture(), { set, sys } = fx;
  const slot = fx.edge.inside, x = slot * 8;
  set.transforms[x + 1] = 0; // At the centre of the spot, in view at both positions.
  fx.render();
  fx.render();
  assert.equal(sys.updated, 0);

  set.transforms[x] = 1;
  markDirtyRange(set, slot, 1);
  fx.render();
  assert.ok(updatedViews(sys).includes(2));
  set.transforms[x] = 0;
  markDirty(set, slot);
  fx.render();
  assert.ok(updatedViews(sys).includes(2), 'the return trip must move the shadow back');
  markDirty(set, slot);
  fx.render();
  assert.equal(sys.updated, 0, 'marking the same pose again leaves the cache intact');
});

test('shadow views: a caster rewritten in place with another material is drawn in that material\'s state, and in no view once it is blended', () => {
  const fx = fixture(), { sys, set, arena } = fx;
  // The fixture's two materials and more: 2 is opaque on another texture set, so another state segment.
  const materials = fakeMaterials();
  fx.render();
  const first = checkViews(fx, false, 'first frame');
  const segments = set.segCount;
  const slot = fx.slots.find(s => set.mesh[s] === 0 && first[2].slots.has(s) && (first[0].slots.has(s) || first[1].slots.has(s)))!;
  const at = Array.from(set.transforms.subarray(slot * 8, slot * 8 + 8));
  const frame = (label: string, mats: number[] | undefined): Kept[] => {
    rewriteDynamic(set, arena, materials, slot, { materials: mats });
    // A rewrite starts from the identity transform, as a spawn does; the caster goes back where it stood.
    set.transforms.set(at, slot * 8);
    markDirty(set, slot);
    fx.render();
    const refs = checkViews(fx, false, label);
    assert.ok(updatedViews(sys).includes(2), `${label}: the spot view that holds or held it is refreshed`);
    return refs;
  };
  let refs = frame('another opaque material', [2]);
  assert.equal(set.segCount, segments + 1, 'a segment of its own');
  assert.ok(refs[2].slots.has(slot));
  refs = frame('a blended material', [1]);
  for (const ref of refs) assert.ok(!ref.slots.has(slot), 'a blended instance casts no shadow');
  refs = frame('the mesh\'s own material again', undefined);
  assert.ok(refs[2].slots.has(slot));
});


/**
 * The fixture and a few more instances at known places, settled. Within five metres of the spot
 * light's axis means in its view and in a cascade; `cas` and `casHidden` are in a cascade and not
 * in the spot view; OUT is in no view.
 */
interface ViewScene {
  fx: Fixture;
  x: number; x2: number; plain: number; mask: number; w: number; wb: number; w2: number; quiet: number; maskHidden: number;
  cas: number; casHidden: number; far: number; far2: number; farHidden: number;
  put(mesh: number, x: number, z: number, opts?: SpawnOptions): number;
  move(slot: number, x: number, z: number): void;
  show(slot: number, visible: boolean): void;
  /** setDynamicUvTransform with the materials the instances were spawned with. */
  uv(slot: number, su: number, sv: number, ou: number, ov: number): void;
}
const OUT = 5000;
const keptSlots = (fx: Fixture): Set<number>[] => [0, 1, 2].map(v => reference(fx, v, false).slots);

function viewScene(itemCapacity?: number): ViewScene {
  const fx = fixture(itemCapacity), { sys, set, arena } = fx;
  // The fixture's two materials and a mask (3) to override with.
  const materials = fakeMaterials();
  const put = (mesh: number, x: number, z: number, opts?: SpawnOptions): number => {
    const slot = spawnDynamic(set, arena, materials, mesh, opts);
    set.transforms.set([x, 0, z, 1], slot * 8);
    markDirty(set, slot);
    return slot;
  };
  const move = (slot: number, x: number, z: number): void => { set.transforms[slot * 8] = x; set.transforms[slot * 8 + 2] = z; markDirty(set, slot); };
  const show = (slot: number, visible: boolean): void => setDynamicVisible(set, arena, slot, visible);
  const uv = (slot: number, su: number, sv: number, ou: number, ov: number): void => setDynamicUvTransform(set, arena, materials, slot, su, sv, ou, ov);
  const c: ViewScene = {
    fx, put, move, show, uv,
    x: put(0, 0.5, 0.5), x2: put(2, -1, -1), plain: put(0, -2.5, 0), mask: put(0, -4, -2, { materials: [3] }),
    w: put(0, 2, 2, { visible: false }), wb: put(0, -2, 3, { visible: false }), w2: put(2, 3, -2, { visible: false }),
    quiet: put(0, 1, -3, { visible: false, castShadows: false }), maskHidden: put(0, -3, -1, { visible: false, materials: [3] }),
    cas: put(0, 24, 6), casHidden: put(0, 22, 4, { visible: false }),
    far: put(0, OUT, 0), far2: put(2, OUT + 40, 0), farHidden: put(0, OUT + 20, 0, { visible: false }),
  };
  fx.render();
  fx.render();
  assert.equal(sys.updated, 0, 'settled: no view refreshed');
  assert.equal(sys.idle, 3, 'settled: every view idle');
  const kept = keptSlots(fx);
  for (const s of [c.x, c.x2, c.plain, c.mask]) assert.ok(kept[2].has(s) && (kept[0].has(s) || kept[1].has(s)), 'in the spot view and a cascade');
  assert.ok(!kept[2].has(c.cas) && (kept[0].has(c.cas) || kept[1].has(c.cas)), 'in a cascade only');
  for (const s of [c.w, c.wb, c.w2, c.quiet, c.maskHidden, c.casHidden, c.far, c.far2, c.farHidden]) assert.ok(kept.every(k => !k.has(s)), 'in no view');
  return c;
}

/**
 * One frame of `act`, checked against what it must do to the views, told without the engine's own
 * marks: a view is refreshed exactly when the casters it keeps are not the ones it kept the frame
 * before (as sets, by the plain rules of `reference`), or one that it still keeps changed its
 * shadow (`act` returns those). Returns the views that had to be refreshed, and whether the spot
 * view's number of items stayed the same.
 */
function viewFrame(c: ViewScene, label: string, act: (c: ViewScene) => number[] | void): { expected: number[]; sameCount: boolean } {
  const { fx } = c, { sys } = fx;
  const before = keptSlots(fx), itemsBefore = reference(fx, 2, false).order.length;
  const changed = new Set(act(c) ?? []);
  fx.render();
  checkViews(fx, false, label);
  const after = keptSlots(fx);
  const expected = [0, 1, 2].filter(v => before[v].size !== after[v].size || [...after[v]].some(s => !before[v].has(s) || changed.has(s)));
  assert.deepEqual(updatedViews(sys), expected, `${label}: refreshed views`);
  assert.equal(sys.idle, 3 - expected.length, `${label}: idle views`);
  return { expected, sameCount: reference(fx, 2, false).order.length === itemsBefore };
}

/** `spot` says what the case means for the spot view, `count` whether its number of items changes. */
interface ViewCase { name: string; spot: 'refreshed' | 'idle'; count: 'same' | 'differs'; act(c: ViewScene): number[] | void }
const despawn = (c: ViewScene, slot: number): void => { despawnDynamic(c.fx.set, c.fx.set.handles[slot]); };
const VIEW_CASES: ViewCase[] = [
  { name: 'nothing changes', spot: 'idle', count: 'same', act: () => {} },
  { name: 'a caster moves out of the view', spot: 'refreshed', count: 'differs', act: c => c.move(c.x, OUT, 40) },
  { name: 'a hidden caster in the view is shown', spot: 'refreshed', count: 'differs', act: c => c.show(c.w, true) },
  { name: 'a caster moves within the view', spot: 'refreshed', count: 'same', act: c => { c.move(c.x, 1.5, -1.5); return [c.x]; } },
  // A caster leaves by moving while another enters by moving, by being shown or by being spawned.
  { name: 'one caster moves out, another moves in', spot: 'refreshed', count: 'same', act: c => { c.move(c.x, OUT, 40); c.move(c.far, 1.5, -1.5); } },
  { name: 'one caster moves out, another of two submeshes moves in', spot: 'refreshed', count: 'differs', act: c => { c.move(c.x, OUT, 40); c.move(c.far2, 1.5, -1.5); } },
  { name: 'one caster moves out, another is spawned in the view', spot: 'refreshed', count: 'same', act: c => { c.move(c.x, OUT, 40); c.put(0, 1.5, -1.5); } },
  { name: 'one caster moves out, one of two submeshes is spawned in the view', spot: 'refreshed', count: 'differs', act: c => { c.move(c.x, OUT, 40); c.put(2, 1.5, -1.5); } },
  { name: 'one caster moves out, a hidden one in the view is shown', spot: 'refreshed', count: 'same', act: c => { c.move(c.x, OUT, 40); c.show(c.w, true); } },
  { name: 'one caster moves out, a hidden one of two submeshes is shown', spot: 'refreshed', count: 'differs', act: c => { c.move(c.x, OUT, 40); c.show(c.w2, true); } },
  { name: 'a caster of two submeshes moves out, two hidden ones of one are shown', spot: 'refreshed', count: 'same', act: c => { c.move(c.x2, OUT, 40); c.show(c.w, true); c.show(c.wb, true); } },
  { name: 'one caster moves out, a hidden one is put elsewhere in the view and shown', spot: 'refreshed', count: 'same', act: c => { c.move(c.x, OUT, 40); c.move(c.w, 1.5, -1.5); c.show(c.w, true); } },
  { name: 'one caster leaves the spot view for another place in the cascades, a hidden one is shown in the spot view', spot: 'refreshed', count: 'same',
    act: c => { c.move(c.x, 24, 2); c.show(c.w, true); return [c.x]; } },
  // A caster is hidden or despawned while another enters.
  { name: 'one caster is hidden, a hidden one is shown', spot: 'refreshed', count: 'same', act: c => { c.show(c.x, false); c.show(c.w, true); } },
  { name: 'one caster is hidden, a hidden one of two submeshes is shown', spot: 'refreshed', count: 'differs', act: c => { c.show(c.x, false); c.show(c.w2, true); } },
  { name: 'a caster of two submeshes is hidden, two hidden ones of one are shown', spot: 'refreshed', count: 'same', act: c => { c.show(c.x2, false); c.show(c.w, true); c.show(c.wb, true); } },
  { name: 'one caster is hidden, another moves in', spot: 'refreshed', count: 'same', act: c => { c.show(c.x, false); c.move(c.far, 1.5, -1.5); } },
  { name: 'one caster is despawned, a hidden one is shown', spot: 'refreshed', count: 'same', act: c => { despawn(c, c.x); c.show(c.w, true); } },
  { name: 'one caster is despawned, another is spawned in the view', spot: 'refreshed', count: 'same', act: c => { despawn(c, c.x); c.put(0, 1.5, -1.5); } },
  { name: 'a hidden caster is put elsewhere in the view and shown', spot: 'refreshed', count: 'differs', act: c => { c.move(c.w, 1.5, -1.5); c.show(c.w, true); } },
  { name: 'the alpha a kept mask caster is tested with changes', spot: 'refreshed', count: 'same', act: c => { setDynamicTint(c.fx.set, c.mask, 1, 1, 1, 0.25); return [c.mask]; } },
  // Shadow depth alpha-tests a mask's base colour with the record's uv0: a per-instance UV transform moves its cutout.
  { name: 'the UV transform of a kept mask caster changes', spot: 'refreshed', count: 'same', act: c => { c.uv(c.mask, 0.5, 0.5, 0.25, 0); return [c.mask]; } },
  // Nothing the spot view keeps changes: it stays idle, whatever happens elsewhere.
  { name: 'a caster outside every view moves', spot: 'idle', count: 'same', act: c => c.move(c.far, OUT + 50, 40) },
  { name: 'a caster of a cascade, outside the spot view, moves', spot: 'idle', count: 'same', act: c => { c.move(c.cas, 24, 2); return [c.cas]; } },
  { name: 'a hidden caster is shown in a cascade, outside the spot view', spot: 'idle', count: 'same', act: c => c.show(c.casHidden, true) },
  { name: 'a caster of a cascade, outside the spot view, is hidden while another is shown there', spot: 'idle', count: 'same',
    act: c => { c.show(c.cas, false); c.show(c.casHidden, true); } },
  { name: 'a hidden caster outside every view is shown', spot: 'idle', count: 'same', act: c => c.show(c.farHidden, true) },
  { name: 'a caster outside every view is hidden', spot: 'idle', count: 'same', act: c => c.show(c.far, false) },
  { name: 'a hidden caster is put outside every view and shown', spot: 'idle', count: 'same', act: c => { c.move(c.w, OUT + 80, 40); c.show(c.w, true); } },
  { name: 'an instance that does not cast is shown in the view', spot: 'idle', count: 'same', act: c => c.show(c.quiet, true) },
  { name: 'the tint alpha of a kept opaque caster changes', spot: 'idle', count: 'same', act: c => setDynamicTint(c.fx.set, c.plain, 1, 1, 1, 0.25) },
  { name: 'the tint colour of a kept mask caster changes', spot: 'idle', count: 'same', act: c => setDynamicTint(c.fx.set, c.mask, 0.5, 0.25, 1, 1) },
  { name: 'the tint alpha of a hidden mask caster changes', spot: 'idle', count: 'same', act: c => setDynamicTint(c.fx.set, c.maskHidden, 1, 1, 1, 0.25) },
  { name: 'a kept mask caster is given the UV transform it has', spot: 'idle', count: 'same', act: c => c.uv(c.mask, 1, 1, 0, 0) },
  { name: 'the UV transform of a kept opaque caster changes', spot: 'idle', count: 'same', act: c => c.uv(c.plain, 0.5, 0.5, 0.25, 0) },
  { name: 'the UV transform of a hidden mask caster changes', spot: 'idle', count: 'same', act: c => c.uv(c.maskHidden, 0.5, 0.5, 0.25, 0) },
];

for (const kase of VIEW_CASES) {
  test(`shadow views, one frame: ${kase.name}: the spot view is ${kase.spot}`, () => {
    const c = viewScene(), { sys } = c.fx;
    const { expected, sameCount } = viewFrame(c, kase.name, kase.act);
    // The case is what its name says.
    assert.equal(expected.includes(2) ? 'refreshed' : 'idle', kase.spot);
    assert.equal(sameCount ? 'same' : 'differs', kase.count, 'the spot view\'s number of items');
    // Nothing changes in the next frame: every view is idle again.
    c.fx.render();
    assert.equal(sys.updated, 0, 'the frame after: no view refreshed');
    assert.equal(sys.idle, 3, 'the frame after: every view idle');
  });
}

test('shadow views: a caster shown again, or a mask given its alpha back, counts as changed every time', () => {
  const c = viewScene();
  const frames: [string, (c: ViewScene) => number[] | void][] = [
    ['x moves out while w is shown', c => { c.move(c.x, OUT, 40); c.show(c.w, true); }],
    ['x comes back while w is hidden', c => { c.move(c.x, 0.5, 0.5); c.show(c.w, false); }],
    ['x moves out while w is shown again', c => { c.move(c.x, OUT, 40); c.show(c.w, true); }],
    ['the mask caster is tested with another alpha', c => { setDynamicTint(c.fx.set, c.mask, 1, 1, 1, 0.25); return [c.mask]; }],
    ['and with its first alpha again', c => { setDynamicTint(c.fx.set, c.mask, 1, 1, 1, 1); return [c.mask]; }],
  ];
  for (const [label, act] of frames) {
    const { expected } = viewFrame(c, label, act);
    assert.ok(expected.includes(2), `${label}: the spot view is refreshed`);
  }
  viewFrame(c, 'nothing', () => {});
});

test('shadow views: a caster shown in the frame in which spawning grows instance storage still counts as changed', () => {
  // Items to spare, so only the instance arrays grow (more items would refresh every view: the caster order is reallocated).
  const c = viewScene(16384), { set } = c.fx, capacity = set.capacity, items = set.itemCapacity;
  const { expected } = viewFrame(c, 'x moves out while w is shown, then spawns outside every view grow storage', c => {
    c.move(c.x, OUT, 40);
    c.show(c.w, true);
    while (set.capacity === capacity) c.put(0, OUT + 60, set.count);
  });
  assert.ok(set.capacity > capacity && set.itemCapacity === items, 'instance storage grew, item storage did not');
  assert.ok(expected.includes(2), 'the spot view is refreshed');
});

test('shadow views: over random frames of a few changes, a view that is not refreshed holds what it held at its last refresh', () => {
  const c = viewScene(), { fx } = c, { set, sys, arena } = fx;
  let seed = 5;
  const rnd = (n: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
  // What a view's shadow is made of: each kept item's instance (by handle, so a reused slot is another), geometry and
  // transform, and the alpha a mask is tested with.
  const shadowOf = (v: number): string => {
    const out: string[] = [];
    for (const it of reference(fx, v, false).order) {
      const h = set.itemInstance[it], alpha = keyClass(set.itemKey[it]) === ALPHA_MASK ? set.tint[h * 4 + 3] : 1;
      out.push(`${set.handles[h]} ${set.itemGeometry[it]} ${Array.from(set.transforms.subarray(h * 8, h * 8 + 8))} ${alpha}`);
    }
    return out.sort().join('\n');
  };
  // Instances around the spot light's axis (in its view and the cascades, or beside them), a third hidden, a quarter masks.
  const near = (): number => rnd(400) / 10 - 20;
  const spawnNear = (): number => c.put(rnd(4) === 0 ? 2 : 0, near(), near(), { visible: rnd(3) !== 0, materials: rnd(4) === 0 ? [3, 3] : undefined });
  const pool: number[] = [];
  for (let i = 0; i < 60; i++) pool.push(spawnNear());
  fx.render();
  const last = [0, 1, 2].map(shadowOf);
  let refreshed = 0, needed = 0, sameCountSwaps = 0;
  for (let frame = 0; frame < 600; frame++) {
    const before = [0, 1, 2].map(v => reference(fx, v, false).order.length);
    for (let k = 1 + rnd(2); k > 0; k--) {
      const i = rnd(pool.length), slot = pool[i];
      switch (rnd(6)) {
        case 0: c.move(slot, near(), near()); break;
        case 1: c.move(slot, OUT + rnd(100), 40); break;
        case 2: c.show(slot, set.visible[slot] === 0); break;
        case 3: despawn(c, slot); pool[i] = spawnNear(); break;
        case 4: setDynamicTint(set, slot, 1, 1, 1, rnd(4) / 4); break;
        default: c.move(slot, set.transforms[slot * 8] > OUT / 2 ? near() : set.transforms[slot * 8], near()); break;
      }
    }
    fx.render();
    const got = updatedViews(sys);
    for (let v = 0; v < 3; v++) {
      const now = shadowOf(v);
      if (now !== last[v]) needed++;
      if (now !== last[v] && reference(fx, v, false).order.length === before[v]) sameCountSwaps++;
      if (got.includes(v)) { refreshed++; last[v] = now; continue; }
      assert.equal(now, last[v], `frame ${frame}: view ${v} was not refreshed, and what it holds changed`);
    }
  }
  // The run met the case the counts alone miss, often; and refreshed nothing far beyond what changed.
  assert.ok(sameCountSwaps > 20, `views changed with their number of items unchanged: ${sameCountSwaps}`);
  assert.ok(refreshed >= needed && refreshed < needed * 1.25, `refreshed ${refreshed} times where ${needed} changed`);
});

test('shadow views: the engine\'s glass (sort class 3) is in no view: the caster loops stop before its segments, and moving it refreshes none', () => {
  const table = createFeatureTable();
  featureIndex(table, FEATURE_GLASS, 'glass');
  const fx = fixture(1024, table), { sys, set, arena } = fx;
  let seed = 5;
  const pick = (n: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
  const put = (mesh: number, mats: number[]): number => {
    const slot = spawnDynamic(set, arena, GLASS_MATERIALS, mesh, { materials: mats });
    set.transforms.set([pick(90) - 45, pick(3), pick(90) - 45, 0.5 + pick(2)], slot * 8);
    markDirty(set, slot);
    return slot;
  };
  // Glass of every alpha mode among the casters, casting and shown, in and out of every view; on mesh 2 one submesh of
  // mask glass and one opaque.
  const panes: number[] = [], halves: number[] = [];
  for (let i = 0; i < 300; i++) panes.push(put(0, [[PANE, PANE_MASK, PANE_BLEND][i % 3]]));
  for (let i = 0; i < 60; i++) halves.push(put(2, [PANE_MASK, 0]));
  fx.render();
  assert.equal(set.casterSegs, set.glassSeg, 'no class-3 solid but the glass');
  assert.equal(set.segCount - set.glassSeg, 3, 'opaque glass on mesh 0, mask glass on meshes 0 and 2');
  checkGlass(set, GLASS_MATERIALS, 'first frame');
  let refs = checkViews(fx, false, 'first frame');
  for (const ref of refs) assert.ok(ref.order.every(it => !isGlass(set, it)), 'no glass in a view');
  assert.ok(refs.some(ref => halves.some(h => ref.slots.has(h))), 'the opaque submesh of a half-glass instance casts');
  fx.render();
  assert.equal(sys.updated, 0, 'settled');
  // Only glass moves: every view culls again and none is refreshed, as for an instance that does not cast.
  for (const s of panes) { set.transforms[s * 8] += 0.5; markDirty(set, s); }
  fx.render();
  checkViews(fx, false, 'the glass moved');
  assert.deepEqual(updatedViews(sys), [], 'the glass moved: no view refreshed');
  // A caster the spot view keeps, made glass: it leaves the view, which is refreshed; and back.
  const caster = fx.slots.find(s => set.mesh[s] === 0 && refs[2].slots.has(s))!;
  setDynamicMaterial(set, arena, GLASS_MATERIALS, caster, PANE, undefined, null);
  fx.render();
  refs = checkViews(fx, false, 'a caster made glass');
  assert.ok(!refs[2].slots.has(caster) && updatedViews(sys).includes(2), 'it left the spot view, which was refreshed');
  setDynamicMaterial(set, arena, GLASS_MATERIALS, caster, 0, undefined, null);
  fx.render();
  refs = checkViews(fx, false, 'and a caster again');
  assert.ok(refs[2].slots.has(caster) && updatedViews(sys).includes(2), 'it entered the spot view again');
  // Random frames: casters made glass and back, glass swapped among its modes, despawned and respawned, moved.
  const att = createAttachments();
  for (let frame = 0; frame < 12; frame++) {
    for (let c = 0; c < 40; c++) {
      const op = pick(4);
      if (op === 0) {
        const s = fx.slots[pick(fx.slots.length)];
        if (set.handles[s] !== 0) setDynamicMaterial(set, arena, GLASS_MATERIALS, s, [PANE, PANE_MASK, 0, 3][pick(4)], undefined, null);
      } else if (op === 1) {
        const i = pick(panes.length);
        despawnDynamic(set, set.handles[panes[i]]);
        flushRemovals(set, arena, att);
        panes[i] = put(pick(2) === 0 ? 0 : 2, [[PANE, PANE_MASK, PANE_BLEND, 0][pick(4)], PANE]);
      } else if (op === 2) {
        setDynamicMaterial(set, arena, GLASS_MATERIALS, panes[pick(panes.length)], [PANE, PANE_MASK, PANE_BLEND, 3][pick(4)], undefined, null);
      } else {
        const s = panes[pick(panes.length)];
        set.transforms[s * 8 + 2] += pick(20) - 10;
        markDirty(set, s);
      }
    }
    fx.render();
    checkGlass(set, GLASS_MATERIALS, `frame ${frame}`);
    refs = checkViews(fx, false, `frame ${frame}`);
    for (const ref of refs) assert.ok(ref.order.every(it => !isGlass(set, it)), `frame ${frame}: no glass in a view`);
  }
});

test('shadow views: what touches no view culls none: hands that cast nothing, joints of a rig no view holds, a caster far off', () => {
  const c = viewScene(), { fx, put } = c, { sys, set } = fx;
  const hand = put(0, 0.5, -0.5, { castShadows: false }), farRig = put(SKINNED, OUT + 60, 0, { jointOffset: 256 });
  fx.render();
  fx.render();
  let culls = 0;
  const upload = sys.hooks.uploadOrder;
  sys.hooks.uploadOrder = (v, n) => { culls++; upload(v, n); };
  c.move(hand, 1.5, -0.5);
  c.move(c.far, OUT + 1, 0);
  fx.render();
  assert.equal(culls, 0, 'moves of nothing a view holds');
  c.move(farRig, OUT + 61, 0);
  // The write ends where the fixture's rigs (from joint 300) begin.
  fx.render(true, 256, 300);
  assert.equal(culls, 0, 'and the written joints of no caster a view holds');
  assert.equal(sys.idle, 3);
  // The skinned casters stand in the cascades, not in the spot view: their rig's write goes through the cascades alone.
  fx.render(true);
  assert.ok(culls > 0 && culls < 3, `culls ${culls}`);
  assert.ok(!updatedViews(sys).includes(2));
  culls = 0;
  c.move(c.x, 1, 1);
  fx.render();
  assert.ok(culls > 0, 'a caster in a view');
  assert.equal(set.castShadow[hand], 0);
});

test('shadow views: a set prepared once without them has every view gone through again', () => {
  const c = viewScene(), { fx } = c, { set, arena, camera, sys } = fx;
  c.move(c.x, OUT, 40);
  // A frame that stopped after the set's prepare: the moved flags it raised are gone with the next one.
  prepareDynamic(set, arena, camera.planes, camera.position[0], camera.position[1], camera.position[2]);
  fx.render();
  checkViews(fx, false, 'after the stopped frame');
  assert.ok(updatedViews(sys).includes(2), 'the spot view lets go of the caster that left it');
});

test('shadow views: with more changed casters than are asked about one by one, every view is gone through', () => {
  const c = viewScene(), { fx } = c, { sys } = fx;
  const crowd = Array.from({ length: 200 }, (_, k) => c.put(0, OUT + 100 + k, 0));
  fx.render();
  fx.render();
  // The one caster that leaves a view is marked after the two hundred that touch none.
  crowd.forEach((s, k) => c.move(s, OUT + 100 + k, 1));
  c.move(c.x, OUT, 40);
  fx.render();
  checkViews(fx, false, 'a crowd moved');
  assert.ok(updatedViews(sys).includes(2), 'the spot view lets go of the caster that left it');
});
