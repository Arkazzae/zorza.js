// The CPU side of zorzajs/reflection-probes (src/reflection-probes/set.ts, fill.ts): what goes into the table for a box,
// where a probe was seen from in the box's axes, what reaches the backend and what is refused.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { fillLod, fillTaps } from '../../src/reflection-probes/fill.ts';
import { createReflectionSet, reflectionFloats, reflectionLevels } from '../../src/reflection-probes/set.ts';
import { PROBE_BOX_BASE, probeCellsVec4 } from '../../src/render/probe-cells.ts';

const ENV = { size: 64, destroyed: false, destroy() {} };
const near = (actual: ArrayLike<number>, expected: readonly number[]): void => {
  assert.equal(actual.length, expected.length);
  expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v) < 1e-5, `${i}: ${actual[i]} is not ${v}`));
};

function make(max = 3, fail = false) {
  const fills: { slot: number; axes: number[] }[] = [], uploads: [number, number][] = [];
  let destroyed = false, refuse = fail;
  const set = createReflectionSet(max, 256, 4, () => { if (destroyed) throw new Error('destroyed'); }, {
    fill(slot, _environment, axes) {
      if (refuse) throw new Error('refused');
      fills.push({ slot, axes: Array.from(axes) });
    },
    upload: (first, end) => { uploads.push([first, end]); },
  });
  return { set, fills, uploads, destroy: () => { destroyed = true; }, refuse: (v: boolean) => { refuse = v; } };
}

const vec4 = (data: Float32Array, at: number): number[] => Array.from(data.subarray(at * 4, at * 4 + 4));
// A quarter turn about +Y: the box's +X axis points along world −Z, its +Z axis along world +X.
const TURN: [number, number, number, number] = [0, Math.SQRT1_2, 0, Math.SQRT1_2];

test('the layout: the head, a record of probe-cells a box, then the point each probe was seen from', () => {
  const { set, fills } = make();
  assert.equal(reflectionLevels(256), 5);
  assert.equal(reflectionLevels(64), 3);
  assert.equal(reflectionFloats(3), (probeCellsVec4(3) + 3) * 4);
  near(vec4(set.data, 0), [0.25, 1, 4, probeCellsVec4(3)]);
  set.add({ position: [10, 2, 0], rotation: TURN, size: [4, 2, 6], fade: 0.5, environment: ENV, origin: [11, 2.5, 0.5] });
  const record = PROBE_BOX_BASE;
  // World-to-box rows: the box's axes in the world and the centre taken off.
  near(vec4(set.data, record), [0, 0, -1, 0]);
  near(vec4(set.data, record + 1), [0, 1, 0, -2]);
  near(vec4(set.data, record + 2), [1, 0, 0, -10]);
  near(vec4(set.data, record + 3), [2, 1, 3, 0.5]);
  near(vec4(set.data, record + 4).slice(0, 2), [1, 0]);
  // The point is (1, 0.5, 0.5) from the centre in the world: −0.5 along the box's X, 0.5 up, 1 along its Z.
  near(vec4(set.data, probeCellsVec4(3)), [-0.5, 0.5, 1, 0]);
  assert.deepEqual(fills.map((f) => f.slot), [0]);
  near(fills[0].axes.slice(0, 3), [0, 0, -1]);
});

test('a box is listed in the cells it covers, leaves them when removed, and its place is taken again', () => {
  const { set } = make();
  const cellList = (x: number, y: number, z: number): number => set.data[4 + ((x & 31) + 32 * ((y & 7) + 8 * (z & 31))) * 8];
  const a = set.add({ position: [2, 2, 2], size: [2, 2, 2], fade: 0.5, environment: ENV });
  assert.equal(cellList(0, 0, 0), PROBE_BOX_BASE);
  a.position = [42, 2, 2];
  assert.equal(cellList(0, 0, 0), 0);
  assert.equal(cellList(10, 0, 0), PROBE_BOX_BASE);
  assert.deepEqual(a.position, [42, 2, 2]);
  a.remove();
  a.remove();
  assert.equal(cellList(10, 0, 0), 0);
  assert.equal(set.count, 0);
  assert.throws(() => { a.weight = 0.5; }, /removed/);
  set.add({ position: [2, 2, 2], size: [2, 2, 2], fade: 0.5, environment: ENV });
  assert.equal(cellList(0, 0, 0), PROBE_BOX_BASE, 'the freed slot is taken again');
});

