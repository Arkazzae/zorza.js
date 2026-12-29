// Morph targets on the GPU (ARCHITECTURE §5, §6). Everything here exists only in a scene whose content has a
// mesh with morph targets (MeshDesc.morph); other scenes create none of it.
//
//   deltas   the meshes' deltas as the pack stores them (MORPH_WORDS u32 words of snorm16 pairs per target
//            and vertex), one mesh after the other, in one storage buffer uploaded at scene build;
//   blocks   per instance of such a mesh, a header and its active targets (shaders/morph.wgsl.ts), found
//            through the instance record's posScale.w, which no vertex shader otherwise reads. A target is
//            active while its weight is not 0, and its entry carries the weight already multiplied by the
//            target's delta scales, so the vertex loop runs over active targets only and does one multiply-add
//            per component.
//
// Static instances get their blocks at scene build and never change them. A dynamic slot gets a block the first
// time it holds such a mesh and keeps it through despawn and reuse, so steady churn allocates nothing; the block
// is sized for the scene's mesh with the most targets. Weights are rewritten, and the block uploaded, only when
// a weight changed (setMorphWeights compares them): an unchanged pose uploads nothing.

import { fail } from '../core/assert.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createBufferWithData, replaceBuffer } from '../gpu/resources-webgpu.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { MeshArena } from './meshes.ts';

/**
 * meshes.ts's MORPH_WORDS again: an import of meshes.ts from this module, which loads only for morph targets, splits
 * the files of every 3D start. test/render/morph.test.ts compares the two.
 */
export const MORPH_WORDS: readonly number[] = [0, 2, 3, 5];

/** What an instance block of each of a scene's meshes needs: the tables both renderers share. */
export interface MorphTables {
  /** Per arena mesh: its targets (0: none). */
  readonly targets: Uint32Array;
  /** Per mesh, the header's y, z and w (shaders/morph.wgsl.ts): first word less first arena vertex × words (mod 2^32), words between targets, words per vertex. */
  readonly base: Uint32Array;
  readonly stride: Uint32Array;
  readonly words: Uint32Array;
  /** Per mesh: its first target in `scales` and `defaults`. */
  readonly firstTarget: Uint32Array;
  /** Three per target: the scale of its position, normal and tangent deltas. */
  readonly scales: Float32Array;
  /** One per target: its default weight. */
  readonly defaults: Float32Array;
  /** The most targets of one mesh. */
  readonly maxTargets: number;
}

/** The tables and, on WebGPU, every mesh's deltas one after the other (u32 words) in a storage buffer. */
export interface MorphMeshes extends MorphTables {
  readonly buffer: GPUBuffer;
}

/** The deltas buffer and tables of the meshes with morph targets, or null when there are none. Load time. */
export function createMorphMeshes(device: GPUDevice, mem: GpuMemory, meshes: readonly MeshDesc[], arena: MeshArena): MorphMeshes | null {
  const m = morphTables(meshes, arena);
  return m === null ? null : { ...m.tables, buffer: createBufferWithData(device, mem, 'morph deltas', m.deltas, GPUBufferUsage.STORAGE) };
}

/**
 * The tables of the meshes with morph targets and their deltas, one mesh after the other (u32 words, the pack's
 * layout), for a renderer to upload; null when there are none. Load time.
 */
