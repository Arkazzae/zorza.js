// Custom instance data on the CPU: the std430 layout of the declared fields, writes by handle that a stale handle
// cannot land, slot-range writes, the defaults a reused slot starts from, the changed runs for upload, and growth with
// the set.

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  collectChangedRuns, createInstanceFieldLayout, createInstanceFields, fieldIndex, growInstanceFields, resetInstanceSlot, writeInstanceField,
  writeInstanceFieldRange, type InstanceFieldHandles,
} from '../../src/scene/instance-fields.ts';

/** A dynamic set's handles: slot in the low 8 bits, generation above. */
function handles(capacity: number): InstanceFieldHandles & { spawn(slot: number): number; despawn(slot: number): void } {
  const h = new Int32Array(capacity), gens = new Int32Array(capacity);
  return {
    handles: h, slotMask: 255, capacity,
    spawn(slot) { gens[slot]++; h[slot] = (gens[slot] << 8) | slot; return h[slot]; },
    despawn(slot) { h[slot] = 0; },
  };
}

test('fields are laid out as std430 stores them, aligned to their size, in whole vec4s a slot', () => {
  const layout = createInstanceFieldLayout([
    { name: 'phase', size: 1 }, { name: 'bend', size: 3, default: [0, 1, 0] }, { name: 'damage', size: 2, default: 0.5 }, { name: 'tint', size: 4, default: 1 },
  ]);
  assert.deepEqual(layout.fields.map((f) => [f.name, f.offset]), [['phase', 0], ['bend', 4], ['damage', 8], ['tint', 12]]);
  assert.equal(layout.stride, 16);
  assert.deepEqual([...layout.defaults], [0, 0, 0, 0, 0, 1, 0, 0, 0.5, 0.5, 0, 0, 1, 1, 1, 1]);
  // Scalars pack tightly, and a slot is still a whole vec4 (an RGBA32F texel); a vec2 aligns to 2.
  assert.equal(createInstanceFieldLayout([{ name: 'a', size: 1 }, { name: 'b', size: 1 }, { name: 'c', size: 1 }]).stride, 4);
  assert.equal(createInstanceFieldLayout([{ name: 'a', size: 4 }, { name: 'b', size: 1 }]).stride, 8);
  assert.deepEqual(createInstanceFieldLayout([{ name: 'a', size: 1 }, { name: 'b', size: 2 }]).fields.map((f) => f.offset), [0, 2]);
  assert.equal(fieldIndex(layout, 'damage'), 2);
  assert.equal(fieldIndex(layout, 'nope'), -1);
});

test('a layout is checked: names, sizes, defaults and limits', () => {
  const bad = (descs: unknown, message: RegExp): void => { assert.throws(() => createInstanceFieldLayout(descs as never), message); };
  bad([], /give at least one field/);
  bad([{ name: '9lives', size: 1 }], /instance field 0 '9lives' is not a name/);
  bad([{ name: 'User', size: 1 }], /'User' is a built-in instance input/);
  bad([{ name: 'a_x', size: 1 }], /starts with gl_ or a_/);
  bad([{ name: 'hp', size: 1 }, { name: 'HP', size: 1 }], /instance field 1 'HP' is named twice/);
  bad([{ name: 'hp', size: 5 }], /'hp' has size 5, not 1 to 4 floats/);
  bad([{ name: 'hp', size: 2, default: [1] }], /'hp': default needs 2 numbers/);
  bad([{ name: 'hp', size: 1, default: NaN }], /'hp': default 0 is NaN/);
  bad(Array.from({ length: 9 }, (_, i) => ({ name: `f${i}`, size: 1 })), /9 fields; a layout has at most 8/);
  // Eight vec3s take a vec4 each: 32 floats, the most a slot holds; a ninth float is too many.
  assert.equal(createInstanceFieldLayout(Array.from({ length: 8 }, (_, i) => ({ name: `f${i}`, size: 3 as const }))).stride, 32);
  bad([...Array.from({ length: 7 }, (_, i) => ({ name: `f${i}`, size: 4 })), { name: 'g', size: 1 }, { name: 'h', size: 4 }], /9 fields/);
});