test('writes upload only what they change, and a refused fill leaves no box behind', () => {
  const { set, uploads, refuse } = make();
  const probe = set.add({ position: [2, 2, 2], size: [2, 2, 2], fade: 0.5, environment: ENV });
  uploads.length = 0;
  probe.weight = 0.25;
  assert.deepEqual(uploads, [[(PROBE_BOX_BASE + 4) * 4, (PROBE_BOX_BASE + 4) * 4 + 4]]);
  uploads.length = 0;
  set.intensity = 2;
  assert.deepEqual(uploads, [[0, 4]]);
  assert.equal(set.intensity, 2);
  refuse(true);
  assert.throws(() => set.add({ position: [20, 2, 2], size: [2, 2, 2], fade: 0.5, environment: ENV }), /refused/);
  assert.equal(set.count, 1);
  assert.equal(set.data[4 + 5 * 8], 0, 'no cell lists the refused box');
  uploads.length = 0;
  assert.throws(() => probe.replace(ENV, [2, 2, 2]), /refused/);
  assert.deepEqual(uploads, []);
  refuse(false);
  probe.replace(ENV, [2.5, 2, 2]);
  near(vec4(set.data, probeCellsVec4(3)), [0.5, 0, 0, 0]);
  probe.replace(ENV);
  near(vec4(set.data, probeCellsVec4(3)), [0, 0, 0, 0]);
});

test('bad input is refused by name, and a destroyed scene takes no more writes', () => {
  const { set, destroy } = make(1);
  const good = { position: [0, 0, 0] as const, size: [2, 2, 2] as const, fade: 0.5, environment: ENV };
  assert.throws(() => set.add(null as never), /expected \{ position/);
  assert.throws(() => set.add({ ...good, weigth: 1 } as never), /unknown field "weigth"/);
  assert.throws(() => set.add({ ...good, position: [0, NaN, 0] }), /position: expected three finite numbers/);
  assert.throws(() => set.add({ ...good, size: [2, 0, 2] }), /size: expected positive/);
  assert.throws(() => set.add({ ...good, rotation: [0, 0, 0, 2] }), /unit quaternion/);
  assert.throws(() => set.add({ ...good, fade: 0 }), /fade/);
  assert.throws(() => set.add({ ...good, weight: 2 }), /weight/);
  assert.throws(() => set.add({ ...good, origin: [3, 0, 0] }), /outside the box/);
  assert.equal(set.count, 0);
  const probe = set.add(good);
  assert.throws(() => set.add(good), /max is 1/);
  assert.throws(() => { probe.rotation = [1, 1, 0, 0]; }, /unit quaternion/);
  assert.throws(() => { set.intensity = -1; }, /intensity/);
  destroy();
  assert.throws(() => { probe.weight = 0; }, /destroyed/);
  assert.throws(() => set.add(good), /destroyed/);
});

test('each level of a probe reads the cube level of its roughness, and averages where its texels are coarser', () => {
  // Level 0 sharp, then roughness 1/8, 1/4, 1/2, 1 of a cube whose last level is 5.
  assert.deepEqual([0, 1, 2, 3, 4].map((l) => fillLod(l, 5, 5)), [0, 2, 3, 4, 5]);
  assert.deepEqual([0, 1, 2, 3].map((l) => fillLod(l, 4, 3)), [0, 1, 2, 3]);
  // A texel twice as wide as a cube texel reads two places a side; one as wide, or a blurred level, one.
  assert.equal(fillTaps(0, 256, 256, 0), 2);
  assert.equal(fillTaps(0, 512, 256, 0), 1);
  assert.equal(fillTaps(1, 256, 256, 2), 1);
  assert.equal(fillTaps(0, 64, 512, 0), 8);
});
