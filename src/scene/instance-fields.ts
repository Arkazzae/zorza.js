// Custom instance data (plan 0.6.0): named fields of one to four 32-bit floats that every instance of a set holds,
// read by shader hooks and custom materials, beyond the three floats of setUser. This is the CPU side: the layout,
// a table of values per set indexed by the dynamic set's slots, writes by handle or by slot range, the slots changed
// since the last upload, and the defaults a reused slot starts from. The renderer owns the GPU buffer it is copied to,
// the binding and the batching (distinct values under one layout share a draw).
//
// The layout is std430's, so the table is the storage buffer's bytes as they are: a field is aligned to its size
// rounded up to a power of two (1, 2, 4, 4 floats), and a slot's stride is a whole number of vec4s, so the WebGL 2
// renderer's RGBA32F table (a texel per vec4) holds the same floats in the same places. A write through a
// handle that no longer names a live instance (despawned, or its slot reused) changes nothing and says so; slot-range
// writes are the bulk path for a game that keeps its own slot order.
//
// Allocation-free per frame: writes, the reset on spawn and collecting the changed runs allocate nothing; growing the
// table with the set's capacity does, once per growth.

import { fail } from '../core/assert.ts';

/** A field as a game declares it. */
export interface InstanceFieldDesc {
  readonly name: string;
  readonly size: 1 | 2 | 3 | 4;
  /** What an instance holds until it is written: `size` numbers, or one for every component (default 0). */
  readonly default?: number | ArrayLike<number>;
}

export interface InstanceField {
  readonly name: string;
  readonly size: number;
  /** Floats from the start of a slot's record. */
  readonly offset: number;
  readonly default: Float32Array;
}

export interface InstanceFieldLayout {
  readonly fields: readonly InstanceField[];
  /** Floats per slot: a multiple of 4 (whole vec4s, whole RGBA32F texels). */
  readonly stride: number;
  /** One slot's record with every default in place. */
  readonly defaults: Float32Array;
}

/** Names of a field: as vertex attributes are named (1 to 32 letters, digits and underscores, starting with a letter). */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
/** Built-in per-instance inputs, any case; and the gl_ and a_ prefixes. */
const RESERVED: readonly string[] = ['position', 'rotation', 'scale', 'stretch', 'transform', 'user', 'handle', 'instance', 'material', 'color', 'uv', 'visible'];
/** Fields per layout and floats per slot at most. */
export const MAX_INSTANCE_FIELDS = 8;
export const MAX_INSTANCE_FIELD_FLOATS = 32;

/** std430 alignment of a field of `size` floats. */
function alignOf(size: number): number {
  return size === 1 ? 1 : size === 2 ? 2 : 4;
}

/**
 * Checks the fields and lays them out in the order given. Throws EngineError, naming the field, for a bad name, a name
 * given twice (any case), a size outside 1 to 4, a default that is not `size` finite numbers, or more than
 * MAX_INSTANCE_FIELDS fields or MAX_INSTANCE_FIELD_FLOATS floats a slot.
 */