export function morphTables(meshes: readonly MeshDesc[], arena: MeshArena<unknown>): { tables: MorphTables; deltas: Uint8Array } | null {
  let bytes = 0, targetTotal = 0, maxTargets = 0;
  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i].morph;
    // A mesh with targets is never merged (static-merge.ts), so it is always uploaded.
    if (!m || arena.uploaded[i] === 0) continue;
    bytes += m.deltas.byteLength;
    targetTotal += m.targetCount;
    if (m.targetCount > maxTargets) maxTargets = m.targetCount;
  }
  if (targetTotal === 0) return null;
  const n = meshes.length;
  const all = new Uint8Array(bytes);
  const targets = new Uint32Array(n), base = new Uint32Array(n), stride = new Uint32Array(n), words = new Uint32Array(n), firstTarget = new Uint32Array(n);
  const scales = new Float32Array(targetTotal * 3), defaults = new Float32Array(targetTotal);
  let at = 0, t0 = 0;
  for (let i = 0; i < n; i++) {
    const desc = meshes[i], m = desc.morph;
    if (!m || arena.uploaded[i] === 0) continue;
    all.set(m.deltas, at);
    const w = MORPH_WORDS[m.attributes];
    targets[i] = m.targetCount;
    words[i] = w;
    stride[i] = desc.vertexCount * w;
    // vertex_index counts from the layout buffer's first vertex; folding the mesh's first vertex into the base
    // lets the shader index with it directly (u32 arithmetic wraps, so the difference may pass below 0).
    base[i] = (at / 4 - arena.firstVertex[i] * w) >>> 0;
    firstTarget[i] = t0;
    for (let t = 0; t < m.targetCount; t++) {
      for (let k = 0; k < 3; k++) scales[(t0 + t) * 3 + k] = m.scales[t * 3 + k];
      defaults[t0 + t] = m.weights ? m.weights[t] : 0;
    }
    at += m.deltas.byteLength;
    t0 += m.targetCount;
  }
  return { tables: { targets, base, stride, words, firstTarget, scales, defaults, maxTargets }, deltas: all };
}

/**
 * Writes the block whose header is vec4 `b` for an instance of `mesh` with the weights at weights[wi …]: the
 * header and an entry per target whose weight is not 0 (nor NaN). Returns how many vec4 it wrote. Allocation-free.
 */
export function writeMorphBlock(mm: MorphTables, mesh: number, u32: Uint32Array, f32: Float32Array, b: number, weights: ArrayLike<number>, wi: number): number {
  const count = mm.targets[mesh], t0 = mm.firstTarget[mesh], s = mm.scales;
  let o = (b + 1) * 4, active = 0;
  for (let t = 0; t < count; t++) {
    const w = weights[wi + t];
    if (!(w > 0 || w < 0)) continue;
    const k = (t0 + t) * 3;
    u32[o] = t; f32[o + 1] = w * s[k]; f32[o + 2] = w * s[k + 1]; f32[o + 3] = w * s[k + 2];
    o += 4;
    active++;
  }
  const h = b * 4;
  u32[h] = active; u32[h + 1] = mm.base[mesh]; u32[h + 2] = mm.stride[mesh]; u32[h + 3] = mm.words[mesh];
  return active + 1;
}

/** The weights an instance starts with: those given (one per target), else the mesh's defaults. Load-time check of what is given. */
export function checkMorphWeights(mm: MorphTables, mesh: number, weights: ArrayLike<number> | undefined, where: string): void {
  if (weights === undefined) return;
  const count = mm.targets[mesh];
  if (count === 0) fail(`${where}: morph weights given for mesh ${mesh}, which has no morph targets`);
  if (weights.length !== count) fail(`${where}: ${weights.length} morph weights for ${count} targets`);
  for (let t = 0; t < count; t++) if (!Number.isFinite(weights[t])) fail(`${where}: morph weight ${t} is ${weights[t]}`);
}

/**
 * Blocks of the static instances of meshes with targets, written once: `meshOf[k]` and `weightsOf[k]` (or the
 * mesh's defaults) for each; returns the buffer and each one's header vec4. Load time.
 */
export function createStaticMorphBlocks(
  device: GPUDevice, mem: GpuMemory, mm: MorphTables, meshOf: readonly number[], weightsOf: readonly (ArrayLike<number> | undefined)[],
): { buffer: GPUBuffer; header: Uint32Array } {
  // vec4 0 is an empty block (no active target), what a record without a block would read.
  let size = 1;
  for (const mesh of meshOf) size += 1 + mm.targets[mesh];
  const u32 = new Uint32Array(size * 4), f32 = new Float32Array(u32.buffer);
  const header = new Uint32Array(meshOf.length);
  let b = 1;
  for (let k = 0; k < meshOf.length; k++) {
    const mesh = meshOf[k], given = weightsOf[k];
    header[k] = b;
    writeMorphBlock(mm, mesh, u32, f32, b, given ?? mm.defaults, given ? 0 : mm.firstTarget[mesh]);
    b += 1 + mm.targets[mesh];
  }
  return { buffer: createBufferWithData(device, mem, 'static morph blocks', u32, GPUBufferUsage.STORAGE), header };
}

