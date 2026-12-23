import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { parseExr } from '../../src/asset/exr.ts';
import { EXR_FIXTURES } from './exr-fixtures.ts';

const fixture = (name: string): Uint8Array => new Uint8Array(Buffer.from(EXR_FIXTURES[name], 'base64'));

/** The formula the fixtures were written from; every value is exact in binary16. */
function value(x: number, y: number, c: number): number {
  if (x >= 0 && x < 9 && ((y % 5) + 5) % 5 === 0) return c + 1;
  const n = x * 7 + y * 13 + c * 101 + (((x * y) % 11) + 11) % 11;
  return (((n % 512) + 512) % 512) / 64;
}

async function expect(name: string, width: number, height: number, pixel: (x: number, y: number, c: number) => number): Promise<void> {
  const image = await parseExr(fixture(name));
  assert.equal(image.width, width, name);
  assert.equal(image.height, height, name);
  const want = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) want[(y * width + x) * 3 + c] = pixel(x, y, c);
  assert.deepEqual(image.data, want, name);
}

test('scanline files of the OpenEXR library in every supported compression', async () => {
  for (const compression of ['NONE', 'RLE', 'ZIPS', 'ZIP', 'PIZ']) await expect(`half${compression}`, 23, 35, value);
  await expect('floatZIP', 19, 18, value);
  await expect('floatPIZ', 19, 34, value);
  const uint = (x: number, y: number, c: number): number => Math.floor(value(x, y, c) * 64);
  await expect('uintPIZ', 17, 9, uint);
  await expect('uintRLE', 17, 9, uint);
});

test('PIZ with more than 2^14 distinct values uses the 16-bit wavelet', async () => {
  // The bit patterns y·200 + x + 6400·c + 1024 are all positive normal halves.
  const bits = (b: number): number => (1024 + (b % 1024)) * 2 ** (Math.floor(b / 1024) - 25);
  await expect('wide', 200, 40, (x, y, c) => bits(y * 200 + x + c * 6400 + 1024));
});

test('tiled files', async () => {
  for (const compression of ['NONE', 'ZIP', 'PIZ']) await expect(`tiled${compression}`, 37, 29, value);
});

test('the result is the display window: data outside it is cut, what the data leaves uncovered is black', async () => {
  // Data from (3, -2) to (15, 3) in a display window from (0, 0) to (11, 7).
  await expect('window', 12, 8, (x, y, c) => (x >= 3 && y <= 3 ? value(x, y, c) : 0));
});

test('channel subsets: other channels are skipped, a missing one is zero, Y is grey', async () => {
  // A, B, G (float), Z and a layered uint channel: no R.
  await expect('extra', 9, 5, (x, y, c) => (c === 0 ? 0 : value(x, y, c)));
  await expect('luminance', 21, 17, (x, y) => value(x, y, 0));
});

