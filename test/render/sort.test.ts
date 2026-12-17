import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLEND_KEY, blendDepth, createKeySorter, itemKey, keyClass, signedItemKey, signedStateKey, sortKeys, stateKey } from '../../src/render/sort.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { F32, F32_BITS } from '../../src/gpu/resources.ts';

/** The key of a blended item `distance` metres from the eye, as dynamic-draws.ts makes it. */
function blendKey(distance: number): number {
  F32[0] = distance * distance;
  return (BLEND_KEY | blendDepth()) >>> 0;
}

function referenceSort(keys: number[]): number[] {
  return keys.map((k, i) => [k, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(p => p[1]);
}

test('radix sort: matches a stable reference sort on random keys', () => {
  const rng = createRng(9);
  for (const n of [0, 1, 2, 3, 17, 256, 1000, 5000]) {
    const s = createKeySorter(n);
    const keys: number[] = [];
    for (let i = 0; i < n; i++) {
      // few distinct high digits and many duplicates exercise stability and digit skipping
      const k = (((rng() * 4) | 0) << 30 | ((rng() * 3) | 0) << 26 | ((rng() * 5) | 0) << 16 | ((rng() * 40) | 0)) >>> 0;
      keys.push(k);
      s.keys[i] = k;
      s.values[i] = i;
    }
    sortKeys(s, n);
    assert.deepEqual(Array.from(s.values.subarray(0, n)), referenceSort(keys), `n=${n}`);
    for (let i = 1; i < n; i++) assert.ok(s.keys[i - 1] <= s.keys[i]);
  }
});

test('radix sort: full 32-bit keys including the top bit', () => {
  const rng = createRng(4);
  const n = 3000;
  const s = createKeySorter(n);
  const keys: number[] = [];
  for (let i = 0; i < n; i++) { const k = (rng() * 4294967296) >>> 0; keys.push(k); s.keys[i] = k; s.values[i] = i; }
  sortKeys(s, n);
  assert.deepEqual(Array.from(s.values), referenceSort(keys));
});

test('radix sort: all-equal keys keep their order (every digit skipped)', () => {
  const s = createKeySorter(100);
  for (let i = 0; i < 100; i++) { s.keys[i] = 0xabcdef12; s.values[i] = 99 - i; }
  sortKeys(s, 100);
  assert.deepEqual(Array.from(s.values), Array.from({ length: 100 }, (_, i) => 99 - i));
});

test('sort keys: opaque before mask before blend; state-major within a class', () => {
  const opaque = stateKey(0, 3, 900, 65535);
  const mask = stateKey(1, 0, 0, 0);
  const blendFar = blendKey(100), blendNear = blendKey(1);
  assert.ok(opaque < mask && mask < blendFar && blendFar < blendNear);
  assert.equal(keyClass(opaque), 0);
  assert.equal(keyClass(mask), 1);
  assert.equal(keyClass(blendNear), 2);
  assert.ok(stateKey(0, 1, 0, 0) > stateKey(0, 0, 1023, 65535)); // pipeline outranks bind group and geometry
  assert.ok(stateKey(0, 1, 2, 0) > stateKey(0, 1, 1, 65535)); // bind group outranks geometry
  assert.ok(blendKey(0) > blendKey(1e-3)); // nearest last
  assert.ok(blendKey(1e9) < blendKey(5e8) && blendKey(Infinity) < blendKey(1e19), 'no range: farther is always earlier');
  assert.ok(blendKey(Number.NaN) < blendKey(Infinity), 'NaN beyond infinity');
  assert.equal(keyClass(blendKey(Infinity)), 2);
  assert.equal(keyClass(blendKey(Number.NaN)), 2);
});

test('blend keys: order a million pairs from 1 mm to 10⁹ m as their distances, and tell apart any two 2⁻²² apart', () => {
  const rng = createRng(77);
  // A key step is at most 2⁻²² of the squared distance, 2⁻²³ of the distance, and float32 rounding of the square
  // moves it by at most 2⁻²⁵ of the distance: distances 2⁻²² apart never share a key.
  const resolution = 2 ** -22;
  for (let i = 0; i < 1_000_000; i++) {
    const a = 10 ** (-3 + 12 * rng());
    // Half the pairs spread over the range, half within a few key steps of each other.
    const b = i & 1 ? 10 ** (-3 + 12 * rng()) : a * (1 + (rng() - 0.5) * 4 * resolution);
    const ka = blendKey(a), kb = blendKey(b);
    if (ka !== kb) assert.equal(ka < kb, a > b, `${a} m and ${b} m: keys ${ka} and ${kb}`);
    if (Math.abs(a - b) > resolution * Math.max(a, b)) assert.notEqual(ka, kb, `${a} m and ${b} m share key ${ka}`);
  }
});

test('blend keys: the sign bit of the scratch is ignored and the class bits stay those of a blend', () => {
  F32[0] = -0;
  assert.equal((BLEND_KEY | blendDepth()) >>> 0, blendKey(0));
  F32_BITS[0] = 0xffc00000; // a NaN with its sign set
  const negativeNaN = (BLEND_KEY | blendDepth()) >>> 0;
  assert.equal(negativeNaN, blendKey(Number.NaN));
  assert.equal(keyClass(negativeNaN), 2);
});

test('material key bits cross calls as int32 and retain unsigned order in the sort buffer', () => {
  const keys = new Uint32Array(4);
  for (let cls = 0; cls < 4; cls++) {
    const expected = (cls + 1) * 0x40000000 - 1;
    const bits = signedStateKey(cls, 15, 1023, 65535);
    assert.equal(bits, expected | 0);
    assert.equal(keyClass(bits), cls);
    keys[cls] = bits;
    assert.equal(keys[cls], expected);
    assert.equal(stateKey(cls, 15, 1023, 65535), expected);
  }
  for (const [alpha, glass, expected] of [[0, true, 0xfc000000], [1, true, 0xfc000000], [2, true, 0x80000000], [2, false, 0x80000000]] as const) {
    assert.equal(signedItemKey(alpha, 0, 0, 0, glass), expected | 0);
    assert.equal(itemKey(alpha, 0, 0, 0, glass), expected);
  }
});
