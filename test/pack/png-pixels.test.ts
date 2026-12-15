// PNG decoding for the packer's compressed texture variants (src/pack/png-pixels.ts): every colour type and bit
// depth, the five row filters, Adam7, tRNS, and the files it refuses. PNGs come from test/pack/png-encode.ts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { inflate } from '../../src/pack/inflate.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { mulberry32 } from './fixtures.ts';
import { encodeTestPng, type TestPng } from './png-encode.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

/** Decodes `png` and compares every texel with `expect(x, y)`. */
function check(spec: TestPng, expect: (x: number, y: number) => number[]): void {
  const { width, height, rgba } = decodePngPixels(encodeTestPng(spec), nodeCodecs.inflate);
  assert.deepEqual([width, height], [spec.width, spec.height]);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      assert.deepEqual([...rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)], expect(x, y), `type ${spec.type} depth ${spec.depth} texel ${x}, ${y}`);
    }
  }
}

const v8 = (x: number, y: number, c: number): number => (x * 37 + y * 101 + c * 59) & 255;

test('8-bit RGBA and RGB through all five row filters, in a single pass and interlaced', () => {
  for (const interlace of [false, true]) {
    check({ width: 13, height: 9, type: 6, depth: 8, interlace, pixel: (x, y) => [0, 1, 2, 3].map((c) => v8(x, y, c)) }, (x, y) => [0, 1, 2, 3].map((c) => v8(x, y, c)));
    check({ width: 13, height: 9, type: 2, depth: 8, interlace, pixel: (x, y) => [0, 1, 2].map((c) => v8(x, y, c)) }, (x, y) => [v8(x, y, 0), v8(x, y, 1), v8(x, y, 2), 255]);
  }
});

test('the Paeth filter breaks its ties as the specification orders them: left, then above, then above-left', () => {
  // Values 0..3 at random make many rows where two predictors are equally near.
  const rand = mulberry32(11), values = Array.from({ length: 24 * 16 }, () => Math.floor(rand() * 4) * 60);
  check({ width: 24, height: 16, type: 0, depth: 8, filter: () => 4, pixel: (x, y) => [values[y * 24 + x]] }, (x, y) => {
    const v = values[y * 24 + x];
    return [v, v, v, 255];
  });
});

test('an RGB tRNS key makes only its exact colour transparent, all three channels compared', () => {
  // Texels share R and G with the key and differ in B, or share G and B and differ in R.
  const px = (x: number, y: number): number[] => [x === 3 ? 90 : 10, 20, x * y];
  check({ width: 5, height: 4, type: 2, depth: 8, trns: [0, 10, 0, 20, 0, 0], pixel: px }, (x, y) => [...px(x, y), x !== 3 && x * y === 0 ? 0 : 255]);
});

test('16-bit samples scale to 8 bits rounded, and an RGB tRNS key makes its colour transparent', () => {
  const s16 = (x: number, y: number, c: number): number => (x * 4099 + y * 30011 + c * 12345) & 65535;
  const to8 = (v: number): number => Math.round((v * 255) / 65535);
  check({ width: 7, height: 5, type: 6, depth: 16, pixel: (x, y) => [0, 1, 2, 3].map((c) => s16(x, y, c)) }, (x, y) => [0, 1, 2, 3].map((c) => to8(s16(x, y, c))));
  const key = [s16(3, 2, 0), s16(3, 2, 1), s16(3, 2, 2)];
  check(
    { width: 7, height: 5, type: 2, depth: 16, interlace: true, trns: key.flatMap((v) => [v >> 8, v & 255]), pixel: (x, y) => [0, 1, 2].map((c) => s16(x, y, c)) },
    (x, y) => [...[0, 1, 2].map((c) => to8(s16(x, y, c))), x === 3 && y === 2 ? 0 : 255],
  );
  check({ width: 3, height: 2, type: 4, depth: 16, pixel: (x, y) => [s16(x, y, 0), s16(x, y, 1)] }, (x, y) => [to8(s16(x, y, 0)), to8(s16(x, y, 0)), to8(s16(x, y, 0)), to8(s16(x, y, 1))]);
});

