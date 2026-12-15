import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refraction, waves } from '../../examples/water-check/optics.ts';
import { W, H } from '../../examples/weather-check/shared.ts';

function red(x: number, y: number, w: number, h: number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(W * H * 4);
  for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
    pixels[(row * W + col) * 4] = 255;
  }
  return pixels;
}

test('refraction must shift the submerged tile up by the predicted amount', () => {
  const tile = red(200, 122, 40, 20);
  assert.ok(refraction(tile, red(200, 105, 40, 20)).pass);
  const elsewhere = tile.slice();
  elsewhere.fill(255, 0, W * 60 * 4);
  for (const broken of [
    tile, elsewhere, red(200, 139, 40, 20), red(200, 115, 40, 20), red(210, 105, 40, 20), red(215, 110, 10, 10),
  ]) assert.equal(refraction(tile, broken).pass, false);
});

test('waves must alter the reflected marker and keep moving above the noise of a flat mirror', () => {
  const flat = red(211, 84, 18, 16), first = red(205, 87, 18, 13), later = red(210, 90, 18, 13);
  assert.ok(waves(flat, flat, first, later).pass);
  assert.equal(waves(flat, flat, flat, flat).pass, false);
  assert.equal(waves(flat, flat, first, first).pass, false);
  assert.equal(waves(flat, first, first, later).pass, false);
  assert.equal(waves(flat, flat, first, red(0, 0, 18, 13)).pass, false);
  const direct = first.slice();
  direct.fill(255, 0, W * 60 * 4);
  assert.equal(waves(flat, flat, first, direct).pass, false);
});