/**
 * Where a dynamic set's morph blocks live on the GPU (a storage buffer on WebGPU, a data table on WebGL 2): written
 * in byte ranges of the CPU copy, and grown keeping what was written.
 */
export interface MorphBlockStore {
  /** Room for `bytes`, initialized with the first `keep` bytes of `data`. */
  grow(bytes: number, data: Uint32Array, keep: number): void;
  /** Writes `size` bytes of `data` from byte `offset`, to the same offset. */
  write(offset: number, data: Uint32Array, size: number): void;
}

/** A store on a WebGPU storage buffer: replaced when it grows (the set's morph bind group is then remade). */
export interface WebGpuMorphStore extends MorphBlockStore {
  buffer: GPUBuffer;
}

export function createWebGpuMorphStore(device: GPUDevice, mem: GpuMemory, bytes: number): WebGpuMorphStore {
  // STORAGE | COPY_DST | COPY_SRC (temporal antialiasing copies last frame's blocks, taa-frame.ts), as numbers.
  const usage = 0x80 | 0x8 | 0x4;
  const store: WebGpuMorphStore = {
    buffer: createBuffer(device, mem, 'dynamic morph blocks', bytes, usage),
    grow(size, data, keep) {
      store.buffer = replaceBuffer(device, mem, store.buffer, 'dynamic morph blocks', size, usage);
      device.queue.writeBuffer(store.buffer, 0, data.buffer, 0, keep);
    },
    write(offset, data, size) { device.queue.writeBuffer(store.buffer, offset, data.buffer, offset, size); },
  };
  return store;
}

/** Blocks of the dynamic set (DynamicSet.morph). */
export interface DynamicMorph<S extends MorphBlockStore = MorphBlockStore> {
  readonly meshes: MorphTables;
  /** vec4 per block: a header and room for every target of the scene's largest mesh. */
  readonly blockSize: number;
  /** Per slot: its block's header vec4, 0 while it has none (a block once given is kept for the slot's life). */
  blockOf: Uint32Array;
  /** maxTargets weights per block (block number k = (header − 1) / blockSize): what its entries were written from. */
  weights: Float32Array;
  /** CPU copy of the GPU blocks. */
  data: Uint32Array;
  f32: Float32Array;
  /** Blocks given out, and room for. */
  blocks: number;
  capacity: number;
  /** Blocks to upload: flag per block number, and their list. */
  dirty: Uint8Array;
  dirtyList: Int32Array;
  dirtyCount: number;
  /** The GPU copy. */
  readonly store: S;
  /** The store grew since the set's morph bind groups were made (WebGPU remakes them). */
  replaced: boolean;
}

/** `makeStore` makes the GPU copy at its first size in bytes. */
export function createDynamicMorph<S extends MorphBlockStore>(mm: MorphTables, slots: number, blocks: number, makeStore: (bytes: number) => S): DynamicMorph<S> {
  const blockSize = 1 + mm.maxTargets, capacity = Math.max(1, blocks);
  const data = new Uint32Array((1 + capacity * blockSize) * 4);
  return {
    meshes: mm, blockSize, blockOf: new Uint32Array(slots), weights: new Float32Array(capacity * mm.maxTargets),
    data, f32: new Float32Array(data.buffer), blocks: 0, capacity,
    dirty: new Uint8Array(capacity), dirtyList: new Int32Array(capacity), dirtyCount: 0,
    store: makeStore(data.byteLength), replaced: false,
  };
}

/** Per-slot storage for `slots` slots (the dynamic set grew). */
export function growMorphSlots(dm: DynamicMorph, slots: number): void {
  const b = new Uint32Array(slots);
  b.set(dm.blockOf.subarray(0, Math.min(slots, dm.blockOf.length)));
  dm.blockOf = b;
}

