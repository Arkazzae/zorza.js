import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blendKey, createKeySorter, itemKey, keyClass, signedItemKey, signedStateKey, sortKeys, stateKey } from '../../src/render/sort.ts';
import { createRng } from '../../src/core/math/scalar.ts';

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
  const blendFar = blendKey(100, 256), blendNear = blendKey(1, 256);
  assert.ok(opaque < mask && mask < blendFar && blendFar < blendNear);
  assert.equal(keyClass(opaque), 0);
  assert.equal(keyClass(mask), 1);
  assert.equal(keyClass(blendNear), 2);
  assert.ok(stateKey(0, 1, 0, 0) > stateKey(0, 0, 1023, 65535)); // pipeline outranks bind group and geometry
  assert.ok(stateKey(0, 1, 2, 0) > stateKey(0, 1, 1, 65535)); // bind group outranks geometry
  assert.ok(blendKey(0, 256) > blendKey(1e-3, 256)); // nearest last
  assert.equal(blendKey(1e9, 256), blendKey(256, 256)); // clamped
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
