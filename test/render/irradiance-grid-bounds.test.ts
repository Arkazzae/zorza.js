import assert from 'node:assert/strict';
import test from 'node:test';
import { packIrradianceField, packIrradianceGrid, type IrradianceGridDesc } from '../../src/render/irradiance-grid.ts';

// Two probes an axis. Over 2 x 4 x 8 m the inverse spacings are 1/2, 1/4 and 1/8, and the sky fade reaches the smallest spacing, 2 m.
function grid(over: Partial<IrradianceGridDesc> = {}): IrradianceGridDesc {
  return { size: [2, 2, 2], bounds: { min: [0, 0, 0], max: [2, 4, 8] }, irradiance: new Float32Array(8 * 18).fill(1),
    offsets: new Float32Array(8 * 3).fill(0.5), includesSky: true, ...over };
}
const irradiance = new Float32Array(8 * 18).fill(2);

test('an update with bounds moves the grid and returns its probes to the lattice', () => {
  const packed = packIrradianceGrid(grid());
  assert.notEqual(packed.data[16 + 30], 0);
  packed.write({ bounds: { min: [10, 20, 30], max: [14, 22, 31] }, irradiance });
  assert.deepEqual([...packed.data.slice(0, 16)], [10, 20, 30, 0, 0.25, 0.5, 1, 1, 2, 2, 2, 0, 14, 22, 31, 1]);
  assert.deepEqual([packed.first, packed.end], [0, 16 + 8 * 32]);
  for (let p = 0; p < 8; p++) assert.equal(packed.data[16 + p * 32 + 30], 0);
  assert.equal(packed.data[16], 2);
  // Offsets are checked against the new spacing: 1.5 m is over half of 1 m on z, within half of 8 m before.
  const offsets = new Float32Array(8 * 3);
  offsets[2] = 1.5;
  assert.throws(() => packed.write({ offsets, irradiance }), /half a probe spacing/);
  offsets[2] = 0.5;
  packed.write({ offsets, irradiance });
  // 0.5 m of a 1 m spacing is 127 of 254 steps, in the third byte.
  assert.equal(packed.data[16 + 30], 127 * 65536);
  // A later range without bounds uploads probes only.
  packed.write({ firstProbe: 1, irradiance: irradiance.subarray(0, 18) });
  assert.deepEqual([packed.first, packed.end], [48, 80]);
});

test('bounds need every probe and leave the grid alone when refused', () => {
  const packed = packIrradianceGrid(grid());
  const before = packed.data.slice();
  const bounds = { min: [1, 1, 1], max: [3, 3, 3] } as const;
  assert.throws(() => packed.write({ bounds, irradiance: irradiance.subarray(18) }), /replace every probe/);
  assert.throws(() => packed.write({ bounds, irradiance, firstProbe: 0, probeCount: 4 }), /replace every probe/);
  assert.throws(() => packed.write({ bounds: { min: [3, 1, 1], max: [1, 3, 3] }, irradiance }), /increasing bounds/);
  const bad = irradiance.slice();
  bad[100] = -1;
  assert.throws(() => packed.write({ bounds, irradiance: bad }), /finite nonnegative/);
  assert.deepEqual(packed.data, before);
});

test('one grid of a set moves and uploads its header and probes', () => {
  const packed = packIrradianceField({ grids: [{ ...grid(), id: 'a', fade: 1 }, { ...grid(), id: 'b', fade: 1 }] });
  const start = packed.data[4] * 4;
  const first = packed.data.slice(0, start);
  packed.write({ gridId: 'b', bounds: { min: [100, 0, 0], max: [102, 4, 8] }, irradiance });
  assert.deepEqual([packed.first, packed.end], [start, packed.data.length]);
  assert.equal(packed.data[start], 100);
  assert.deepEqual(packed.data.slice(0, start), first);
});

test('bounds the grid has already are no move, so a range of probes may come with the whole grid', () => {
  const packed = packIrradianceGrid(grid({ bounds: { min: [0.1, 0, 0], max: [2, 4, 8] } }));
  const header = packed.data.slice(0, 16), offset = packed.data[16 + 30];
  packed.write({ bounds: { min: [0.1, 0, 0], max: [2, 4, 8] }, irradiance, firstProbe: 1, probeCount: 2 });
  assert.deepEqual([packed.first, packed.end], [48, 112]);
  assert.deepEqual(packed.data.slice(0, 16), header);
  // The probes stay where their offsets put them.
  assert.equal(packed.data[16 + 30], offset);
  assert.notEqual(offset, 0);
  assert.throws(() => packed.write({ bounds: { min: [0.2, 0, 0], max: [2, 4, 8] }, irradiance, firstProbe: 1, probeCount: 2 }), /replace every probe/);
});
