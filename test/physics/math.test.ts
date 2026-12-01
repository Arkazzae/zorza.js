// The arithmetic sin and cos of src/physics/math.ts (used by the setup helpers
// so that what they hand the world is the same in every JavaScript engine):
// within 2 ulp of Math.sin and Math.cos (themselves within 1 ulp of the true
// value) over the angles a game uses, exact where the answer is exact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cos, sin, acos, atan2 } from '../../src/physics/math.ts';

/** Distance between a and b in units of the last place of b. */
function ulps(a: number, b: number): number {
  if (a === b) return 0;
  const m = Math.abs(b);
  const unit = m < 2.2250738585072014e-308 ? 5e-324 : 2 ** (Math.floor(Math.log2(m)) - 52);
  return Math.abs(a - b) / unit;
}

test('sin and cos agree with Math.sin and Math.cos within 2 ulp up to 20 000 rad', () => {
  let worst = 0, at = 0;
  for (let i = 0; i <= 300000; i++) {
    const range = i % 3 === 0 ? 4 : i % 3 === 1 ? 100 : 20000;
    const x = (i / 300000 - 0.5) * 2 * range;
    const e = Math.max(ulps(sin(x), Math.sin(x)), ulps(cos(x), Math.cos(x)));
    if (e > worst) { worst = e; at = x; }
  }
  assert.ok(worst <= 2, `${worst} ulp at ${at}`);
});

test('sin and cos within 1 ulp on the quarter turns a builder uses most (|x| ≤ 2π)', () => {
  let worst = 0;
  for (let i = 0; i <= 100000; i++) {
    const x = (i / 100000 - 0.5) * 4 * Math.PI;
    worst = Math.max(worst, ulps(sin(x), Math.sin(x)), ulps(cos(x), Math.cos(x)));
  }
  assert.ok(worst <= 1, `${worst} ulp`);
});

test('sin and cos: exact values, signed zero, symmetry, NaN', () => {
  assert.equal(sin(0), 0);
  assert.ok(Object.is(sin(-0), -0));
  assert.equal(cos(0), 1);
  assert.equal(sin(Math.PI / 2), 1);
  assert.equal(cos(Math.PI), -1);
  for (const x of [0.1, 0.7, 1.3, 2.9, 10, 123.4]) {
    assert.equal(sin(-x), -sin(x));
    assert.equal(cos(-x), cos(x));
  }
  assert.ok(Number.isNaN(sin(NaN)) && Number.isNaN(cos(NaN)) && Number.isNaN(sin(Infinity)) && Number.isNaN(cos(-Infinity)));
});

test('atan2 and acos invert sin and cos', () => {
  for (let i = -20; i <= 20; i++) {
    const a = i * 0.15;
    assert.ok(Math.abs(atan2(sin(a), cos(a)) - a) < 1e-15, `atan2 at ${a}`);
    if (a >= 0) assert.ok(Math.abs(acos(cos(a)) - a) < 1e-7, `acos at ${a}`);
  }
});
