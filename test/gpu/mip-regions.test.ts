// The mip regions a written rectangle reaches, against a CPU model of generateMips' rule: each texel a bilinear sample of
// the level above at its centre, clamped at the edges. Refreshing only the regions must give the full chain's values.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { mipLevelSize, mipRange, mipRegions } from '../../src/gpu/mip-regions.ts';

/** One channel of level `q` from level `p`, as the mip shader samples it; only texels in [x0, x1) × [y0, y1) when given. */
function downsample(src: Float64Array, pw: number, ph: number, dst: Float64Array, qw: number, qh: number, r = [0, 0, qw, qh]): void {
  for (let j = r[1]; j < r[3]; j++) {
    const sy = (j + 0.5) * ph / qh - 0.5, y0 = Math.floor(sy), fy = sy - y0;
    const ya = Math.min(Math.max(y0, 0), ph - 1), yb = Math.min(Math.max(y0 + 1, 0), ph - 1);
    for (let i = r[0]; i < r[2]; i++) {
      const sx = (i + 0.5) * pw / qw - 0.5, x0 = Math.floor(sx), fx = sx - x0;
      const xa = Math.min(Math.max(x0, 0), pw - 1), xb = Math.min(Math.max(x0 + 1, 0), pw - 1);
      const top = src[ya * pw + xa] * (1 - fx) + src[ya * pw + xb] * fx;
      const bottom = src[yb * pw + xa] * (1 - fx) + src[yb * pw + xb] * fx;
      dst[j * qw + i] = top * (1 - fy) + bottom * fy;
    }
  }
}

function chain(width: number, height: number, base: Float64Array): Float64Array[] {
  const levels = [base];
  for (let l = 1; mipLevelSize(width, l - 1) > 1 || mipLevelSize(height, l - 1) > 1; l++) {
    const q = new Float64Array(mipLevelSize(width, l) * mipLevelSize(height, l));
    downsample(levels[l - 1], mipLevelSize(width, l - 1), mipLevelSize(height, l - 1), q, mipLevelSize(width, l), mipLevelSize(height, l));
    levels.push(q);
  }
  return levels;
}

test('refreshing only the regions a write reaches gives the full chain, at even and odd sizes', () => {
  let seed = 11;
  const rand = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % n; };
  for (const [width, height] of [[64, 64], [37, 23], [100, 7], [1, 5], [129, 66], [3, 3]]) {
    const base = new Float64Array(width * height).map(() => rand(256));
    const levels = chain(width, height, base);
    for (let k = 0; k < 25; k++) {
      const w = 1 + rand(width), h = 1 + rand(height), x = rand(width - w + 1), y = rand(height - h + 1);
      for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) levels[0][j * width + i] = rand(256);
      const regions = mipRegions(width, height, levels.length, x, y, w, h);
      for (let l = 1; l < levels.length; l++) {
        const r = [...regions.subarray(l * 4, l * 4 + 4)];
        downsample(levels[l - 1], mipLevelSize(width, l - 1), mipLevelSize(height, l - 1), levels[l], mipLevelSize(width, l), mipLevelSize(height, l), r);
      }
      const full = chain(width, height, levels[0]);
      for (let l = 1; l < levels.length; l++) assert.deepEqual(levels[l], full[l], `${width} × ${height}, write ${w} × ${h} at (${x}, ${y}), level ${l}`);
    }
  }
});

test('at power-of-two sizes the regions are exact: half the texels, rounded outwards', () => {
  const r = mipRegions(2048, 2048, 12, 100, 200, 32, 32);
  assert.deepEqual([...r.subarray(0, 16)], [100, 200, 132, 232, 50, 100, 66, 116, 25, 50, 33, 58, 12, 25, 17, 29]);
  assert.deepEqual([...r.subarray(44, 48)], [0, 0, 1, 1], 'the 1 × 1 level');
  // The bottom-right corner patch stays inside every level.
  const c = mipRegions(2048, 2048, 12, 2016, 2016, 32, 32);
  for (let l = 0; l < 12; l++) assert.ok(c[l * 4 + 2] === mipLevelSize(2048, l) && c[l * 4 + 3] === mipLevelSize(2048, l));
  assert.deepEqual(mipRange(8, 4, 3, 4), [1, 2]);
  // 7 → 3 texels: texel 1 reads source texels 3 and 4 (s = 3), texel 2 reads 5 and 6. A change to texel 5 alone reaches
  // texel 2, and texel 1 too once widened by a texel for the GPU's precision at s = 3.
  assert.deepEqual(mipRange(7, 3, 3, 4), [1, 2]);
  assert.deepEqual(mipRange(7, 3, 5, 6), [1, 3], 'an odd level widens by a texel');
});