test('grey at 1, 2, 4, 8 and 16 bits spreads over 0..255, its tRNS value transparent', () => {
  for (const depth of [1, 2, 4, 8, 16] as const) {
    const max = 2 ** depth - 1, g = (x: number, y: number): number => ((x + y * 3) * (depth === 16 ? 4099 : 1)) % (max + 1);
    // The tRNS value is a 16-bit sample whatever the depth; texel (2, 1)'s value is transparent wherever it appears.
    const key = g(2, 1);
    // Width 11 leaves part of the last byte of each low-depth row unused.
    check(
      { width: 11, height: 4, type: 0, depth, trns: [key >> 8, key & 255], pixel: (x, y) => [g(x, y)] },
      (x, y) => { const v = Math.round((g(x, y) * 255) / max); return [v, v, v, g(x, y) === key ? 0 : 255]; },
    );
  }
  check({ width: 5, height: 3, type: 4, depth: 8, interlace: true, pixel: (x, y) => [v8(x, y, 0), v8(x, y, 1)] }, (x, y) => [v8(x, y, 0), v8(x, y, 0), v8(x, y, 0), v8(x, y, 1)]);
});

test('palette images at 1, 2, 4 and 8 bits read PLTE, with tRNS alpha for the entries it lists', () => {
  for (const depth of [1, 2, 4, 8] as const) {
    const n = Math.min(1 << depth, 20), palette: number[] = [];
    for (let i = 0; i < n; i++) palette.push(i * 11, 255 - i * 7, (i * 53) & 255);
    const index = (x: number, y: number): number => (x * 3 + y) % n;
    // Alpha for the first two entries only: the others are opaque.
    check(
      { width: 10, height: 6, type: 3, depth, interlace: depth === 4, palette, trns: [17, 200], pixel: (x, y) => [index(x, y)] },
      (x, y) => { const i = index(x, y); return [palette[i * 3], palette[i * 3 + 1], palette[i * 3 + 2], i === 0 ? 17 : i === 1 ? 200 : 255]; },
    );
  }
});

test('Adam7 images smaller than its 8 × 8 tile, where some passes are empty', () => {
  for (const [w, h] of [[1, 1], [2, 1], [3, 2], [1, 5], [5, 1]]) {
    check({ width: w, height: h, type: 6, depth: 8, interlace: true, pixel: (x, y) => [0, 1, 2, 3].map((c) => v8(x, y, c)) }, (x, y) => [0, 1, 2, 3].map((c) => v8(x, y, c)));
  }
});

test('a file it cannot read is an Error that says why', () => {
  const ok = encodeTestPng({ width: 4, height: 4, type: 6, depth: 8, pixel: () => [1, 2, 3, 4] });
  assert.throws(() => decodePngPixels(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), nodeCodecs.inflate), /^GlbError: png: not a PNG file \(bad signature\)$/);
  assert.throws(() => decodePngPixels(ok.subarray(0, 40), nodeCodecs.inflate), /png: chunk IDAT runs past the end of the file|png: the file ends before its IEND chunk/);
  assert.throws(
    () => decodePngPixels(encodeTestPng({ width: 4, height: 1, type: 3, depth: 8, palette: [1, 2, 3, 4, 5, 6], pixel: (x) => [x] }), nodeCodecs.inflate),
    /png: palette index 2 past its 2 entries/,
  );
  assert.throws(() => decodePngPixels(encodeTestPng({ width: 4, height: 1, type: 3, depth: 8, pixel: () => [0] }), nodeCodecs.inflate), /png: a palette image without a PLTE chunk/);
  assert.throws(() => decodePngPixels(encodeTestPng({ width: 4, height: 1, type: 6, depth: 8, pixel: () => [1, 2, 3, 4], filter: () => 7 }), nodeCodecs.inflate), /png: unknown row filter 7/);
  // A colour type and depth the format does not allow.
  const bad = encodeTestPng({ width: 4, height: 1, type: 2, depth: 8, pixel: () => [1, 2, 3] });
  bad[24] = 4;
  assert.throws(() => decodePngPixels(bad, nodeCodecs.inflate), /png: bit depth 4 is not allowed for colour type 2/);
});

