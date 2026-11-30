// Dynamic instances: anything that moves, appears or changes tint after scene
// build. Each instance owns a transform slot (its handle) and one record per
// submesh ("item"); records and transforms never move, so per frame only what
// changed is uploaded and the CPU work is one pass over the items:
//   1. dirty transforms: the game-written TRS floats are uploaded as they are
//      (one range, or a few small writes when only a few moved) — no
//      per-instance CPU math;
//   2. dirty records (tint, material): uploaded as one range;
//   3. opaque and mask items are kept sorted by state key (re-sorted only
//      after spawning), so culling them, writing the draw order (instance_index
//      → record) and merging equal-state runs into instanced draws is a single
//      loop with no per-frame sort;
//   4. visible blended items are radix-sorted far to near and appended.
// Capacities grow by reallocation when spawning, never in the frame loop.
//
// When the scene has shadow views (trackMoves), step 1 also records which
// instances really moved this frame (transform different from the last one
// seen: setTransform with unchanged values does not count) and `epoch` counts
// spawns, visibility flips and tint-alpha changes, so shadow-maps.ts can skip
// views whose casters did not change.

import { fail } from '../core/assert.ts';
import { createBuffer, type GpuMemory } from '../gpu/resources.ts';
import { createDrawList, D_INSTANCE_COUNT, DRAW_FIELDS, pushDraw, type DrawList } from './draw-list.ts';
import { baseVariant, pipelineVariant } from './forward-pipelines.ts';
import {
  ALL_CHANNELS, INSTANCE_BYTES, INSTANCE_FLOATS, I_FLAGS, I_JOINT_OFFSET, I_LIGHT_MASK, I_MATERIAL, I_TINT, I_TRANSFORM,
  TRANSFORM_BYTES, TRANSFORM_FLOATS, writeInstanceFloats,
} from './instance-layout.ts';
import { ALPHA_BLEND, type MaterialSet } from './materials.ts';
import { MESH_FLOATS, type MeshArena } from './meshes.ts';
import { blendKey, createKeySorter, KEY_BIND_GROUP_BITS, KEY_GEOMETRY_BITS, sortKeys, stateKey, type KeySorter } from './sort.ts';

/** Blend sort keys quantise view distance over this range (metres). */
const BLEND_RANGE = 4096;
/** Up to this many dirty transforms are uploaded one by one; beyond it, as one range. */
const SPARSE_UPLOADS = 64;

export interface DynamicSet {
  device: GPUDevice;
  mem: GpuMemory;
  layout: GPUBindGroupLayout;
  jointBuffer: GPUBuffer;
  capacity: number;
  count: number;
  /** TRANSFORM_FLOATS per handle: px py pz scale | qx qy qz qw. Written by the game. */
  transforms: Float32Array;
  tint: Float32Array;
  visible: Uint8Array;
  mesh: Int32Array;
  jointOffset: Uint32Array;
  lightMask: Uint32Array;
  firstItem: Uint32Array;
  itemCount: Uint8Array;
  dirty: Uint8Array;
  dirtyList: Int32Array;
  dirtyCount: number;
  /** Bulk dirty range [rangeFirst, rangeEnd) for callers that move many instances. */
  rangeFirst: number;
  rangeEnd: number;
  // Items (instance × submesh), indexed by record slot.
  itemCapacity: number;
  itemTotal: number;
  itemGeometry: Uint32Array;
  itemVariant: Uint8Array;
  itemBindGroup: Uint16Array;
  itemBlend: Uint8Array;
  itemKey: Uint32Array;
  itemInstance: Uint32Array;
  /** Opaque and mask items sorted by state key; blended items listed separately. */
  sortedSolid: Uint32Array;
  solidCount: number;
  blendItems: Uint32Array;
  blendCount: number;
  orderDirty: boolean;
  records: Float32Array;
  recordsU32: Uint32Array;
  coldFirst: number;
  coldEnd: number;
  drawOrder: Uint32Array;
  sorter: KeySorter;
  list: DrawList;
  /** Draws [0, opaqueEnd) are opaque/mask, [opaqueEnd, list.count) blend. */
  opaqueEnd: number;
  // GPU
  recordBuffer: GPUBuffer;
  transformBuffer: GPUBuffer;
  orderBuffer: GPUBuffer;
  bindGroup: GPUBindGroup;
  // Per-frame results
  visibleItems: number;
  culled: number;
  triangles: number;
  transformsUploaded: number;
  uploadBytes: number;
  /** Casts into shadow maps (SpawnOptions.castShadows, default 1). */
  castShadow: Uint8Array;
  /** Movement tracking for shadow caching (only when trackMoves). */
  trackMoves: boolean;
  /** Transform each instance had when last compared (8 floats per handle). */
  shadowXf: Float32Array;
  /** Instances that moved this frame: flag per handle, and their list. */
  moved: Uint8Array;
  movedList: Int32Array;
  movedCount: number;
  /** Bulk-moved range of this frame [movedRangeFirst, movedRangeEnd) (not compared). */
  movedRangeFirst: number;
  movedRangeEnd: number;
  /** Bumped by spawns, visibility changes and tint-alpha changes. */
  epoch: number;
  /** CPU ms of the last prepare, split. */
  msTransforms: number;
  msCull: number;
  msSort: number;
  msWrite: number;
}

