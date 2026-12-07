// Block compression and mip chains for the compressed texture variants of a pack (tools/pack/bc.ts, mips.ts).
// The blocks are read back with test/pack/bc-decode.ts, written from the format specification; the bit layout was
// also checked against a GPU's own decoding (Apple M5, Chrome 158: every BC7 texel equal, BC5 within the device's
// 6-bit interpolation weights, at most 1.7 / 255 from the exact value).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalMapFromHeight } from '../../src/render/normal-map.ts';
import { encodeBc5, encodeBc7 } from '../../tools/pack/bc.ts';
import { mipChain } from '../../tools/pack/mips.ts';
import { decodeBc5, decodeBc7 } from './bc-decode.ts';

/** Deterministic pseudo-random numbers in [0, 1). */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 8) / 16777216;
}

/**
 * A cut-out leaf sheet: smooth colour with fine noise in sRGB, and an alpha mask of overlapping discs (0 outside,
 * 255 inside, a soft rim) cut at 0.5 by the material.
 */
function leafSheet(size: number): Uint8Array {
  const rnd = random(7), discs: number[][] = [];
  for (let i = 0; i < 9; i++) discs.push([rnd() * size, rnd() * size, size * (0.08 + rnd() * 0.12)]);
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4, n = rnd() * 24;
      out[o] = 40 + (x / size) * 90 + n;
      out[o + 1] = 110 + Math.sin(y / 9) * 50 + n;
      out[o + 2] = 30 + (y / size) * 40;
      let inside = 0;
      for (const [cx, cy, r] of discs) inside = Math.max(inside, Math.min(1, Math.max(0, (r - Math.hypot(x + 0.5 - cx, y + 0.5 - cy)) / 1.5 + 0.5)));
      out[o + 3] = Math.round(inside * 255);
    }
  }
  return out;
}

function psnr(a: ArrayLike<number>, aStride: number, b: ArrayLike<number>, bStride: number, channels: readonly number[], texels: number): number {
  let se = 0;
  for (let i = 0; i < texels; i++) for (const c of channels) { const d = a[i * aStride + c] - b[i * bStride + c]; se += d * d; }
  return se === 0 ? Infinity : 10 * Math.log10((255 * 255) / (se / (texels * channels.length)));
}

test('BC7 keeps a cut-out colour texture and every level of its mip chain close to the source', () => {
  const levels = mipChain(leafSheet(128), 128, 128, true);
  assert.equal(levels.length, 8);
  // Measured: 41.6 / 44.1 dB at 128 (42.2 / 42.4 when alpha counts no more than colour), 39.2 / 37.7 at 32. Below 32 texels a level of this sheet is mostly edges and
  // noise, more distinct colours per block than one line places (26.1 / 28.2 dB at 4 × 4).
  for (const { width, height, rgba } of levels) {
    const blocks = encodeBc7(rgba, width, height);
    assert.equal(blocks.length, Math.ceil(width / 4) * Math.ceil(height / 4) * 16);
    const back = decodeBc7(blocks, width, height), n = width * height;
    const colour = psnr(rgba, 4, back, 4, [0, 1, 2], n), alpha = psnr(rgba, 4, back, 4, [3], n);
    const [minColour, minAlpha] = width === 128 ? [41, 43.5] : width >= 32 ? [38, 36] : [24, 26];
    assert.ok(colour >= minColour, `${width} × ${height}: colour ${colour.toFixed(1)} dB`);
    assert.ok(alpha >= minAlpha, `${width} × ${height}: alpha ${alpha.toFixed(1)} dB`);
    // The cut-out: a texel lands on the other side of 0.5 from the source only where the source is near the cut, and
    // no alpha moves by more than 20 / 255 (24 before mode 4, 40 with mode 6 alone).
    for (let i = 0; i < n; i++) {
      const a = rgba[i * 4 + 3], b = back[i * 4 + 3];
      assert.ok(Math.abs(a - b) <= 20, `${width} × ${height}: texel ${i} alpha ${a} → ${b}`);
      if ((a >= 128) !== (b >= 128)) assert.ok(Math.abs(a - 127.5) <= 8, `${width} × ${height}: texel ${i} alpha ${a} → ${b} across the cut`);
    }
  }
});

