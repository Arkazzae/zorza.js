import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { makeParamsClass } from '../../src/scene/params-object.ts';

test('params validate before storing, preserve adjacent values and copy vectors', () => {
  const values = new Float32Array(10), input = new Float64Array(4);
  const P = makeParamsClass<number>([
    { name: 'power', type: 'f32', width: 1, offset: 0 },
    { name: 'dir', type: 'vec3f', width: 3, offset: 1 },
  ], {
    input, base: i => i, values: () => values, where: () => 'test',
    write(i, p) {
      for (let k = 0; k < p.width; k++) values[i + p.offset + k] = input[k];
      for (let k = p.width; k < 4; k++) assert.ok(Number.isNaN(input[k]));
    },
  });
  const a = new P(5), b = new P(0);
  a.dir = [1, 2, 3];
  a.power = 0.25;
  (a.dir as number[])[1] = 8;
  for (const v of [[1], [1, 2, 3, 4], [1, NaN, 2], 0]) assert.throws(() => { a.dir = v; }, /dir/);
  for (const v of [[1], NaN, Infinity, -(2 ** 128 - 2 ** 103)]) assert.throws(() => { a.power = v; }, /power/);
  assert.throws(() => a.powr, /power/);
  assert.throws(() => { a.powr = 1; }, /power/);
  assert.deepEqual(a.dir, [1, 2, 3]);
  assert.equal(a.power, 0.25);
  assert.equal(b.power, 0);
});

test('material and volume writes allocate nothing under each inlining budget', async () => {
  for (const output of await checkAllocationProbe(new URL('./material-volume-alloc-probe.ts', import.meta.url))) {
    assert.match(output, /"name":"material parameters, texture placement and volume position","sampledBytes":0,/);
  }
});
