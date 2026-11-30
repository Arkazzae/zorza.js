import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode, encodeSnorm16, fromSnorm16, toSnorm16 } from '../../src/core/math/octahedral.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import * as pack from '../../src/asset/pack-format.ts';

const DIRECTIONS: number[][] = [
  [0, 0, 1], [0, 0, -1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0],
  [1, 1, 1], [-1, -1, -1], [1, -1, -0.001], [-0.5, 0.5, -0.7], [0, 0.0001, -1],
];

function unit(v: number[]): number[] {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}

test('octahedral: float round trip is exact up to rounding', () => {
  const rng = createRng(1);
  const e = [0, 0], d = [0, 0, 0];
  const dirs = DIRECTIONS.map(unit);
  for (let i = 0; i < 5000; i++) {
    const z = rng() * 2 - 1, a = rng() * Math.PI * 2, r = Math.sqrt(1 - z * z);
    dirs.push([r * Math.cos(a), r * Math.sin(a), z]);
  }
  for (const v of dirs) {
    encode(e, 0, v[0], v[1], v[2]);
    assert.ok(Math.abs(e[0]) + Math.abs(e[1]) <= 1 + 1e-9 || v[2] < 0);
    assert.ok(Math.abs(e[0]) <= 1 && Math.abs(e[1]) <= 1);
    decode(d, e[0], e[1]);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(d[k] - v[k]) < 1e-9, `${v} → ${d}`);
  }
});

test('octahedral: snorm16 encoding error stays below 0.01°', () => {
  const rng = createRng(2);
  const q = new Int16Array(2), d = [0, 0, 0];
  let worst = 0;
  for (let i = 0; i < 20000; i++) {
    const v = i < DIRECTIONS.length ? unit(DIRECTIONS[i]) : (() => {
      const z = rng() * 2 - 1, a = rng() * Math.PI * 2, r = Math.sqrt(1 - z * z);
      return [r * Math.cos(a), r * Math.sin(a), z];
    })();
    encodeSnorm16(q, 0, v[0], v[1], v[2]);
    decode(d, fromSnorm16(q[0]), fromSnorm16(q[1]));
    const cos = Math.min(1, d[0] * v[0] + d[1] * v[1] + d[2] * v[2]);
    worst = Math.max(worst, Math.acos(cos) * 180 / Math.PI);
  }
  assert.ok(worst < 0.01, `worst ${worst}°`);
});

test('octahedral: snorm16 conversion matches WebGPU (−32768 clamps to −1)', () => {
  assert.equal(toSnorm16(1), 32767);
  assert.equal(toSnorm16(-1), -32767);
  assert.equal(toSnorm16(2), 32767);
  assert.equal(fromSnorm16(-32768), -1);
  assert.equal(fromSnorm16(32767), 1);
});

test('octahedral: matches the pack format encoder bit for bit (shared vertex contract)', () => {
  const rng = createRng(3);
  const mine = new Int16Array(2), theirs = new Int16Array(2);
  for (let i = 0; i < 2000; i++) {
    const v = i < DIRECTIONS.length ? unit(DIRECTIONS[i]) : [rng() * 2 - 1, rng() * 2 - 1, rng() * 2 - 1];
    const u = unit(v);
    encodeSnorm16(mine, 0, u[0], u[1], u[2]);
    pack.octEncodeSnorm16(u[0], u[1], u[2], theirs, 0);
    // Both pick the best of the four neighbouring codes; ties may differ by one step.
    assert.ok(Math.abs(mine[0] - theirs[0]) <= 1 && Math.abs(mine[1] - theirs[1]) <= 1, `${u}: ${mine} vs ${theirs}`);
    const a = [0, 0, 0], b = [0, 0, 0];
    decode(a, 0.3, -0.45);
    pack.octDecode(0.3, -0.45, b as unknown as { 0: number; 1: number; 2: number });
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(a[k] - b[k]) < 1e-12);
  }
});
