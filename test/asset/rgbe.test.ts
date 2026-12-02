import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRgbe } from '../../src/index.ts';

const hdr = (resolution: string, pixels: readonly number[], format = '32-bit_rle_rgbe'): Uint8Array => {
  const header = new TextEncoder().encode(`#?RADIANCE\r\nEXPOSURE=2\r\nFORMAT=${format}\r\n\r\n${resolution}\r\n`);
  const bytes = new Uint8Array(header.length + pixels.length);
  bytes.set(header);
  bytes.set(pixels, header.length);
  return bytes;
};

test('RGBE decodes linear HDR, black and top-down rows without applying exposure', () => {
  const raw = hdr('-Y 2 +X 2', [128, 64, 32, 132, 0, 0, 16, 129, 128, 255, 255, 0, 32, 64, 128, 128]);
  const wrapped = new Uint8Array(raw.length + 2);
  wrapped.set(raw, 1);
  const image = parseRgbe(wrapped.subarray(1, raw.length + 1));
  assert.equal(image.width, 2);
  assert.equal(image.height, 2);
  assert.deepEqual([...image.data], [8, 4, 2, 0, 0, 0.125, 0, 0, 0, 0.125, 0.25, 0.5]);
});

test('RGBE normalises both axis order and signs', () => {
  const image = parseRgbe(hdr('-X 2 +Y 3', [
    6, 0, 0, 136, 4, 0, 0, 136, 2, 0, 0, 136,
    5, 0, 0, 136, 3, 0, 0, 136, 1, 0, 0, 136,
  ]));
  assert.deepEqual([image.width, image.height], [2, 3]);
  assert.deepEqual([...image.data].filter((_, i) => i % 3 === 0), [1, 2, 3, 4, 5, 6]);
});

test('RGBE decodes channel packets and legacy multi-byte runs', () => {
  const rle = hdr('-Y 1 +X 8', [2, 2, 0, 8, 136, 128, 8, 0, 16, 32, 48, 64, 80, 96, 112, 136, 0, 136, 130]);
  const image = parseRgbe(rle);
  for (let x = 0; x < 8; x++) assert.deepEqual([...image.data.slice(x * 3, x * 3 + 3)], [2, x / 4, 0]);

  const old = hdr('-Y 1 +X 257', [128, 64, 32, 130, 1, 1, 1, 0, 1, 1, 1, 1]);
  const run = parseRgbe(old);
  assert.equal(run.data.length, 257 * 3);
  assert.deepEqual([...run.data], Array.from({ length: 257 }, () => [2, 1, 0.5]).flat());
});

test('RGBE rejects malformed formats, dimensions, and scanlines', () => {
  assert.throws(() => parseRgbe(hdr('-Y 1 +X 1', [], '32-bit_rle_xyze')), /unsupported format/);
  assert.throws(() => parseRgbe(hdr('-Y 5 +Y 10', [])), /invalid resolution/);
  assert.throws(() => parseRgbe(hdr('-Y 0 +X 7', [])), /64 Mi pixels/);
  assert.throws(() => parseRgbe(hdr('-Y 1 +X 8', [2, 2, 0, 7])), /scanline width/);
  assert.throws(() => parseRgbe(hdr('-Y 1 +X 8', [2, 2, 0, 8, 0])), /invalid channel packet/);
  assert.throws(() => parseRgbe(hdr('-Y 1 +X 8', [2, 2, 0, 8, 136])), /truncated channel packet/);
  assert.throws(() => parseRgbe(hdr('-Y 1 +X 2', [1, 1, 1, 2])), /invalid legacy run/);
  assert.throws(() => parseRgbe(hdr('-Y 1 +X 2', [128, 64, 32, 129, 1, 1, 1, 2])), /invalid legacy run/);
});