export function createInstanceFieldLayout(descs: readonly InstanceFieldDesc[]): InstanceFieldLayout {
  if (!Array.isArray(descs) || descs.length === 0) fail('instance fields: give at least one field');
  if (descs.length > MAX_INSTANCE_FIELDS) fail(`instance fields: ${descs.length} fields; a layout has at most ${MAX_INSTANCE_FIELDS}`);
  const fields: InstanceField[] = [];
  let at = 0;
  for (const [i, d] of descs.entries()) {
    const where = `instance field ${i}`;
    if (d === null || typeof d !== 'object') fail(`${where} is not an object`);
    const name = d.name;
    if (typeof name !== 'string' || !FIELD_NAME.test(name)) fail(`${where} '${String(name)}' is not a name of 1 to 32 letters, digits and underscores starting with a letter`);
    const lower = name.toLowerCase();
    if (RESERVED.includes(lower)) fail(`${where} '${name}' is a built-in instance input`);
    if (lower.startsWith('gl_') || lower.startsWith('a_')) fail(`${where} '${name}' starts with gl_ or a_, which shaders reserve`);
    if (fields.some((f) => f.name.toLowerCase() === lower)) fail(`${where} '${name}' is named twice`);
    const size = d.size;
    if (!(size === 1 || size === 2 || size === 3 || size === 4)) fail(`${where} '${name}' has size ${String(size)}, not 1 to 4 floats`);
    const value = new Float32Array(size);
    const given = d.default;
    if (typeof given === 'number') value.fill(given);
    else if (given !== undefined) {
      if (given === null || typeof given.length !== 'number' || given.length !== size) fail(`${where} '${name}': default needs ${size} numbers`);
      for (let k = 0; k < size; k++) value[k] = given[k];
    }
    for (let k = 0; k < size; k++) if (!Number.isFinite(value[k])) fail(`${where} '${name}': default ${k} is ${value[k]}, not a finite float32`);
    const align = alignOf(size);
    at = Math.ceil(at / align) * align;
    fields.push({ name, size, offset: at, default: value });
    at += size;
  }
  const stride = Math.ceil(at / 4) * 4;
  if (stride > MAX_INSTANCE_FIELD_FLOATS) fail(`instance fields: ${stride} floats a slot; a layout has at most ${MAX_INSTANCE_FIELD_FLOATS}`);
  const defaults = new Float32Array(stride);
  for (const f of fields) defaults.set(f.default, f.offset);
  return { fields, stride, defaults };
}

/** The index of field `name` in the layout (for the writes, which take indices), or −1. */
export function fieldIndex(layout: InstanceFieldLayout, name: string): number {
  return layout.fields.findIndex((f) => f.name === name);
}

/** The fields of a dynamic set that a write by handle reads (src/render/dynamic-draws.ts DynamicSet). */
export interface InstanceFieldHandles {
  readonly handles: Int32Array;
  readonly slotMask: number;
  readonly capacity: number;
}

/** One set's values: `stride` floats a slot, in slot order, as the storage buffer holds them. */
export interface InstanceFields {
  readonly layout: InstanceFieldLayout;
  /** Slots the table holds; it grows with the set (growInstanceFields). */
  capacity: number;
  data: Float32Array;
  /** 1 for a slot changed since the last collectChangedRuns; `changedCount` of them, all in [changedLow, changedHigh]. */
  mark: Uint8Array;
  changedCount: number;
  changedLow: number;
  changedHigh: number;
}

/** A table for `capacity` slots, every one holding the defaults. */
export function createInstanceFields(layout: InstanceFieldLayout, capacity: number): InstanceFields {
  if (!(Number.isInteger(capacity) && capacity >= 0)) fail(`instance fields: capacity ${capacity} is not a count of slots`);
  const data = new Float32Array(capacity * layout.stride);
  for (let s = 0; s < capacity; s++) data.set(layout.defaults, s * layout.stride);
  return { layout, capacity, data, mark: new Uint8Array(capacity), changedCount: 0, changedLow: 0, changedHigh: -1 };
}

/** Grows the table to `capacity` slots (the set grew), new slots holding the defaults; never shrinks it. */
export function growInstanceFields(f: InstanceFields, capacity: number): void {
  if (capacity <= f.capacity) return;
  const stride = f.layout.stride;
  const data = new Float32Array(capacity * stride);
  data.set(f.data);
  for (let s = f.capacity; s < capacity; s++) data.set(f.layout.defaults, s * stride);
  const mark = new Uint8Array(capacity);
  mark.set(f.mark);
  f.data = data; f.mark = mark; f.capacity = capacity;
}

function touch(f: InstanceFields, slot: number): void {
  if (f.mark[slot] !== 0) return;
  f.mark[slot] = 1;
  if (f.changedCount++ === 0) { f.changedLow = slot; f.changedHigh = slot; }
  else if (slot < f.changedLow) f.changedLow = slot;
  else if (slot > f.changedHigh) f.changedHigh = slot;
}

