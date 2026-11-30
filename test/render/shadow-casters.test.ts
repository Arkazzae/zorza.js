// The caster cull of the shadow views (shadow-maps.ts, cullCasters), driven
// through prepareShadows on a fake device. Its loop has no branch on the
// outcome (it reads signs) and makes one draw per state segment, so every
// view's draws and order are compared with plain comparisons and a run merge
// per item, and what prepareShadows concludes from the kept casters (a view
// is refreshed or left alone) with a plain scan of them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDynamicSet, despawnDynamic, markDirty, markDirtyRange, NULL_SLOT, prepareDynamic, rewriteDynamic, setDynamicVisible, spawnDynamic, type DynamicSet,
} from '../../src/render/dynamic-draws.ts';
import { createLightList, LIGHT_FLOATS, L_POS, writeLight, type LightList } from '../../src/render/lights.ts';
import { bindShadowScene, createShadowSystem, prepareShadows, SHADOW_CASCADE, SHADOW_SPOT, type ShadowSystem } from '../../src/render/shadow-maps.ts';
import type { ShadowPipelines } from '../../src/render/shadow-pipelines.ts';
import type { StaticWorld } from '../../src/render/static-world.ts';
import { DRAW_FIELDS, D_GEOMETRY, D_INSTANCE_COUNT } from '../../src/render/draw-list.ts';
import { FRAME_FLOATS } from '../../src/render/frame-uniforms.ts';
import type { MaterialSet } from '../../src/render/materials.ts';
import { LAYOUT_SKINNED, type MeshArena } from '../../src/render/meshes.ts';
import { TIERS } from '../../src/render/quality.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene/camera.ts';
import { createAttachments } from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { countingDevice, fakeContent, fakeMaterials } from './fakes.ts';

const SPOT = { x: 0, y: 20, z: 0, range: 30 };
const SKINNED = 4, NO_CASTERS = 1;

interface Fixture {
  device: GPUDevice; set: DynamicSet; arena: MeshArena; materials: MaterialSet; sys: ShadowSystem; lights: LightList; camera: Camera;
  slots: number[]; handles: number[]; edge: { at: number; outside: number; inside: number }; skinned: number[];
  render(jointsDirty?: boolean): void;
}

/**
 * A sun with two cascades and a spot light pointing straight down, over 2 400 instances scattered
 * in and out of every view in no order. Meshes 0–2 are opaque (2 has two submeshes), 3 is blended
 * (never listed), 4 is skinned; every instance of mesh 1 is spawned not casting, so its segment
 * keeps nothing in any view while its neighbours do. Unit cull radii, so a sphere can rest
 * exactly at the spot light's range.
 */
function fixture(): Fixture {
  const { device } = countingDevice();
  const { arena, materials } = fakeContent([1, 1, 2, 1, 1], [4]);
  (arena.meshLayout as Uint8Array)[SKINNED] = LAYOUT_SKINNED;
  (arena.geometry.layout as Uint8Array)[arena.firstGeometry[SKINNED]] = LAYOUT_SKINNED;
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, 512, 1024);
  const lights = createLightList(device, createMemory(), 4);
  writeLight(lights, 0, { kind: 'directional', position: [0, 0, 0], range: 0, direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, layer: 0, castShadows: true, shadow: { cascades: 2, distance: 60 } });
  writeLight(lights, 1, { kind: 'spot', position: [SPOT.x, SPOT.y, SPOT.z], direction: [0, -1, 0], color: [1, 1, 1], intensity: 50, range: SPOT.range, layer: 0, outerAngle: 0.6, castShadows: true });
  const pipelines = { viewLayout: {}, depth: [], clear: {} } as unknown as ShadowPipelines;
  const sys = createShadowSystem(device, createMemory(), pipelines, TIERS.high, lights, {} as GPUTextureView, undefined);
  const world = { chunkCount: 0, chunkAabb: new Float32Array(0), bounds: new Float32Array([-50, -12, -50, 50, 4, 50]), shadowBundles: [], shadowDraws: new Uint32Array(0) } as unknown as StaticWorld;
  bindShadowScene(sys, world, set, arena, materials.bindGroups, {} as GPUBindGroupLayout);
  const camera = createCamera();
  lookAt(camera, 0, 30, 40, 0, 0, 0);
  updateCamera(camera, 16 / 9);

  let seed = 7;
  const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  const slots: number[] = [], handles: number[] = [];
  const add = (mesh: number, x: number, y: number, z: number, scale: number, opts?: { castShadows?: boolean; visible?: boolean }): number => {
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
  const skinned = [add(SKINNED, 20, 0, 14, 1), add(SKINNED, 21, 0, 16, 1), add(SKINNED, 22, 0, 12, 1)];
  const att = createAttachments();
  const layers = new Float32Array(8).fill(1), f = new Float32Array(FRAME_FLOATS);
  return {
    device, set, arena, materials, sys, lights, camera, slots, handles, edge, skinned,
    // The renderer's order: the removal flush, the dynamic set, the shadow views.
    render(jointsDirty = false) {
      flushRemovals(set, arena, att);
      prepareDynamic(device, set, arena, camera.planes, camera.position[0], camera.position[1], camera.position[2]);
      prepareShadows(sys, lights, camera, layers, jointsDirty, f);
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
    if (set.visible[h] === 0 || set.castShadow[h] === 0) continue;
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