function grownF32(a: Float32Array, n: number): Float32Array { const b = new Float32Array(n); b.set(a.subarray(0, Math.min(a.length, n))); return b; }
function grownU32(a: Uint32Array, n: number): Uint32Array { const b = new Uint32Array(n); b.set(a.subarray(0, Math.min(a.length, n))); return b; }

function identityTransforms(t: Float32Array, from: number, to: number): void {
  for (let h = from; h < to; h++) { t[h * TRANSFORM_FLOATS + 3] = 1; t[h * TRANSFORM_FLOATS + 7] = 1; }
}

function makeBindGroup(set: DynamicSet): GPUBindGroup {
  return set.device.createBindGroup({
    label: 'draw.dynamic', layout: set.layout,
    entries: [
      { binding: 0, resource: { buffer: set.recordBuffer } },
      { binding: 1, resource: { buffer: set.transformBuffer } },
      { binding: 2, resource: { buffer: set.jointBuffer } },
      { binding: 3, resource: { buffer: set.orderBuffer } },
    ],
  });
}

export function createDynamicSet(
  device: GPUDevice, mem: GpuMemory, layout: GPUBindGroupLayout, jointBuffer: GPUBuffer, capacity: number, itemCapacity: number,
): DynamicSet {
  const n = Math.max(1, capacity), ic = Math.max(1, itemCapacity);
  const records = new Float32Array(ic * INSTANCE_FLOATS);
  const transforms = new Float32Array(n * TRANSFORM_FLOATS);
  identityTransforms(transforms, 0, n);
  const set = {
    device, mem, layout, jointBuffer, capacity: n, count: 0,
    transforms, tint: new Float32Array(n * 4).fill(1),
    visible: new Uint8Array(n), mesh: new Int32Array(n), jointOffset: new Uint32Array(n), lightMask: new Uint32Array(n),
    firstItem: new Uint32Array(n), itemCount: new Uint8Array(n),
    dirty: new Uint8Array(n), dirtyList: new Int32Array(n), dirtyCount: 0, rangeFirst: 0, rangeEnd: 0,
    itemCapacity: ic, itemTotal: 0,
    itemGeometry: new Uint32Array(ic), itemVariant: new Uint8Array(ic), itemBindGroup: new Uint16Array(ic),
    itemBlend: new Uint8Array(ic), itemKey: new Uint32Array(ic), itemInstance: new Uint32Array(ic),
    sortedSolid: new Uint32Array(ic), solidCount: 0, blendItems: new Uint32Array(ic), blendCount: 0, orderDirty: false,
    records, recordsU32: new Uint32Array(records.buffer), coldFirst: 0, coldEnd: 0,
    drawOrder: new Uint32Array(ic), sorter: createKeySorter(ic), list: createDrawList(ic), opaqueEnd: 0,
    recordBuffer: createBuffer(device, mem, 'dynamic records', ic * INSTANCE_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST),
    transformBuffer: createBuffer(device, mem, 'dynamic transforms', n * TRANSFORM_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST),
    orderBuffer: createBuffer(device, mem, 'dynamic draw order', ic * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST),
    bindGroup: null as unknown as GPUBindGroup,
    visibleItems: 0, culled: 0, triangles: 0, transformsUploaded: 0, uploadBytes: 0,
    castShadow: new Uint8Array(n), trackMoves: false, shadowXf: new Float32Array(n * TRANSFORM_FLOATS),
    moved: new Uint8Array(n), movedList: new Int32Array(n), movedCount: 0, movedRangeFirst: 0, movedRangeEnd: 0, epoch: 0,
    msTransforms: 0, msCull: 0, msSort: 0, msWrite: 0,
  } satisfies DynamicSet;
  set.bindGroup = makeBindGroup(set);
  return set;
}