test('the header is checked before the image data: IHDR first, once and 13 bytes, and an image the packer decodes', () => {
  const ok = encodeTestPng({ width: 4, height: 4, type: 6, depth: 8, pixel: () => [1, 2, 3, 4] });
  // The chunks after the signature, as written: IHDR (25 bytes with length, name and CRC), then the rest.
  const ihdr = ok.subarray(8, 33), rest = ok.subarray(33);
  const join = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]));
  const text = Uint8Array.of(0, 0, 0, 1, 0x74, 0x45, 0x58, 0x74, 0x61, 0, 0, 0, 0);
  const refuses = (png: Uint8Array, message: RegExp): void => { assert.throws(() => decodePngPixels(png, nodeCodecs.inflate), message); };
  refuses(join(ok.subarray(0, 8), text, ihdr, rest), /^GlbError: png: its first chunk is tEXt, not IHDR$/);
  refuses(join(ok.subarray(0, 8), ihdr, ihdr, rest), /^GlbError: png: a second IHDR chunk$/);
  const long = join(ok.subarray(0, 8), Uint8Array.of(0, 0, 0, 14), ihdr.subarray(4, 21), Uint8Array.of(0), ihdr.subarray(21), rest);
  refuses(long, /^GlbError: png: its IHDR chunk holds 14 bytes, not 13$/);
  const sized = (width: number, height: number): Uint8Array => {
    const png = ok.slice(), dv = new DataView(png.buffer);
    dv.setUint32(16, width); dv.setUint32(20, height);
    return png;
  };
  refuses(sized(16_385, 4), /^GlbError: png: 16385 × 4 is larger than the packer decodes \(16384 texels on a side, 67108864 in all\)$/);
  refuses(sized(16_384, 4_097), /^GlbError: png: 16384 × 4097 is larger than the packer decodes/);
  // The largest it decodes passes the header and fails only on its image data.
  refuses(sized(16_384, 4_096), /png: its image data/);
});

/** A 4 × 4 RGBA8 PNG whose IDAT holds `idat`; its header gives 4 rows of 1 + 16 bytes. */
function rgba4x4(idat: Uint8Array): Uint8Array {
  const chunk = (name: string, data: Uint8Array): number[] => {
    const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return [...out];
  };
  const ihdr = Uint8Array.of(0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0);
  return Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk('IHDR', ihdr), ...chunk('IDAT', idat), ...chunk('IEND', new Uint8Array(0))]);
}

test('image data must inflate to exactly the rows its header gives: more or fewer bytes are refused, by either inflate', () => {
  const rows = (n: number): Uint8Array => rgba4x4(new Uint8Array(deflateSync(new Uint8Array(n))));
  for (const [name, codec] of [['the packer\'s inflate', inflate], ['Node\'s', nodeCodecs.inflate]] as const) {
    assert.deepEqual(decodePngPixels(rows(68), codec).rgba, new Uint8Array(64), name);
    assert.throws(() => decodePngPixels(rows(69), codec),
      /^GlbError: png: its image data \(\d+ bytes\) for 4 × 4 texels does not inflate to the 68 bytes they take \(.+\)$/, name);
    assert.throws(() => decodePngPixels(rows(1 << 20), codec), /does not inflate to the 68 bytes they take/, name);
    assert.throws(() => decodePngPixels(rows(67), codec), /^GlbError: png: its image data \(\d+ bytes\) for 4 × 4 texels inflates to 67 bytes; they take 68$/, name);
  }
  // An inflate that ignores the limit is still held to the header's size.
  const careless = (bytes: Uint8Array): Uint8Array => nodeCodecs.inflate(bytes, 1 << 20);
  assert.throws(() => decodePngPixels(rows(100), careless), /inflates to 100 bytes; they take 68$/);
});
