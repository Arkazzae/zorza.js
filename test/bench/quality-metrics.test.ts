// The quality suite's picture comparison (bench/quality/metrics.ts) on pictures
// whose differences are known by construction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BEYOND, DIFFERENCE_GAIN, LIT_LUMA, TILE, comparePictures, differenceImage, isLocalTile, pictureStats, regionDistance, tileCorner, tilePixels, tileScore, type Picture,
} from '../../bench/quality/metrics.ts';

function solid(width: number, height: number, r = 0, g = r, b = r): Picture {
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) { rgb[i * 3] = r; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = b; }
  return { width, height, rgb };
}
/** Paints a rectangle into a copy of `p`. */
function rect(p: Picture, x0: number, y0: number, w: number, h: number, r: number, g = r, b = r): Picture {
  const rgb = Uint8Array.from(p.rgb);
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) { const o = (y * p.width + x) * 3; rgb[o] = r; rgb[o + 1] = g; rgb[o + 2] = b; }
  return { ...p, rgb };
}
const close = (got: number, want: number, msg: string, tol = 1e-9): void => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${got}, want ${want}`);

test('equal pictures have no difference and an infinite PSNR', () => {
  const p = rect(solid(96, 64), 10, 10, 40, 30, 200, 150, 100);
  const d = comparePictures(p, p);
  assert.deepEqual([d.mad, d.rmse, d.coveredMad, d.worstTile, d.max], [0, 0, 0, 0, 0]);
  assert.equal(d.psnr, Infinity);
  assert.deepEqual(d.beyond, [0, 0, 0]);
  close(d.covered, (40 * 30) / (96 * 64), 'covered share');
});

test('a uniform offset on one channel gives the means, RMS and PSNR by hand', () => {
  const a = solid(64, 64, 100), b = solid(64, 64, 100, 110, 100);
  const d = comparePictures(a, b);
  close(d.mad, 10 / 3, 'frame mean');
  close(d.coveredMad, 10 / 3, 'covered mean');
  close(d.rmse, Math.sqrt(100 / 3), 'RMS');
  close(d.psnr, 20 * Math.log10(255 / Math.sqrt(100 / 3)), 'PSNR');
  assert.equal(d.max, 10);
  assert.equal(d.covered, 1);
  // 10 exceeds the first threshold only.
  assert.deepEqual(d.beyond, [1, 0, 0]);
  close(d.worstTile, 10 / 3, 'every tile the same');
});

test('the covered mean does not fall when the model fills less of the frame; the frame mean does', () => {
  // The same 32×32 lit object, differing by 30 on every channel, on a small and on a large black frame.
  const object = (w: number, h: number, v: number): Picture => rect(solid(w, h), 32, 32, 32, 32, v);
  const small = comparePictures(object(96, 96, 100), object(96, 96, 130));
  const large = comparePictures(object(960, 640, 100), object(960, 640, 130));
  close(small.coveredMad, 30, 'covered mean, small frame');
  close(large.coveredMad, 30, 'covered mean, large frame');
  close(small.mad, (30 * 32 * 32) / (96 * 96), 'frame mean, small frame');
  close(large.mad, (30 * 32 * 32) / (960 * 640), 'frame mean, large frame');
  assert.ok(large.psnr > small.psnr + 15, 'the frame-wide PSNR rises by the black around the model alone');
});

test('covered means lit in either picture: an object missing from one picture counts in full', () => {
  const a = rect(solid(128, 64), 0, 0, 32, 32, 200), b = solid(128, 64);
  const d = comparePictures(a, b);
  close(d.covered, (32 * 32) / (128 * 64), 'covered share');
  close(d.coveredMad, 200, 'covered mean');
  assert.deepEqual(d.beyond, [1, 1, 1]);
  assert.deepEqual(comparePictures(b, a), d, 'the comparison is symmetric');
  // Pixels under the lit threshold in both pictures are background, whatever their difference.
  const dim = comparePictures(solid(32, 32, LIT_LUMA - 1), solid(32, 32, 0));
  assert.equal(dim.covered, 0);
  assert.equal(dim.coveredMad, 0);
  close(dim.mad, LIT_LUMA - 1, 'the frame mean still sees it');
});

test('the worst tile finds a small failed patch that the means hardly notice', () => {
  const a = solid(320, 256, 120);
  // One tile-sized patch off by 90, placed on the tile grid at (96, 160).
  const b = rect(a, 96, 160, TILE, TILE, 210);
  const d = comparePictures(a, b);
  close(d.worstTile, 90, 'worst tile');
  assert.deepEqual(d.worstTileAt, [96, 160]);
  close(d.coveredMad, (90 * TILE * TILE) / (320 * 256), 'covered mean');
  assert.ok(d.coveredMad < 1.2 && d.worstTile > 75 * d.coveredMad);
  // Straddling four tiles, the same patch scores a quarter in each.
  const straddle = comparePictures(a, rect(a, 96 + TILE / 2, 160 + TILE / 2, TILE, TILE, 210));
  close(straddle.worstTile, 90 / 4, 'patch across four tiles');
});

test('the shares beyond each threshold count the largest channel difference of covered pixels', () => {
  const a = solid(40, 10, 100);
  let b = a;
  // Four columns of ten pixels each: differences of exactly 8, 9, 33 and 97 on one channel.
  b = rect(b, 0, 0, 1, 10, 108, 100, 100);
  b = rect(b, 1, 0, 1, 10, 100, 109, 100);
  b = rect(b, 2, 0, 1, 10, 100, 100, 133);
  b = rect(b, 3, 0, 1, 10, 197, 100, 100);
  const d = comparePictures(a, b);
  assert.deepEqual(BEYOND, [8, 32, 96]);
  // A difference equal to a threshold does not exceed it.
  close(d.beyond[0], 30 / 400, '> 8');
  close(d.beyond[1], 20 / 400, '> 32');
  close(d.beyond[2], 10 / 400, '> 96');
  assert.equal(d.max, 97);
});

test('a sliver of a tile at the frame edge cannot be the worst tile', () => {
  // 70 px wide: two whole tiles and a 6 px strip. The strip differs by 255 everywhere.
  const a = solid(70, TILE, 50), b = rect(a, 64, 0, 6, TILE, 255);
  const d = comparePictures(a, b);
  assert.equal(d.worstTile, 0);
  assert.equal(d.max, 205);
  // A frame smaller than one tile is still measured, as its one tile.
  close(comparePictures(solid(8, 8, 50), solid(8, 8, 60)).worstTile, 10, 'single partial tile');
});

/** A small deterministic generator (mulberry32), so the random pictures are the same in every run. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A picture with a dark background and lit blobs, and another that differs from it by up to `spread` per channel. */
function randomPair(width: number, height: number, seed: number, spread: number): [Picture, Picture] {
  const next = random(seed);
  const a = new Uint8Array(width * height * 3), b = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const lit = next() < 0.6;
    for (let k = 0; k < 3; k++) {
      const v = lit ? 20 + Math.floor(next() * 200) : Math.floor(next() * 10);
      a[i * 3 + k] = v;
      b[i * 3 + k] = Math.max(0, Math.min(255, v + Math.round((next() * 2 - 1) * spread)));
    }
  }
  return [{ width, height, rgb: a }, { width, height, rgb: b }];
}

test('the tile sums add up to the whole-frame sums, tile by tile', () => {
  // 70 × 50: tiles 32 + 32 + 6 across and 32 + 18 down.
  const [a, b] = randomPair(70, 50, 7, 40);
  const d = comparePictures(a, b);
  const t = d.tiles;
  assert.deepEqual([t.width, t.height, t.columns, t.rows, t.sum.length], [70, 50, 3, 2, 6]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((i) => tilePixels(t, i)), [1024, 1024, 192, 576, 576, 108]);
  // The 6-pixel column is a sliver; 32 × 18 is more than half a tile and counts.
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((i) => isLocalTile(t, i)), [true, true, false, true, true, false]);
  assert.deepEqual(tileCorner(t, 4), [32, 32]);
  // By hand, tile 4 (x 32–63, y 32–49).
  let sum = 0, coveredSum = 0, covered = 0;
  for (let y = 32; y < 50; y++) for (let x = 32; x < 64; x++) {
    const o = (y * 70 + x) * 3;
    const s = Math.abs(a.rgb[o] - b.rgb[o]) + Math.abs(a.rgb[o + 1] - b.rgb[o + 1]) + Math.abs(a.rgb[o + 2] - b.rgb[o + 2]);
    const lit = (p: Picture): boolean => 0.2126 * p.rgb[o] + 0.7152 * p.rgb[o + 1] + 0.0722 * p.rgb[o + 2] > LIT_LUMA;
    sum += s;
    if (lit(a) || lit(b)) { coveredSum += s; covered++; }
  }
  assert.deepEqual([t.sum[4], t.coveredSum[4], t.covered[4]], [sum, coveredSum, covered]);
  close(tileScore(t, 4), sum / (576 * 3), 'tile score');
  close(t.covered.reduce((s, v) => s + v, 0), d.covered * 70 * 50, 'covered pixels', 1e-6);
});

test('regionDistance over every tile is exactly the covered mean and the worst tile, at any frame size', () => {
  for (const [w, h, spread, seed] of [[1280 / 8, 960 / 8, 30, 1], [70, 50, 60, 2], [100, 33, 5, 3], [8, 8, 90, 4], [97, 64, 120, 5]]) {
    const [a, b] = randomPair(w, h, seed, spread);
    const d = comparePictures(a, b);
    const r = regionDistance(d, () => true);
    assert.equal(r.mean, d.coveredMad, `${w}x${h} mean`);
    assert.equal(r.local, d.worstTile, `${w}x${h} local`);
    if (d.worstTile > 0) assert.deepEqual(r.at, d.worstTileAt, `${w}x${h} where`);
    assert.equal(r.covered, Math.round(d.covered * w * h), `${w}x${h} covered`);
  }
});

test('regionDistance over some tiles measures only their pixels and their tiles', () => {
  // Four tiles in a row, all lit; the second differs by 60 on one channel (score 20), the fourth by 9 on all three.
  let a = solid(128, 32, 100), b = solid(128, 32, 100);
  b = rect(b, 32, 0, 32, 32, 160, 100, 100);
  b = rect(b, 96, 0, 32, 32, 109);
  const d = comparePictures(a, b);
  const only = (...tiles: number[]) => (i: number): boolean => tiles.includes(i);
  assert.deepEqual(regionDistance(d, only(1)), { mean: 20, local: 20, at: [32, 0], covered: 1024 });
  assert.deepEqual(regionDistance(d, only(0, 2, 3)), { mean: 3, local: 9, at: [96, 0], covered: 3072 });
  assert.deepEqual(regionDistance(d, only()), { mean: 0, local: 0, at: null, covered: 0 });
  // Uncovered pixels count in a tile's score but not in the mean: a black tile whose blue differs by 150 (luminance 10.8, unlit).
  a = solid(64, 32, 0); b = rect(solid(64, 32, 0), 0, 0, 32, 32, 0, 0, 150);
  a = rect(a, 32, 0, 32, 32, 100); b = rect(b, 32, 0, 32, 32, 100);
  const dark = comparePictures(a, b);
  assert.deepEqual(regionDistance(dark, () => true), { mean: 0, local: 50, at: [0, 0], covered: 1024 });
});

test('pictures of different sizes are not compared', () => {
  assert.throws(() => comparePictures(solid(4, 4), solid(4, 5)), /differ in size: 4x4 and 4x5/);
  assert.throws(() => differenceImage(solid(4, 4), solid(5, 4)), /differ in size/);
});

test('differenceImage is the channel differences times the gain, clamped', () => {
  const a = solid(2, 1, 10, 20, 30), b: Picture = { width: 2, height: 1, rgb: Uint8Array.from([12, 20, 0, 10, 220, 30]) };
  const d = differenceImage(a, b);
  assert.deepEqual([d.width, d.height], [2, 1]);
  assert.deepEqual([...d.rgb], [2 * DIFFERENCE_GAIN, 0, 30 * DIFFERENCE_GAIN, 0, 255, 0]);
});

test('pictureStats gives mean luminance and the lit share', () => {
  const p = rect(solid(10, 10), 0, 0, 5, 10, 255);
  const s = pictureStats(p);
  close(s.meanLuma, 127.5, 'mean luminance', 1e-6);
  close(s.litFraction, 0.5, 'lit share');
  // Pure blue at full strength is lit (luminance 18.4); a dark grey under the threshold is not.
  close(pictureStats(solid(4, 4, 0, 0, 255)).litFraction, 1, 'blue');
  close(pictureStats(solid(4, 4, LIT_LUMA - 1)).litFraction, 0, 'dark grey');
});