function growBlocks(dm: DynamicMorph, capacity: number): void {
  const mt = dm.meshes.maxTargets;
  const data = new Uint32Array((1 + capacity * dm.blockSize) * 4);
  data.set(dm.data);
  dm.data = data;
  dm.f32 = new Float32Array(data.buffer);
  const w = new Float32Array(capacity * mt); w.set(dm.weights); dm.weights = w;
  const d = new Uint8Array(capacity); d.set(dm.dirty); dm.dirty = d;
  const l = new Int32Array(capacity); l.set(dm.dirtyList.subarray(0, dm.dirtyCount)); dm.dirtyList = l;
  dm.capacity = capacity;
  dm.store.grow(data.byteLength, data, (1 + dm.blocks * dm.blockSize) * 16);
  dm.replaced = true;
}

function markBlock(dm: DynamicMorph, k: number): void {
  if (dm.dirty[k] !== 0) return;
  dm.dirty[k] = 1;
  dm.dirtyList[dm.dirtyCount++] = k;
}

/**
 * A slot spawned with `mesh`: when the mesh has targets, the slot's block (given now if it has none) is written
 * from `weights` or the mesh's defaults and queued for upload. A mesh without targets leaves the slot's block as
 * it is: its records read none. Allocation-free unless the blocks grow.
 */
export function initMorph(dm: DynamicMorph, slot: number, mesh: number, weights: ArrayLike<number> | undefined): void {
  const mm = dm.meshes, count = mm.targets[mesh];
  // Not `count === 0`: a mesh an edit appended is past the table, which was made with the scene.
  if (!(count > 0)) return;
  let b = dm.blockOf[slot];
  if (b === 0) {
    if (dm.blocks >= dm.capacity) growBlocks(dm, dm.capacity * 2);
    b = 1 + dm.blocks++ * dm.blockSize;
    dm.blockOf[slot] = b;
  }
  const k = (b - 1) / dm.blockSize, wo = k * mm.maxTargets, t0 = mm.firstTarget[mesh];
  for (let t = 0; t < count; t++) dm.weights[wo + t] = weights !== undefined ? weights[t] : mm.defaults[t0 + t];
  writeMorphBlock(mm, mesh, dm.data, dm.f32, b, dm.weights, wo);
  markBlock(dm, k);
}

/**
 * Sets the weights of the instance on `slot` (of `mesh`) from weights[offset …], as many as the mesh has targets
 * and `weights` holds. Rewrites and queues the block only when a weight changed; returns whether one did.
 * Allocation-free.
 */
export function setMorphWeights(dm: DynamicMorph, slot: number, mesh: number, weights: ArrayLike<number>, offset: number): boolean {
  const mm = dm.meshes, b = dm.blockOf[slot];
  const count = Math.min(mm.targets[mesh], weights.length - offset);
  if (b === 0 || count <= 0) return false;
  const k = (b - 1) / dm.blockSize, wo = k * mm.maxTargets, w = dm.weights;
  let changed = false;
  for (let t = 0; t < count; t++) {
    const v = weights[offset + t];
    if (w[wo + t] !== v) { w[wo + t] = v; changed = true; }
  }
  if (!changed) return false;
  writeMorphBlock(mm, mesh, dm.data, dm.f32, b, w, wo);
  markBlock(dm, k);
  return true;
}

/** The weights the instance on `slot` draws with (maxTargets floats from the returned index of dm.weights), or −1. */
export function morphWeightsAt(dm: DynamicMorph, slot: number): number {
  const b = dm.blockOf[slot];
  return b === 0 ? -1 : ((b - 1) / dm.blockSize) * dm.meshes.maxTargets;
}

/** Uploads the blocks written since the last call (header and active entries only); returns the bytes. Allocation-free. */
export function uploadMorph(dm: DynamicMorph): number {
  let bytes = 0;
  const data = dm.data;
  for (let i = 0; i < dm.dirtyCount; i++) {
    const k = dm.dirtyList[i];
    dm.dirty[k] = 0;
    const b = 1 + k * dm.blockSize;
    const size = (1 + data[b * 4]) * 16;
    dm.store.write(b * 16, data, size);
    bytes += size;
  }
  dm.dirtyCount = 0;
  return bytes;
}
