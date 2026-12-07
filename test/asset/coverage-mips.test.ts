// Coverage-preserving mip chains of tiled atlases (src/asset/coverage-mips.ts): levels stop at tiles of 4 texels and
// never mix tiles; a thin alpha-tested feature keeps its share of a tile where a plain average would erode it below
// the cutoff; uncovered texels take their neighbours' colour; sRGB is averaged in linear light; a cutoff of 0 leaves
// alpha as averaged.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { coverageMipChain, coverageMipLevels } from '../../src/asset/coverage-mips.ts';

/** An atlas of `grid` × `grid` tiles of `tile` texels, each texel from `paint(tile i, tile j, x, y)`. */
function atlas(grid: number, tile: number, paint: (i: number, j: number, x: number, y: number) => number[]): Uint8Array {
  const size = grid * tile, out = new Uint8Array(size * size * 4);
  for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) for (let y = 0; y < tile; y++) for (let x = 0; x < tile; x++) {
    out.set(paint(i, j, x, y), ((j * tile + y) * size + i * tile + x) * 4);
  }
  return out;
}

const texel = (l: { width: number; rgba: Uint8Array }, x: number, y: number): number[] => [...l.rgba.subarray((y * l.width + x) * 4, (y * l.width + x) * 4 + 4)];

test('levels stop at tiles of 4 texels, and no level mixes two tiles', () => {
  assert.equal(coverageMipLevels(64), 5);
  assert.equal(coverageMipLevels(4), 1);
  // A red tile beside a blue one, both fully covered.
  const img = atlas(2, 32, (i) => (i === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
  const chain = coverageMipChain(img, 64, 32, 0.5, true);
  assert.deepEqual(chain.map((l) => l.width), [64, 32, 16, 8]);
  const last = chain.at(-1)!;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 4; x++) assert.deepEqual(texel(last, x, y), [255, 0, 0, 255]);
    for (let x = 4; x < 8; x++) assert.deepEqual(texel(last, x, y), [0, 0, 255, 255]);
  }
});

test('a thin alpha-tested feature keeps its share of the tile at every level; a plain average would erode it', () => {
  // A one-texel vertical line (and a cross bar) in an otherwise uncovered tile.
  const tile = 32, img = atlas(1, tile, (_i, _j, x, y) => (x === 16 || (y === 8 && x > 4 && x < 28) ? [200, 160, 40, 255] : [0, 0, 0, 0]));
  const cut = 0.5;
  const share = (l: { width: number; rgba: Uint8Array }): number => {
    let n = 0;
    for (let k = 0; k < l.width * l.width; k++) if (l.rgba[k * 4 + 3] >= cut * 255) n++;
    return n / (l.width * l.width);
  };
  const chain = coverageMipChain(img, tile, tile, cut, true), plain = coverageMipChain(img, tile, tile, 0, true);
  const want = share(chain[0]);
  for (let k = 1; k < chain.length; k++) {
    const t = chain[k].width;
    assert.ok(Math.abs(share(chain[k]) - want) <= Math.max(0.06, 2 / (t * t)), `level ${k}: ${share(chain[k])} vs ${want}`);
  }
  assert.ok(share(plain.at(-1)!) < want / 2, `the plain chain erodes it: ${share(plain.at(-1)!)} vs ${want}`);
});

test('uncovered texels take their covered neighbours\' colour, and keep no coverage', () => {
  const img = atlas(1, 16, (_i, _j, x, y) => (x >= 6 && x < 10 && y >= 6 && y < 10 ? [30, 200, 90, 255] : [0, 0, 0, 0]));
  for (const level of coverageMipChain(img, 16, 16, 0.5, false).slice(1)) {
    for (let k = 0; k < level.width * level.width; k++) {
      if (level.rgba[k * 4 + 3] > 0) continue;
      assert.deepEqual([...level.rgba.subarray(k * 4, k * 4 + 3)], [30, 200, 90], `texel ${k} of ${level.width} × ${level.width}`);
    }
  }
});

test('sRGB colour is averaged in linear light; a cutoff of 0 leaves alpha as averaged', () => {
  // Black and white columns, alpha alternating 255 and 0: level 1 is mid-grey in linear light (188 in sRGB), alpha 128.
  const img = atlas(1, 8, (_i, _j, x) => (x % 2 ? [255, 255, 255, 0] : [0, 0, 0, 255]));
  const [, l1] = coverageMipChain(img, 8, 8, 0, true);
  assert.deepEqual(texel(l1, 1, 1), [188, 188, 188, 128]);
  const [, linear] = coverageMipChain(img, 8, 8, 0, false);
  assert.deepEqual(texel(linear, 1, 1), [128, 128, 128, 128]);
});

test('the chain refuses a tile that is not a power of two, or an atlas that is not whole tiles', () => {
  assert.throws(() => coverageMipChain(new Uint8Array(48 * 48 * 4), 48, 12, 0.5, true), /tile 12 is not a power of two from 4/);
  assert.throws(() => coverageMipChain(new Uint8Array(40 * 40 * 4), 40, 16, 0.5, true), /size 40 is not a whole number of 16-texel tiles/);
  assert.throws(() => coverageMipChain(new Uint8Array(10), 16, 16, 0.5, true), /expected 1024 bytes/);
});