/** Reallocates instance storage (load time). Contents are kept; GPU buffers are re-uploaded. */
function growInstances(set: DynamicSet, capacity: number): void {
  const old = set.capacity;
  set.capacity = capacity;
  set.transforms = grownF32(set.transforms, capacity * TRANSFORM_FLOATS);
  identityTransforms(set.transforms, old, capacity);
  set.tint = grownF32(set.tint, capacity * 4); set.tint.fill(1, old * 4);
  const v = new Uint8Array(capacity); v.set(set.visible); set.visible = v;
  const m = new Int32Array(capacity); m.set(set.mesh); set.mesh = m;
  set.jointOffset = grownU32(set.jointOffset, capacity);
  set.lightMask = grownU32(set.lightMask, capacity);
  set.firstItem = grownU32(set.firstItem, capacity);
  const ic = new Uint8Array(capacity); ic.set(set.itemCount); set.itemCount = ic;
  const d = new Uint8Array(capacity); d.set(set.dirty); set.dirty = d;
  const dl = new Int32Array(capacity); dl.set(set.dirtyList.subarray(0, set.dirtyCount)); set.dirtyList = dl;
  const cs = new Uint8Array(capacity); cs.set(set.castShadow); set.castShadow = cs;
  set.shadowXf = grownF32(set.shadowXf, capacity * TRANSFORM_FLOATS);
  const mv = new Uint8Array(capacity); mv.set(set.moved); set.moved = mv;
  const ml = new Int32Array(capacity); ml.set(set.movedList.subarray(0, set.movedCount)); set.movedList = ml;
  set.mem.bufferBytes += (capacity - old) * TRANSFORM_BYTES;
  set.transformBuffer.destroy();
  set.transformBuffer = set.device.createBuffer({ label: 'dynamic transforms', size: capacity * TRANSFORM_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  set.device.queue.writeBuffer(set.transformBuffer, 0, set.transforms.buffer, 0, set.count * TRANSFORM_BYTES);
  set.bindGroup = makeBindGroup(set);
}

function growItems(set: DynamicSet, capacity: number): void {
  const old = set.itemCapacity;
  set.itemCapacity = capacity;
  set.itemGeometry = grownU32(set.itemGeometry, capacity);
  const v = new Uint8Array(capacity); v.set(set.itemVariant); set.itemVariant = v;
  const b = new Uint16Array(capacity); b.set(set.itemBindGroup); set.itemBindGroup = b;
  const bl = new Uint8Array(capacity); bl.set(set.itemBlend); set.itemBlend = bl;
  set.itemKey = grownU32(set.itemKey, capacity);
  set.itemInstance = grownU32(set.itemInstance, capacity);
  set.sortedSolid = new Uint32Array(capacity);
  set.blendItems = new Uint32Array(capacity);
  set.orderDirty = true;
  set.records = grownF32(set.records, capacity * INSTANCE_FLOATS);
  set.recordsU32 = new Uint32Array(set.records.buffer);
  set.drawOrder = new Uint32Array(capacity);
  set.sorter = createKeySorter(capacity);
  set.list = createDrawList(capacity);
  set.mem.bufferBytes += (capacity - old) * (INSTANCE_BYTES + 4);
  set.recordBuffer.destroy();
  set.orderBuffer.destroy();
  set.recordBuffer = set.device.createBuffer({ label: 'dynamic records', size: capacity * INSTANCE_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  set.orderBuffer = set.device.createBuffer({ label: 'dynamic draw order', size: capacity * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  set.device.queue.writeBuffer(set.recordBuffer, 0, set.records.buffer, 0, set.itemTotal * INSTANCE_BYTES);
  set.bindGroup = makeBindGroup(set);
}

/** Rebinds a reallocated joint buffer (the static world keeps its own identity joints). */
export function setDynamicJointBuffer(set: DynamicSet, buffer: GPUBuffer): void {
  set.jointBuffer = buffer;
  set.bindGroup = makeBindGroup(set);
}

export interface SpawnOptions {
  /** Per-submesh material overrides (scene material indices); default: the mesh's. */
  materials?: readonly number[];
  tint?: ArrayLike<number>;
  /** Light channels the instance receives (bit i = channel i); default all. */
  lightMask?: number;
  /** First joint of this instance in the scene joint buffer (skinned meshes). */
  jointOffset?: number;
  visible?: boolean;
  /** Draw into shadow maps (default true; blended materials never cast). */
  castShadows?: boolean;
}

function markCold(set: DynamicSet, first: number, end: number): void {
  if (set.coldEnd <= set.coldFirst) { set.coldFirst = first; set.coldEnd = end; return; }
  if (first < set.coldFirst) set.coldFirst = first;
  if (end > set.coldEnd) set.coldEnd = end;
}

/** Marks one instance's transform as changed (allocation-free). */
export function markDirty(set: DynamicSet, h: number): void {
  if (set.dirty[h] !== 0) return;
  set.dirty[h] = 1;
  set.dirtyList[set.dirtyCount++] = h;
}

/** Marks instances [first, first + count) as changed: for callers that move many at once. */
export function markDirtyRange(set: DynamicSet, first: number, count: number): void {
  const end = Math.min(set.count, first + count);
  if (end <= first) return;
  if (set.rangeEnd <= set.rangeFirst) { set.rangeFirst = first; set.rangeEnd = end; return; }
  if (first < set.rangeFirst) set.rangeFirst = first;
  if (end > set.rangeEnd) set.rangeEnd = end;
}

/** Load-time: adds an instance and its submesh items; grows storage when full. Returns the handle. */
export function spawnDynamic(set: DynamicSet, arena: MeshArena, materials: MaterialSet, mesh: number, opts: SpawnOptions = {}): number {
  if (!(mesh >= 0 && mesh < arena.submeshCount.length)) fail(`spawn: mesh ${mesh} out of range`);
  if (arena.uploaded[mesh] === 0) fail(`spawn: mesh ${mesh} was merged into static geometry and not uploaded (set SceneOptions.keepMergedSources)`);
  const subs = arena.submeshCount[mesh];
  if (subs > 255) fail(`spawn: mesh ${mesh} has ${subs} submeshes (dynamic instances support 255)`);
  // The dynamic sort key packs geometry and texture set into 16 and 10 bits.
  if (arena.firstGeometry[mesh] + subs > 1 << KEY_GEOMETRY_BITS) fail('spawn: geometry index beyond the dynamic sort key range (65 536)');
  if (materials.bindGroups.length > 1 << KEY_BIND_GROUP_BITS) fail('spawn: more material texture sets than the dynamic sort key holds (1 024)');
  if (set.count >= set.capacity) growInstances(set, set.capacity * 2);
  if (set.itemTotal + subs > set.itemCapacity) growItems(set, Math.max(set.itemCapacity * 2, set.itemTotal + subs));
  const h = set.count++;
  set.mesh[h] = mesh;
  set.visible[h] = opts.visible === false ? 0 : 1;
  set.jointOffset[h] = opts.jointOffset ?? 0;
  set.lightMask[h] = (opts.lightMask ?? ALL_CHANNELS) >>> 0;
  set.castShadow[h] = opts.castShadows === false ? 0 : 1;
  set.epoch++;
  if (opts.tint) for (let k = 0; k < 4; k++) set.tint[h * 4 + k] = opts.tint[k] ?? 1;
  set.firstItem[h] = set.itemTotal;
  set.itemCount[h] = subs;
  for (let s = 0; s < subs; s++) {
    const it = set.itemTotal++;
    const geometry = arena.firstGeometry[mesh] + s;
    const material = opts.materials?.[s] ?? arena.geometry.material[geometry];
    if (!(material >= 0 && material < materials.alphaOf.length)) fail(`spawn: material ${material} out of range`);
    const alpha = materials.alphaOf[material];
    const variant = pipelineVariant(arena.geometry.layout[geometry], alpha, materials.doubleSidedOf[material], materials.texturesOf[material]);
    set.itemGeometry[it] = geometry;
    set.itemVariant[it] = variant;
    set.itemBindGroup[it] = materials.bindGroupOf[material];
    set.itemBlend[it] = alpha === ALPHA_BLEND ? 1 : 0;
    // The texture set is a property of the bind group, so the base variant and the bind group order the full one.
    set.itemKey[it] = stateKey(alpha, baseVariant(variant), materials.bindGroupOf[material], geometry);
    set.itemInstance[it] = h;
    const o = it * INSTANCE_FLOATS;
    writeInstanceFloats(set.records, o, arena.meshInfo, mesh * MESH_FLOATS, 1, 1, 0, 0, set.tint, h * 4);
    set.recordsU32[o + I_TRANSFORM] = h;
    set.recordsU32[o + I_JOINT_OFFSET] = set.jointOffset[h];
    set.recordsU32[o + I_MATERIAL] = material;
    set.recordsU32[o + I_FLAGS] = 0;
    set.recordsU32[o + I_LIGHT_MASK] = set.lightMask[h];
  }
  set.orderDirty = true;
  markCold(set, set.firstItem[h], set.itemTotal);
  markDirty(set, h);
  return h;
}

/** Updates the tint of every record of instance h (allocation-free). */
export function setDynamicTint(set: DynamicSet, h: number, r: number, g: number, b: number, a: number): void {
  // Mask casters alpha-test with the tint's alpha.
  if (set.tint[h * 4 + 3] !== a) set.epoch++;
  set.tint[h * 4] = r; set.tint[h * 4 + 1] = g; set.tint[h * 4 + 2] = b; set.tint[h * 4 + 3] = a;
  const first = set.firstItem[h], end = first + set.itemCount[h];
  for (let it = first; it < end; it++) {
    const o = it * INSTANCE_FLOATS + I_TINT;
    set.records[o] = r; set.records[o + 1] = g; set.records[o + 2] = b; set.records[o + 3] = a;
  }
  markCold(set, first, end);
}

/** Shows or hides instance h (allocation-free). */
export function setDynamicVisible(set: DynamicSet, h: number, visible: boolean): void {
  const v = visible ? 1 : 0;
  if (set.visible[h] === v) return;
  set.visible[h] = v;
  set.epoch++;
}

/** After spawning: sorts the opaque/mask items by state key once and lists the blended ones. */
function rebuildOrder(set: DynamicSet): void {
  const keys = set.sorter.keys, values = set.sorter.values;
  let n = 0, b = 0;
  for (let it = 0; it < set.itemTotal; it++) {
    if (set.itemBlend[it] !== 0) { set.blendItems[b++] = it; continue; }
    keys[n] = set.itemKey[it];
    values[n] = it;
    n++;
  }
  sortKeys(set.sorter, n);
  for (let k = 0; k < n; k++) set.sortedSolid[k] = values[k];
  set.solidCount = n;
  set.blendCount = b;
  set.orderDirty = false;
}

/** Flags h as moved when its transform differs from the last one compared. */
function trackMove(set: DynamicSet, h: number): void {
  const t = set.transforms, s = set.shadowXf, o = h * TRANSFORM_FLOATS;
  if (t[o] === s[o] && t[o + 1] === s[o + 1] && t[o + 2] === s[o + 2] && t[o + 3] === s[o + 3]
    && t[o + 4] === s[o + 4] && t[o + 5] === s[o + 5] && t[o + 6] === s[o + 6] && t[o + 7] === s[o + 7]) return;
  for (let k = 0; k < TRANSFORM_FLOATS; k++) s[o + k] = t[o + k];
  if (set.moved[h] === 0) { set.moved[h] = 1; set.movedList[set.movedCount++] = h; }
}

/**
 * Per frame: uploads dirty transforms and records, culls, builds the draw
 * list and draw order, and uploads the draw order. `planes` come from
 * mat4.frustumPlanes. Allocation-free.
 */
export function prepareDynamic(
  device: GPUDevice, set: DynamicSet, arena: MeshArena, planes: Float32Array,
  eyeX: number, eyeY: number, eyeZ: number,
): void {
  const t0 = performance.now();
  let uploadBytes = 0, moved = 0;
  // 1. Dirty transforms: the TRS floats go up as written.
  const track = set.trackMoves;
  if (track) {
    for (let k = 0; k < set.movedCount; k++) set.moved[set.movedList[k]] = 0;
    set.movedCount = 0;
    set.movedRangeFirst = set.rangeFirst; set.movedRangeEnd = set.rangeEnd;
  }
  let lo = set.capacity, hi = -1;
  if (set.rangeEnd > set.rangeFirst) {
    lo = set.rangeFirst; hi = set.rangeEnd - 1;
    moved += set.rangeEnd - set.rangeFirst;
  }
  const sparse = hi < 0 && set.dirtyCount <= SPARSE_UPLOADS;
  for (let k = 0; k < set.dirtyCount; k++) {
    const h = set.dirtyList[k];
    set.dirty[h] = 0;
    if (h >= set.rangeFirst && h < set.rangeEnd) continue;
    if (track) trackMove(set, h);
    moved++;
    if (sparse) {
      device.queue.writeBuffer(set.transformBuffer, h * TRANSFORM_BYTES, set.transforms.buffer, h * TRANSFORM_BYTES, TRANSFORM_BYTES);
      uploadBytes += TRANSFORM_BYTES;
    } else {
      if (h < lo) lo = h;
      if (h > hi) hi = h;
    }
  }
  if (hi >= lo) {
    device.queue.writeBuffer(set.transformBuffer, lo * TRANSFORM_BYTES, set.transforms.buffer, lo * TRANSFORM_BYTES, (hi - lo + 1) * TRANSFORM_BYTES);
    uploadBytes += (hi - lo + 1) * TRANSFORM_BYTES;
  }
  set.dirtyCount = 0;
  set.rangeFirst = 0; set.rangeEnd = 0;
  // 2. Dirty records.
  if (set.coldEnd > set.coldFirst) {
    device.queue.writeBuffer(set.recordBuffer, set.coldFirst * INSTANCE_BYTES, set.records.buffer, set.coldFirst * INSTANCE_BYTES, (set.coldEnd - set.coldFirst) * INSTANCE_BYTES);
    uploadBytes += (set.coldEnd - set.coldFirst) * INSTANCE_BYTES;
    set.coldFirst = 0; set.coldEnd = 0;
  }
  if (set.orderDirty) rebuildOrder(set);
  const t1 = performance.now();

  // 3. Opaque and mask: already in state order; cull, write draw order, merge runs.
  // The cull sphere is centred on the instance origin (radius |c| + r scaled), so the
  // test needs no rotation; the far plane is skipped since the projection has none.
  const tr = set.transforms, cullR = arena.cullRadius, mesh = set.mesh, vis = set.visible, inst = set.itemInstance;
  const p0 = planes[0], p1 = planes[1], p2 = planes[2], p3 = planes[3], p4 = planes[4], p5 = planes[5], p6 = planes[6], p7 = planes[7];
  const p8 = planes[8], p9 = planes[9], p10 = planes[10], p11 = planes[11], p12 = planes[12], p13 = planes[13], p14 = planes[14], p15 = planes[15];
  const p16 = planes[16], p17 = planes[17], p18 = planes[18], p19 = planes[19];
  const list = set.list, d = list.data, geo = arena.geometry, order = set.drawOrder;
  list.count = 0;
  let n = 0, culled = 0, triangles = 0;
  let prevV = -1, prevB = -1, prevG = -1;
  for (let k = 0; k < set.solidCount; k++) {
    const it = set.sortedSolid[k];
    const h = inst[it];
    if (vis[h] === 0) continue;
    const o = h * TRANSFORM_FLOATS;
    const x = tr[o], y = tr[o + 1], z = tr[o + 2], r = -cullR[mesh[h]] * tr[o + 3];
    if (p0 * x + p1 * y + p2 * z + p3 < r || p4 * x + p5 * y + p6 * z + p7 < r || p8 * x + p9 * y + p10 * z + p11 < r
      || p12 * x + p13 * y + p14 * z + p15 < r || p16 * x + p17 * y + p18 * z + p19 < r) { culled++; continue; }
    order[n] = it;
    const v = set.itemVariant[it], b = set.itemBindGroup[it], g = set.itemGeometry[it];
    if (v === prevV && b === prevB && g === prevG) {
      d[(list.count - 1) * DRAW_FIELDS + D_INSTANCE_COUNT]++;
    } else {
      pushDraw(list, v, b, g, n, 1);
      prevV = v; prevB = b; prevG = g;
    }
    triangles += geo.indexCount[g] / 3;
    n++;
  }
  set.opaqueEnd = list.count;
  const t2 = performance.now();

  // 4. Blended: cull, key by distance, sort far to near, append.
  const keys = set.sorter.keys, values = set.sorter.values;
  let m = 0;
  for (let k = 0; k < set.blendCount; k++) {
    const it = set.blendItems[k];
    const h = inst[it];
    if (vis[h] === 0) continue;
    const o = h * TRANSFORM_FLOATS;
    const x = tr[o], y = tr[o + 1], z = tr[o + 2], r = -cullR[mesh[h]] * tr[o + 3];
    if (p0 * x + p1 * y + p2 * z + p3 < r || p4 * x + p5 * y + p6 * z + p7 < r || p8 * x + p9 * y + p10 * z + p11 < r
      || p12 * x + p13 * y + p14 * z + p15 < r || p16 * x + p17 * y + p18 * z + p19 < r) { culled++; continue; }
    const dx = x - eyeX, dy = y - eyeY, dz = z - eyeZ;
    keys[m] = blendKey(Math.sqrt(dx * dx + dy * dy + dz * dz), BLEND_RANGE);
    values[m] = it;
    m++;
  }
  sortKeys(set.sorter, m);
  const t3 = performance.now();
  prevV = -1; prevB = -1; prevG = -1;
  for (let k = 0; k < m; k++) {
    const it = values[k];
    order[n] = it;
    const v = set.itemVariant[it], b = set.itemBindGroup[it], g = set.itemGeometry[it];
    if (v === prevV && b === prevB && g === prevG) {
      d[(list.count - 1) * DRAW_FIELDS + D_INSTANCE_COUNT]++;
    } else {
      pushDraw(list, v, b, g, n, 1);
      prevV = v; prevB = b; prevG = g;
    }
    triangles += geo.indexCount[g] / 3;
    n++;
  }
  if (n > 0) {
    device.queue.writeBuffer(set.orderBuffer, 0, order.buffer, 0, n * 4);
    uploadBytes += n * 4;
  }
  const t4 = performance.now();
  set.visibleItems = n;
  set.culled = culled;
  set.triangles = triangles;
  set.transformsUploaded = moved;
  set.uploadBytes = uploadBytes;
  set.msTransforms = t1 - t0;
  set.msCull = t2 - t1;
  set.msSort = t3 - t2;
  set.msWrite = t4 - t3;
}