test('a write lands through a live handle only; a reused slot starts from the defaults', () => {
  const layout = createInstanceFieldLayout([{ name: 'phase', size: 1 }, { name: 'dir', size: 2, default: [1, 0] }]);
  const set = handles(4), f = createInstanceFields(layout, 4), dir = fieldIndex(layout, 'dir');
  const h = set.spawn(2);
  assert.equal(writeInstanceField(f, set, h, dir, [0.25, 0.75]), true);
  assert.deepEqual([...f.data.subarray(2 * layout.stride, 3 * layout.stride)], [0, 0, 0.25, 0.75]);
  set.despawn(2);
  assert.equal(writeInstanceField(f, set, h, dir, [9, 9]), false, 'despawned');
  const h2 = set.spawn(2);
  resetInstanceSlot(f, 2);
  assert.deepEqual([...f.data.subarray(8, 12)], [0, 0, 1, 0], 'the next instance in the slot starts from the defaults');
  assert.equal(writeInstanceField(f, set, h, dir, [9, 9]), false, 'a stale handle of the reused slot');
  assert.equal(writeInstanceField(f, set, h2, dir, [3, 4]), true);
  assert.equal(writeInstanceField(f, set, 0, dir, [3, 4]), false);
  assert.throws(() => writeInstanceField(f, set, h2, 5, [1]), /field 5 is not one of the layout's 2/);
  assert.throws(() => writeInstanceField(f, set, h2, dir, [1]), /'dir' takes 2 numbers, from 0 of 1/);
  // Values can come from a wider array.
  assert.equal(writeInstanceField(f, set, h2, dir, [0, 0, 7, 8], 2), true);
  assert.deepEqual([...f.data.subarray(10, 12)], [7, 8]);
});

test('changed slots come out as ascending runs, joined across short gaps, once', () => {
  const layout = createInstanceFieldLayout([{ name: 'hp', size: 1 }]);
  const f = createInstanceFields(layout, 32), out = new Int32Array(64);
  writeInstanceFieldRange(f, 10, 3, 0, [1, 2, 3]);
  writeInstanceFieldRange(f, 2, 1, 0, [5]);
  writeInstanceFieldRange(f, 14, 1, 0, [6]);
  writeInstanceFieldRange(f, 11, 1, 0, [7]);
  let n = collectChangedRuns(f, out);
  assert.deepEqual([...out.subarray(0, n)], [2, 1, 10, 3, 14, 1]);
  assert.equal(collectChangedRuns(f, out), 0, 'collected once');
  writeInstanceFieldRange(f, 10, 3, 0, [1, 2, 3]);
  writeInstanceFieldRange(f, 14, 1, 0, [6]);
  n = collectChangedRuns(f, out, 2);
  assert.deepEqual([...out.subarray(0, n)], [10, 5], 'slot 13 rides along');
  // Resetting a slot that already holds the defaults changes nothing.
  resetInstanceSlot(f, 20);
  assert.equal(collectChangedRuns(f, out), 0);
  assert.throws(() => writeInstanceFieldRange(f, 30, 3, 0, [1, 2, 3]), /slots 30 to 32 are not in the table's 32/);
  assert.throws(() => writeInstanceFieldRange(f, 0, 2, 0, [1]), /'hp' takes 2 numbers for 2 slots, got 1/);
});

test('the table grows with the set, new slots holding the defaults, pending changes kept', () => {
  const layout = createInstanceFieldLayout([{ name: 'hp', size: 1, default: 100 }]);
  const set = handles(2), f = createInstanceFields(layout, 2), out = new Int32Array(16);
  writeInstanceField(f, set, set.spawn(1), 0, [50]);
  // The set grows to 6 slots; a write to slot 5 grows the table to it.
  const bigger = handles(6);
  const h5 = bigger.spawn(5);
  assert.equal(writeInstanceField(f, bigger, h5, 0, [7]), true);
  assert.equal(f.capacity, 6);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((slot) => f.data[slot * layout.stride]), [100, 50, 100, 100, 100, 7]);
  assert.equal(f.data.length, 6 * 4, 'a vec4 a slot');
  const n = collectChangedRuns(f, out);
  assert.deepEqual([...out.subarray(0, n)], [1, 1, 5, 1]);
  growInstanceFields(f, 4);
  assert.equal(f.capacity, 6, 'never shrinks');
});

test('writes, resets and collecting runs allocate nothing', () => {
  const script = fileURLToPath(new URL('./instance-fields-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = spawnSync(process.execPath, [...flags, script], { encoding: 'utf8', timeout: 120_000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.signal || 'instance fields allocation probe failed');
});