test('BC7 keeps a block whose texels share one alpha at exactly that alpha: opaque stays opaque', () => {
  // Noise, and gradients that a 3-bit colour index fits best (mode 4), under alphas mode 4's 6-bit endpoints and
  // mode 6's shared low bits cannot all store.
  const size = 64, img = new Uint8Array(size * size * 4), rnd = random(5), alphas = [0, 255, 77, 78, 130, 201, 1, 254];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const block = (y >> 2) * 16 + (x >> 2), a = alphas[block % alphas.length];
      const colour = (block >> 3) % 2 === 0 ? [rnd() * 256, rnd() * 256, rnd() * 256] : [(x & 3) * 60 + (y & 3) * 9, 255 - (x & 3) * 50, (y & 3) * 70];
      img.set([...colour.map(Math.floor), a], (y * size + x) * 4);
    }
  }
  const back = decodeBc7(encodeBc7(img, size, size), size, size);
  for (let i = 0; i < size * size; i++) assert.equal(back[i * 4 + 3], img[i * 4 + 3], `texel ${i}`);
  // A diagonal ramp under alpha 230: mode 4 with its 3-bit index on colour fits it best by the error alone, but its
  // 6-bit alpha endpoints store 231 at best (found in 200,000 random blocks of one alpha, the only such one).
  const ramp = new Uint8Array([
    222, 81, 155, 230, 207, 94, 154, 230, 193, 108, 154, 230, 179, 121, 153, 230,
    207, 94, 154, 230, 193, 108, 154, 230, 179, 121, 153, 230, 164, 135, 153, 230,
    193, 108, 154, 230, 179, 121, 153, 230, 164, 135, 153, 230, 150, 148, 152, 230,
    179, 121, 153, 230, 164, 135, 153, 230, 150, 148, 152, 230, 135, 162, 152, 230,
  ]);
  const rampBack = decodeBc7(encodeBc7(ramp, 4, 4), 4, 4);
  for (let i = 0; i < 16; i++) assert.equal(rampBack[i * 4 + 3], 230, `ramp texel ${i}`);
});

test('BC5 keeps the X and Y of a normal map at every level, so the reconstructed normal stays within 1.5°', () => {
  // Measured: 63.3, 58.8, 57.5, 58.7 dB from 64 down to 8 texels (a dB less with the endpoints left at the extremes).
  const size = 64, heights = new Float32Array(size * size), rnd = random(3);
  const bumps: number[][] = [];
  for (let i = 0; i < 12; i++) bumps.push([rnd() * size, rnd() * size, 2 + rnd() * 6, rnd() - 0.5]);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let h = 0;
      for (const [cx, cy, r, a] of bumps) h += a * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r));
      heights[y * size + x] = 0.5 + h * 0.5;
    }
  }
  const map = normalMapFromHeight({ width: size, height: size, data: heights }, { strength: 0.05 });
  const levels = mipChain(map.data, size, size, false);
  for (const { width, height, rgba } of levels) {
    const back = decodeBc5(encodeBc5(rgba, width, height), width, height), n = width * height;
    const db = psnr(rgba, 4, back, 2, [0, 1], n);
    assert.ok(db >= 57, `${width} × ${height}: ${db.toFixed(1)} dB`);
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const angle = Math.acos(Math.min(1, dot(normal(rgba[i * 4], rgba[i * 4 + 1]), normal(back[i * 2], back[i * 2 + 1]))));
      worst = Math.max(worst, (angle * 180) / Math.PI);
    }
    assert.ok(worst <= 1.5, `${width} × ${height}: worst normal ${worst.toFixed(2)}°`);
  }
});

/** The shader's normal from stored X and Y: z reconstructed. */
function normal(r: number, g: number): number[] {
  const x = (r / 255) * 2 - 1, y = (g / 255) * 2 - 1, z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

function dot(a: number[], b: number[]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

test('BC7 and BC5 store a block of one colour exactly, and keep two-tone blocks to their nearest values', () => {
  // Bytes odd and even together, which mode 6's shared low bits cannot all match: two codes either side meet them.
  const rnd = random(9);
  const colours = [[0, 0, 0, 0], [255, 255, 255, 255], [10, 201, 77, 255], [128, 3, 254, 1], [17, 17, 17, 200], [200, 100, 50, 255]];
  for (let i = 0; i < 200; i++) colours.push([rnd() * 256, rnd() * 256, rnd() * 256, rnd() < 0.5 ? 255 : rnd() * 256].map(Math.floor));
  for (const c of colours) {
    const img = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < 64; i++) img.set(c, i * 4);
    assert.deepEqual([...decodeBc7(encodeBc7(img, 8, 8), 8, 8)], [...img], `${c}`);
    const rg = decodeBc5(encodeBc5(img, 8, 8), 8, 8);
    for (let i = 0; i < 64; i++) assert.deepEqual([rg[i * 2], rg[i * 2 + 1]], [c[0], c[1]]);
  }
  // Two colours in one block, split down the middle: each half decodes to its own colour.
  const img = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) img.set((i & 3) < 2 ? [250, 20, 30, 255] : [12, 90, 240, 0], i * 4);
  const back = decodeBc7(encodeBc7(img, 4, 4), 4, 4);
  for (let i = 0; i < 64; i++) assert.ok(Math.abs(back[i] - img[i]) <= 2, `texel ${i >> 2} channel ${i & 3}: ${img[i]} → ${back[i]}`);
  // BC5's six-value mode keeps exact 0 and 255 beside a narrow middle range.
  const edges = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) edges.set([i === 0 ? 0 : i === 15 ? 255 : 120 + i, 128, 0, 255], i * 4);
  const rg = decodeBc5(encodeBc5(edges, 4, 4), 4, 4);
  assert.equal(rg[0], 0);
  assert.equal(rg[30], 255);
  for (let i = 1; i < 15; i++) assert.ok(Math.abs(rg[i * 2] - (120 + i)) <= 2, `texel ${i}: ${120 + i} → ${rg[i * 2]}`);
});