// A minimal writer of our own, for what the library cannot write: bad input.
function attribute(name: string, type: string, body: number[]): number[] {
  return [...Buffer.from(`${name}\0${type}\0`), ...int(body.length), ...body];
}
function int(v: number): number[] {
  return [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
}
interface Options {
  version?: number;
  compression?: number;
  channels?: string[];
  type?: number;
  window?: [number, number, number, number];
  chunks?: (start: number) => number[];
}
function exr({ version = 2, compression = 0, channels = ['B', 'G', 'R'], type = 1, window = [0, 0, 1, 0], chunks }: Options = {}): Uint8Array {
  const list = [...channels.flatMap(n => [...Buffer.from(`${n}\0`), ...int(type), ...int(0), ...int(1), ...int(1)]), 0];
  const box = window.flatMap(int);
  const header = [
    ...int(20000630), ...int(version), ...attribute('channels', 'chlist', list), ...attribute('compression', 'compression', [compression]),
    ...attribute('dataWindow', 'box2i', box), ...attribute('displayWindow', 'box2i', box), 0,
  ];
  return new Uint8Array([...header, ...(chunks?.(header.length) ?? [])]);
}
const halves = (...v: number[]): number[] => v.flatMap(h => [h & 255, h >> 8]);
/** One chunk for line 0 behind its offset table. */
const single = (data: number[]) => (start: number): number[] => [...int(start + 8), 0, 0, 0, 0, ...int(0), ...int(data.length), ...data];

test('negative and non-finite values become what an environment takes', async () => {
  // Two pixels, channels B, G, R: -1 and NaN, +Inf and 2^-24 (the smallest subnormal), 1 and -0.
  const image = await parseExr(exr({ chunks: single(halves(0xbc00, 0x7e00, 0x7c00, 0x0001, 0x3c00, 0x8000)) }));
  assert.deepEqual([...image.data], [1, 65504, 0, 0, 2 ** -24, 0]);
});

test('a ZIP chunk whose bytes node:zlib compressed, with the predictor undone', async () => {
  const width = 64;
  const raw = Buffer.from(halves(...Array.from({ length: width * 3 }, () => 0x3c00)));
  // The stored layout: even bytes, then odd bytes, each less the one before plus 128.
  const split = Buffer.concat([Buffer.from(raw.filter((_, i) => i % 2 === 0)), Buffer.from(raw.filter((_, i) => i % 2 === 1))]);
  const coded = split.map((v, i) => (i === 0 ? v : (v - split[i - 1] + 128) & 255));
  const image = await parseExr(exr({ compression: 3, window: [0, 0, width - 1, 0], chunks: single([...deflateSync(Buffer.from(coded))]) }));
  assert.ok(image.data.every(v => v === 1));
});

test('refusals name what is wrong', async () => {
  const bad = async (bytes: Uint8Array, message: RegExp): Promise<void> => { await assert.rejects(parseExr(bytes), message); };
  await bad(new Uint8Array(16), /magic number/);
  await bad(exr({ version: 0x1002 }), /multi-part/);
  await bad(exr({ version: 0x802 }), /deep/);
  await bad(exr({ version: 3 }), /version 3/);
  await bad(fixture('pxr24'), /PXR24 compression is not supported/);
  await bad(exr({ compression: 6 }), /B44 compression/);
  await bad(exr({ compression: 8 }), /DWAA compression/);
  await bad(exr({ compression: 9 }), /DWAB compression/);
  await bad(exr({ channels: ['Z'] }), /no R, G, B or Y channel \(has Z\)/);
  await bad(exr({ channels: ['BY', 'RY', 'Y'] }), /luminance-chroma/);
  await bad(exr({ type: 3 }), /unknown pixel type/);
  await bad(exr({ window: [0, 0, 100000, 100000] }), /64 Mi pixels/);
  await bad(exr({ window: [0, 0, -1, 0] }), /64 Mi pixels/);
  await bad(exr({ window: [0, 0, 1, 10_000_000] }), /offset table runs past/);
  await bad(exr(), /offset table runs past/);
  await bad(exr({ chunks: start => [...int(start + 800), 0, 0, 0, 0] }), /invalid offset/);
  await bad(exr({ chunks: single([0, 0]) }), /holds 2 bytes, expected 12/);
  await bad(exr({ compression: 1, chunks: single([127, 0]) }), /RLE data does not fit/);
  await bad(exr({ compression: 1, chunks: single([1, 0]) }), /RLE data gives 2 bytes/);
  await bad(exr({ compression: 3, chunks: single([1, 2, 3]) }), /zlib data/);
  await bad(exr({ compression: 4, chunks: single([0, 0]) }), /PIZ chunk is too short/);
});

test('a truncated or damaged file fails with an EXR message, never another error', async () => {
  for (const name of ['halfPIZ', 'halfZIP', 'halfRLE', 'tiledPIZ', 'window']) {
    const whole = fixture(name);
    for (let length = 0; length < whole.length; length += 37) {
      await assert.rejects(parseExr(whole.subarray(0, length)), /EXR/, `${name} cut at ${length}`);
    }
    // Every seventh byte flipped: the image decodes or is refused, and nothing reads out of bounds.
    for (let i = 8; i < whole.length; i += 7) {
      const damaged = whole.slice();
      damaged[i] ^= 0xff;
      try {
        await parseExr(damaged);
      } catch (error) {
        assert.match(String(error), /EXR/, `${name} damaged at ${i}`);
      }
    }
  }
});

/** One G channel of half floats, stored: a data window of one pixel in a display window of `width` by `height`. */
function cropped(width: number, height: number): Uint8Array {
  const list = [...Buffer.from('G\0'), ...int(1), ...int(0), ...int(1), ...int(1), 0];
  const header = [
    ...int(20000630), ...int(2), ...attribute('channels', 'chlist', list), ...attribute('compression', 'compression', [0]),
    ...attribute('dataWindow', 'box2i', [0, 0, 0, 0].flatMap(int)),
    ...attribute('displayWindow', 'box2i', [0, 0, width - 1, height - 1].flatMap(int)), 0,
  ];
  return new Uint8Array([...header, ...single(halves(0x3c00))(header.length)]);
}

test('a display window far larger than the file can account for is refused before it is allocated', async () => {
  // 172 bytes asking for 64 Mi pixels, 768 MiB of floats.
  await assert.rejects(parseExr(cropped(8192, 8192)), /EngineError.*EXR: the file is too short for its display window/);
  await assert.rejects(parseExr(cropped(4096, 3072)), /too short for its display window/);
});

test('a small data window in a large display window still loads', async () => {
  // Up to 8 Mi pixels are taken from any file: a 4096 x 2048 environment or a 4K frame.
  for (const [width, height] of [[1920, 1080], [4096, 2048]]) {
    const file = cropped(width, height);
    assert.ok(file.length < 200);
    const image = await parseExr(file);
    assert.deepEqual([image.width, image.height, image.data[1], image.data[3 * width * height - 2]], [width, height, 1, 0]);
  }
});
