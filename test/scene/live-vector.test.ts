// LiveVector: three numbers in an owner's array, written through x, y, z, set and copy, read by name and by index.
// Every write lands at the owner's offset and tells the owner once; a refused write keeps the old value and tells
// nobody. The allocation probe runs under each inlining flag set.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { LiveVector } from '../../src/scene/instance-transform.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

function owner(at = 4): { data: Float32Array; v: LiveVector; told: () => number } {
  const data = new Float32Array(12).fill(9);
  let n = 0;
  return { data, v: new LiveVector(data, at, () => { n++; }, "light 'lamp': position"), told: () => n };
}

test('x, y and z write the owner\'s array at the offset and tell the owner each time', () => {
  const { data, v, told } = owner();
  v.x = 1.5; v.y = -2; v.z = 3.25;
  assert.deepEqual([...data], [9, 9, 9, 9, 1.5, -2, 3.25, 9, 9, 9, 9, 9]);
  assert.equal(told(), 3);
  assert.equal(v.x, 1.5); assert.equal(v.y, -2); assert.equal(v.z, 3.25);
  data[5] = 7;
  assert.equal(v.y, 7, 'reads come from the array, so a write by the engine shows');
});

test('reads by index and length make it an ArrayLike of three', () => {
  const { v } = owner(0);
  v.set(1, 2, 3);
  assert.equal(v.length, 3);
  assert.equal(v[0], 1); assert.equal(v[1], 2); assert.equal(v[2], 3);
  assert.equal(v[3], undefined);
  assert.deepEqual(Array.from(v), [1, 2, 3]);
  assert.deepEqual(Array.prototype.slice.call(v), [1, 2, 3]);
});

test('indexed reads follow direct changes, signed zero and detachment', () => {
  const { data, v } = owner(0);
  v.set(0.5, 1, 0);
  assert.deepEqual(Array.from(v), [0.5, 1, 0]);
  data.set([1.5, -2, -0]);
  assert.deepEqual(Array.from(v), [1.5, -2, -0]);
  v._detach();
  data.fill(0);
  v.z = 1.25;
  assert.deepEqual(Array.from(v), [1.5, -2, 1.25]);
});

test('values are stored as float32', () => {
  const { v } = owner();
  v.x = 0.1;
  assert.equal(v.x, Math.fround(0.1));
});

test('set and copy write all three and tell the owner once', () => {
  const { data, v, told } = owner(8);
  assert.ok(v.set(4, 5, 6) === v);
  assert.deepEqual([...data.subarray(8, 11)], [4, 5, 6]);
  assert.equal(told(), 1);
  assert.ok(v.copy([7, 8, 9, 10]) === v);
  assert.deepEqual([...data.subarray(8, 12)], [7, 8, 9, 9], 'a fourth number is ignored');
  v.copy(new Float64Array([-1, -2, -3]));
  assert.deepEqual([...data.subarray(8, 11)], [-1, -2, -3]);
  const other = owner(0);
  other.v.set(0.5, 0.25, 0.125);
  v.copy(other.v);
  assert.deepEqual([...data.subarray(8, 11)], [0.5, 0.25, 0.125]);
  v.copy(v);
  assert.deepEqual([...data.subarray(8, 11)], [0.5, 0.25, 0.125]);
  assert.equal(told(), 5);
});

test('a value that is not a finite float32 is refused, named, and nothing is written or told', () => {
  const { data, v, told } = owner();
  v.set(1, 2, 3);
  const before = [...data];
  for (const bad of [NaN, Infinity, -Infinity, 1e39, -1e39, '2', null, undefined, 2n]) {
    assert.throws(() => { v.x = bad as number; }, /light 'lamp': position\.x: expected a finite number, got /);
    assert.throws(() => { v.y = bad as number; }, /position\.y: expected a finite number/);
    assert.throws(() => { v.z = bad as number; }, /position\.z: expected a finite number/);
    assert.throws(() => v.set(5, 6, bad as number), /position\.z: expected a finite number/);
    assert.throws(() => v.set(bad as number, 6, 7), /position\.x: expected a finite number/);
    assert.throws(() => v.copy([5, bad as number, 7]), /position\.y: expected a finite number/);
  }
  assert.throws(() => { v.x = NaN; }, /got NaN/);
  assert.deepEqual([...data], before);
  assert.equal(told(), 1);
  v.x = 3.4028234663852886e38;
  assert.equal(v.x, 3.4028234663852886e38, 'the largest float32 is finite');
});

test('a detached vector keeps its numbers and no longer writes the owner\'s array', () => {
  const { data, v } = owner();
  v.set(1, 2, 3);
  v._detach();
  assert.deepEqual(Array.from(v), [1, 2, 3]);
  const before = [...data];
  v.x = 5;
  assert.deepEqual([...data], before);
  assert.equal(v.x, 5);
});

test('copy refuses what is not an array of three', () => {
  const { data, v, told } = owner();
  const before = [...data];
  for (const bad of [[1, 2], [], null, undefined, 3, 'abc', {}]) {
    assert.throws(() => v.copy(bad as unknown as ArrayLike<number>), /light 'lamp': position: expected an array of 3 numbers/);
  }
  assert.deepEqual([...data], before);
  assert.equal(told(), 0);
});

test('copy alternates between typed arrays, plain arrays, vectors and other array-like objects', () => {
  const { data, v, told } = owner();
  const other = owner(7);
  other.v.set(3, -4, 5);
  const sources: ArrayLike<number>[] = [
    new Float32Array([1, 0.1, -0]), [1.25, 2.5, 3.75], other.v,
    new Float64Array([-0, -0.1, 5, Infinity]), { 0: 6, 1: 7, 2: 8, length: 3 },
  ];
  for (const [i, source] of sources.entries()) {
    assert.equal(v.copy(source), v);
    assert.deepEqual([...data.subarray(4, 7)], [source[0], source[1], source[2]].map(Math.fround));
    assert.equal(told(), i + 1);
  }
  const before = [...data];
  for (const short of [new Float32Array(2), new Float64Array(2), { 0: 1, 1: 2, 2: 3, length: NaN }]) {
    assert.throws(() => v.copy(short), /light 'lamp': position: expected an array of 3 numbers/);
  }
  for (const bad of [new Float32Array([1, 2, NaN]), new Float64Array([1, 2, Infinity]), new Float64Array([1, 2, 1e39])]) {
    assert.throws(() => v.copy(bad), /light 'lamp': position\.z: expected a finite number/);
  }
  assert.deepEqual([...data], before);
  assert.equal(told(), sources.length);
});

test('a write allocates nothing, over owners of several kinds, under each inlining flag set', async () => {
  const outputs = await checkAllocationProbe(new URL('./live-vector-alloc-probe.ts', import.meta.url));
  for (const output of outputs) {
    assert.match(output, /"name":"LiveVector x, y, z, set and copy over three owners","sampledBytes":0,/);
  }
  assert.match(outputs[0], /"name":"LiveVector reads by name and by index","sampledBytes":0,/);
});

test('writes still allocate nothing when Float32Array and Float64Array alternate in the same loop', async () => {
  const outputs = await checkAllocationProbe(new URL('./live-vector-alloc-probe.ts', import.meta.url), ['--all-sources']);
  for (const output of outputs) {
    assert.match(output, /"name":"LiveVector writes with Float32Array and Float64Array","sampledBytes":0,"positiveControlBytes":[1-9]/);
  }
  assert.match(outputs[0], /"name":"LiveVector reads by name and by index","sampledBytes":0,/);
});
