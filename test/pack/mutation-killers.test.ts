// Tests for behaviour of meshopt.ts and inflate.ts that no other test in test/pack pins, from a review that ran 66
// one-line mutations of the two decoders: each mutation named in a test's title survived their own tests and is
// killed by that test. inflate and inflateRaw take the size their caller expects (codecs.ts); these give them room.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateRawSync, deflateSync } from 'node:zlib';
import { GlbError } from '../../src/pack/glb.ts';
import { decodeMeshopt } from '../../src/pack/meshopt.ts';
import { inflate, inflateRaw } from '../../src/pack/inflate.ts';
import { adler32 } from '../../src/pack/deflate-format.ts';

const fail = (m: string): never => { throw new GlbError(m); };
const triangles = (data: number[], count: number): number[] =>
  Array.from(new Uint32Array(decodeMeshopt({ extension: 'KHR_meshopt_compression', data: Uint8Array.from(data), count, byteStride: 4, mode: 'TRIANGLES', filter: undefined, viewByteLength: count * 4, viewByteStride: undefined }, fail).buffer));
const table = (patch: Record<number, number> = {}): number[] => Array.from({ length: 16 }, (_, i) => patch[i] ?? 0);

test('M06: a triangle stream of its greatest length (17 bytes a triangle) decodes', () => {
  // Code 0xff: the code byte, its zw byte from the stream, then three 5-byte varints (deltas 0, +1, +1).
  const v5 = (zigzag: number) => [0x80 | zigzag, 0x80, 0x80, 0x80, 0x00];
  assert.deepEqual(triangles([0xe1, 0xff, 0xff, ...v5(0), ...v5(2), ...v5(2), ...table()], 3), [0, 1, 2]);
});

test('M21: a triangle stream whose code table has a non-zero byte 14 is refused', () => {
  assert.deepEqual(triangles([0xe1, 0xf0, ...table()], 3), [0, 1, 2]);
  assert.throws(() => triangles([0xe1, 0xf0, ...table({ 14: 0x01 })], 3), /code table/);
});

test('M23: a triangle reading vertex FIFO entry 3 when the FIFO holds 3 is refused', () => {
  assert.throws(() => triangles([0xe1, 0xf0, 0x03, ...table()], 6), /vertex FIFO, which holds 3/);
});

test('M25: code 0x0c takes vertex FIFO entry 12', () => {
  // Five 0xf0 triangles push vertices 0..14; the sixth takes the newest edge (12, 14) and FIFO entry 12, vertex 2.
  const out = triangles([0xe1, 0xf0, 0xf0, 0xf0, 0xf0, 0xf0, 0x0c, ...table()], 18);
  assert.deepEqual(out.slice(15), [12, 14, 2]);
});

test('M28: code 0xfd takes its zw byte from code table entry 13, not from the stream', () => {
  assert.deepEqual(triangles([0xe1, 0xfd, ...table()], 3), [0, 1, 2]);
});

/** DEFLATE bits: `bits(v, n)` writes n bits least significant first; `code(c, n)` writes a Huffman code most significant first. */
function bitWriter() {
  const out: number[] = [];
  let acc = 0, count = 0;
  const bits = (v: number, n: number) => { for (let i = 0; i < n; i++) { acc |= ((v >> i) & 1) << count; if (++count === 8) { out.push(acc); acc = 0; count = 0; } } };
  const code = (c: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits((c >> i) & 1, 1); };
  const done = () => Uint8Array.from(count ? [...out, acc] : out);
  return { bits, code, done };
}
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
/**
 * A final dynamic block whose literal/length code has 'A' and end-of-block at one bit each, holding "A". `hdist` distance
 * lengths follow, written by `tail`; the code length code is symbol 18 → 0, `x` → 10, `y` → 11 (lengths 1, 2, 2).
 */
function dynamicBlock(hdist: number, x: number, y: number, tail: (w: ReturnType<typeof bitWriter>) => void): Uint8Array {
  const w = bitWriter();
  w.bits(1, 1); w.bits(2, 2); w.bits(0, 5); w.bits(hdist - 1, 5); w.bits(18 - 4, 4);
  const len: Record<number, number> = { 18: 1, [x]: 2, [y]: 2 };
  for (let i = 0; i < 18; i++) w.bits(len[ORDER[i]] ?? 0, 3);
  const sym = (s: number) => (s === 18 ? w.code(0, 1) : w.code(s === Math.min(x, y) ? 2 : 3, 2));
  sym(18); w.bits(65 - 11, 7);   // literals 0..64: length 0
  sym(1);                        // 'A': length 1
  sym(18); w.bits(138 - 11, 7);  // 66..203
  sym(18); w.bits(52 - 11, 7);   // 204..255
  sym(1);                        // end of block: length 1
  tail(w);
  w.code(0, 1); w.code(1, 1);    // 'A', end of block
  return w.done();
}

test('I03: a distance code of a single 2-bit code is refused, as Node\'s zlib refuses it', () => {
  const bytes = dynamicBlock(1, 1, 2, (w) => w.code(3, 2)); // distance code 0: length 2
  assert.throws(() => inflateRawSync(bytes));
  assert.throws(() => inflateRaw(bytes, 16), /code lengths leave part of the code undefined/);
  const control = dynamicBlock(1, 1, 2, (w) => w.code(2, 2)); // distance code 0: length 1, which RFC 1951 allows
  assert.deepEqual(Array.from(inflateRawSync(control)), [65]);
  assert.deepEqual(Array.from(inflateRaw(control, 16)), [65]);
});

test('I07: a code length repeat running one length past the block is refused, as Node\'s zlib refuses it', () => {
  // Two distance lengths remain; symbol 17 with 3 repeats writes three.
  const bytes = dynamicBlock(2, 1, 17, (w) => { w.code(3, 2); w.bits(0, 3); });
  assert.throws(() => inflateRawSync(bytes));
  assert.throws(() => inflateRaw(bytes, 16), /run past/);
  const control = dynamicBlock(3, 1, 17, (w) => { w.code(3, 2); w.bits(0, 3); });
  assert.deepEqual(Array.from(inflateRawSync(control)), [65]);
  assert.deepEqual(Array.from(inflateRaw(control, 16)), [65]);
});

test('I22: a zlib stream missing the last byte of its Adler-32 is refused even when that byte is 0x00', () => {
  let data: Uint8Array | null = null;
  for (let k = 0; data === null; k++) { const d = new TextEncoder().encode(`k${k}`); if ((adler32(d) & 0xff) === 0) data = d; }
  const z = new Uint8Array(deflateSync(data));
  assert.deepEqual(inflate(z, data.length), data);
  assert.throws(() => inflate(z.subarray(0, z.length - 1), data.length), /before its Adler-32/);
});