/**
 * Writes field `field` (fieldIndex) of the instance `handle` names: `size` numbers of `values` from `from`. Returns
 * false, changing nothing, when the handle no longer names a live instance of `set` (despawned, or its slot reused);
 * a slot past the table grows it. Throws EngineError for a field out of the layout or too few values.
 */
export function writeInstanceField(
  f: InstanceFields, set: InstanceFieldHandles, handle: number, field: number, values: ArrayLike<number>, from = 0,
): boolean {
  const slot = handle & set.slotMask;
  if (!(handle > 0 && slot < set.capacity && set.handles[slot] === handle)) return false;
  const d = f.layout.fields[field];
  if (d === undefined) fail(`writeInstanceField: field ${field} is not one of the layout's ${f.layout.fields.length}`);
  if (!(from >= 0 && from + d.size <= values.length)) fail(`writeInstanceField: '${d.name}' takes ${d.size} numbers, from ${from} of ${values.length}`);
  if (slot >= f.capacity) growInstanceFields(f, set.capacity);
  const at = slot * f.layout.stride + d.offset;
  for (let k = 0; k < d.size; k++) f.data[at + k] = values[from + k];
  touch(f, slot);
  return true;
}

/**
 * Writes field `field` of `count` consecutive slots from `firstSlot`: `size` numbers a slot from `values`, slot after
 * slot. The bulk path for a game that keeps its own slot order (dynamic slots it spawned). Throws EngineError for a
 * range past the table, a field out of the layout or too few values.
 */
export function writeInstanceFieldRange(f: InstanceFields, firstSlot: number, count: number, field: number, values: ArrayLike<number>): void {
  const d = f.layout.fields[field];
  if (d === undefined) fail(`writeInstanceFieldRange: field ${field} is not one of the layout's ${f.layout.fields.length}`);
  if (!(Number.isInteger(firstSlot) && Number.isInteger(count) && firstSlot >= 0 && count >= 0 && firstSlot + count <= f.capacity)) {
    fail(`writeInstanceFieldRange: slots ${firstSlot} to ${firstSlot + count - 1} are not in the table's ${f.capacity}`);
  }
  if (values.length < count * d.size) fail(`writeInstanceFieldRange: '${d.name}' takes ${count * d.size} numbers for ${count} slots, got ${values.length}`);
  const stride = f.layout.stride;
  for (let i = 0; i < count; i++) {
    const at = (firstSlot + i) * stride + d.offset;
    for (let k = 0; k < d.size; k++) f.data[at + k] = values[i * d.size + k];
    touch(f, firstSlot + i);
  }
}

/** Puts the defaults back in `slot`, for a spawn that reuses it: no value of the instance before it survives. */
export function resetInstanceSlot(f: InstanceFields, slot: number): void {
  if (slot >= f.capacity) return; // a slot past the table holds the defaults once it grows
  const stride = f.layout.stride, at = slot * stride, def = f.layout.defaults;
  let same = true;
  for (let k = 0; k < stride; k++) if (f.data[at + k] !== def[k]) { same = false; break; }
  if (same) return;
  f.data.set(def, at);
  touch(f, slot);
}

/**
 * The slots changed since the last call as runs (first slot, slot count), ascending, written to `out`; returns how
 * many numbers it wrote (two a run). Two changed slots at most `gap` apart share a run (1, the default: adjacent slots
 * only), so an upload can take a few longer runs, unchanged slots between included, over many short ones. `out`
 * needs two numbers a changed slot at most.
 */
export function collectChangedRuns(f: InstanceFields, out: Int32Array, gap = 1): number {
  if (f.changedCount === 0) return 0;
  // The marks between the lowest and highest changed slot, in slot order: no list to sort.
  const mark = f.mark, high = f.changedHigh;
  let w = 0, first = f.changedLow, last = first;
  mark[first] = 0;
  for (let s = first + 1; s <= high; s++) {
    if (mark[s] === 0) continue;
    mark[s] = 0;
    if (s - last <= gap) { last = s; continue; }
    out[w++] = first; out[w++] = last - first + 1;
    first = last = s;
  }
  out[w++] = first; out[w++] = last - first + 1;
  f.changedCount = 0;
  return w;
}