test('a level that does not fill its blocks repeats its edge texels into them, and decodes back at its own size', () => {
  const w = 6, h = 5, img = new Uint8Array(w * h * 4), rnd = random(11);
  for (let i = 0; i < img.length; i++) img[i] = rnd() * 256;
  const blocks = encodeBc7(img, w, h);
  assert.equal(blocks.length, 2 * 2 * 16);
  // A 2 × 1 level and a 1 × 1 level each take one whole block.
  assert.equal(encodeBc7(img.subarray(0, 8), 2, 1).length, 16);
  assert.equal(encodeBc5(img.subarray(0, 4), 1, 1).length, 16);
  // Block (1, 1) holds texels x 4..5, y 4: the encoder sees them repeated to fill 4 × 4, so a flat edge stays exact.
  const flat = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) flat.set(x >= 4 && y >= 4 ? [200, 100, 50, 255] : [0, 0, 0, 255], (y * w + x) * 4);
  const back = decodeBc7(encodeBc7(flat, w, h), w, h);
  for (const x of [4, 5]) assert.deepEqual([...back.subarray((4 * w + x) * 4, (4 * w + x) * 4 + 4)], [200, 100, 50, 255]);
});

test('the mip chain filters as the GPU generator samples: 2 × 2 averages, odd sizes between texels, sRGB in linear light', () => {
  // 4 × 2 linear: each level-1 texel averages a 2 × 2 square.
  const lin = new Uint8Array([0, 0, 0, 0, 100, 0, 0, 0, 10, 0, 0, 0, 30, 0, 0, 0, 20, 0, 0, 0, 60, 0, 0, 0, 30, 0, 0, 0, 50, 0, 0, 0]);
  const l = mipChain(lin, 4, 2, false);
  assert.deepEqual(l.map(v => [v.width, v.height]), [[4, 2], [2, 1], [1, 1]]);
  assert.deepEqual([l[1].rgba[0], l[1].rgba[4]], [Math.round(180 / 4), Math.round(120 / 4)]);
  // 5 wide: level 1 is 2 wide and samples at 0.75 and 3.25, between texels 0–1 and 3–4.
  const odd = new Uint8Array(5 * 4);
  [0, 40, 80, 120, 200].forEach((v, i) => { odd[i * 4] = v; odd[i * 4 + 3] = 255; });
  const o = mipChain(odd, 5, 1, false);
  assert.deepEqual([o[1].rgba[0], o[1].rgba[4]], [Math.round(0.25 * 0 + 0.75 * 40), Math.round(0.75 * 120 + 0.25 * 200)]);
  assert.deepEqual(o.map(v => v.width), [5, 2, 1]);
  // sRGB 50 and 200 are linear 0.0319 and 0.5776: their mean, 0.3047, is sRGB 150, not the 125 between the bytes.
  // Black and white average to linear 0.5, sRGB 188. Alpha averages as it is.
  const pair = new Uint8Array([50, 200, 0, 10, 200, 50, 255, 250]);
  assert.deepEqual([...mipChain(pair, 2, 1, true)[1].rgba], [150, 150, 188, 130]);
  assert.deepEqual([...mipChain(pair, 2, 1, false)[1].rgba], [125, 125, 128, 130]);
  // A non-square chain runs to 1 × 1, as mipCount counts it.
  assert.deepEqual(mipChain(new Uint8Array(16 * 4 * 4), 16, 4, false).map(v => `${v.width}×${v.height}`), ['16×4', '8×2', '4×1', '2×1', '1×1']);
});

test('the encoders and the mip chain reject sizes that do not match their bytes', () => {
  assert.throws(() => encodeBc7(new Uint8Array(15), 2, 2), /encodeBc7: expected 16 bytes \(4 per texel of 2 × 2\), got 15/);
  assert.throws(() => encodeBc5(new Uint8Array(16), 0, 4), /encodeBc5: size 0 × 4 is not a positive whole number of texels/);
  assert.throws(() => mipChain(new Uint8Array(16), 2.5, 2, false), /mipChain: size 2.5 × 2/);
});
