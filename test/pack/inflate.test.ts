// The packer's own inflate (src/pack/inflate.ts) against Node's zlib: random, structured and PNG data through every
// block type, the zlib wrapper, and malformed input of every kind, which must end in the packer's error (GlbError)
// without looping or reading out of bounds. Malformed streams are written bit by bit here, from RFC 1951 and RFC 1950.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { GlbError } from '../../src/pack/glb.ts';
import { inflate, inflateRaw, MAX_INFLATED_BYTES } from '../../src/pack/inflate.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { leafSheet } from '../../bench/gen/compressed-pack.ts';
import { mulberry32 } from './fixtures.ts';
import { encodeTestPng } from './png-encode.ts';

/** The bits of a DEFLATE stream: fixed-width fields least significant bit first, Huffman codes most significant first. */
class Bits {
  readonly bytes: number[] = [];
  private acc = 0;
  private n = 0;

  put(value: number, width: number): this {
    for (let i = 0; i < width; i++) {
      this.acc |= ((value >> i) & 1) << this.n;
      if (++this.n === 8) { this.bytes.push(this.acc); this.acc = 0; this.n = 0; }
    }
    return this;
  }

  code(code: number, length: number): this {
    for (let i = length - 1; i >= 0; i--) this.put((code >> i) & 1, 1);
    return this;
  }

  align(): this {
    if (this.n > 0) { this.bytes.push(this.acc); this.acc = 0; this.n = 0; }
    return this;
  }

  done(): Uint8Array {
    return Uint8Array.from(this.align().bytes);
  }
}

/** The fixed literal/length code of `symbol` (RFC 1951 § 3.2.6). */
function fixedCode(b: Bits, symbol: number): Bits {
  if (symbol < 144) return b.code(0x30 + symbol, 8);
  if (symbol < 256) return b.code(0x190 + symbol - 144, 9);
  if (symbol < 280) return b.code(symbol - 256, 7);
  return b.code(0xc0 + symbol - 280, 8);
}

/**
 * A dynamic block header (BFINAL 1): `codeLengths` gives the code length code's lengths by symbol, `lengths` the
 * code length symbols to write, each with its extra bits.
 */
function dynamicHeader(nLiterals: number, nDistances: number, codeLengths: Record<number, number>, lengths: [number, number?][]): Bits {
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const b = new Bits().put(1, 1).put(2, 2).put(nLiterals - 257, 5).put(nDistances - 1, 5).put(19 - 4, 4);
  for (const s of order) b.put(codeLengths[s] ?? 0, 3);
  // Canonical codes of the code length code (RFC 1951 § 3.2.2).
  const symbols = Object.keys(codeLengths).map(Number).sort((x, y) => codeLengths[x] - codeLengths[y] || x - y);
  const codes: Record<number, number> = {};
  let code = 0, prev = 0;
  for (const s of symbols) {
    code <<= codeLengths[s] - prev;
    prev = codeLengths[s];
    codes[s] = code++;
  }
  for (const [s, extra] of lengths) {
    b.code(codes[s], codeLengths[s]);
    if (s === 16) b.put(extra!, 2); else if (s === 17) b.put(extra!, 3); else if (s === 18) b.put(extra!, 7);
  }
  return b;
}

const refuses = (bytes: Uint8Array, message: RegExp, what: string, raw = true): void => {
  assert.throws(() => (raw ? inflateRaw : inflate)(bytes, 1 << 16), (e: unknown) => e instanceof GlbError && message.test(e.message), what);
};

function datasets(): [string, Uint8Array][] {
  const rand = mulberry32(5);
  const random = new Uint8Array(70_000).map(() => Math.floor(rand() * 256));
  // Vertex-like floats: a slowly turning ring with repeats, as packs hold.
  const floats = new Float32Array(30_000);
  for (let i = 0; i < floats.length; i += 3) { const a = (i / 3) * 0.01; floats[i] = Math.cos(a); floats[i + 1] = Math.sin(a); floats[i + 2] = Math.round(a) * 0.5; }
  const text = new TextEncoder().encode('the packer reads PNG image data and zlib-supercompressed KTX2 levels; '.repeat(900));
  const leaf = new Uint8Array(encodePng({ width: 256, height: 256, rgba: leafSheet(256) }));
  return [['random', random], ['floats', new Uint8Array(floats.buffer)], ['text', text], ['PNG rows', new Uint8Array(zlib.inflateSync(idatOf(leaf)))]];
}

/** The zlib stream of a PNG file: its IDAT chunks' data in order. */
function idatOf(png: Uint8Array): Uint8Array {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength), parts: Uint8Array[] = [];
  for (let o = 8; o + 8 <= png.length; o += 12 + dv.getUint32(o)) {
    if (String.fromCharCode(...png.subarray(o + 4, o + 8)) === 'IDAT') parts.push(png.subarray(o + 8, o + 8 + dv.getUint32(o)));
  }
  return Uint8Array.from(parts.flatMap((p) => [...p]));
}

const blockType = (raw: Uint8Array): number => (raw[0] >> 1) & 3;

test('inflates what Node deflates: random, structured, text and PNG data, in stored, fixed and dynamic blocks', () => {
  const kinds = new Set<number>();
  const strategies: [string, zlib.ZlibOptions][] = [
    ['stored', { level: 0 }], ['fixed', { strategy: zlib.constants.Z_FIXED }], ['default', {}], ['level 9', { level: 9, memLevel: 9 }],
    ['level 1', { level: 1 }], ['Huffman only', { strategy: zlib.constants.Z_HUFFMAN_ONLY }], ['runs', { strategy: zlib.constants.Z_RLE }],
  ];
  for (const [name, data] of datasets()) {
    for (const [how, options] of strategies) {
      const raw = new Uint8Array(zlib.deflateRawSync(data, options)), wrapped = new Uint8Array(zlib.deflateSync(data, options));
      kinds.add(blockType(raw));
      if (how === 'stored') assert.equal(blockType(raw), 0, `${name}: level 0 stores`);
      // Random data is stored at every setting: a stored block is the smallest.
      if (how === 'fixed' && name !== 'random') assert.equal(blockType(raw), 1, `${name}: Z_FIXED uses the fixed codes`);
      assert.deepEqual(inflateRaw(raw, data.length), data, `${name}, ${how}, raw`);
      assert.deepEqual(inflate(wrapped, data.length), data, `${name}, ${how}, zlib`);
    }
  }
  assert.deepEqual([...kinds].sort(), [0, 1, 2], 'every block type was read');
});

test('decodes PNG files as with Node\'s inflate: generated textures and every colour type', () => {
  const pngs = [
    new Uint8Array(encodePng({ width: 256, height: 256, rgba: leafSheet(256) })),
    encodeTestPng({ width: 37, height: 21, type: 6, depth: 16, interlace: true, pixel: (x, y) => [x * 1000, y * 3000, (x * y) & 65535, 65535] }),
    encodeTestPng({ width: 40, height: 9, type: 3, depth: 4, palette: Array.from({ length: 48 }, (_, i) => i * 5), pixel: (x, y) => [(x + y) & 15] }),
    encodeTestPng({ width: 64, height: 64, type: 0, depth: 1, pixel: (x, y) => [(x ^ y) & 1] }),
  ];
  for (const png of pngs) assert.deepEqual(decodePngPixels(png, inflate), decodePngPixels(png, (b) => new Uint8Array(zlib.inflateSync(b))));
});

test('inflates empty and one-byte streams, and outputs far larger than their input', () => {
  for (const data of [new Uint8Array(0), new Uint8Array([42])]) {
    for (const level of [0, 6]) {
      assert.deepEqual(inflateRaw(new Uint8Array(zlib.deflateRawSync(data, { level })), data.length), data);
      assert.deepEqual(inflate(new Uint8Array(zlib.deflateSync(data, { level })), data.length), data);
    }
  }
  // Stored blocks hold at most 65,535 bytes: three of them.
  const big = new Uint8Array(150_000).map((_, i) => (i * 7919) & 255);
  const stored = new Uint8Array(zlib.deflateRawSync(big, { level: 0 }));
  assert.ok(stored.length > big.length + 10, 'several stored blocks');
  assert.deepEqual(inflateRaw(stored, big.length), big);
  // 4 MiB of zeros from about 4 KiB: the output grows many times over.
  const zeros = new Uint8Array(4 << 20);
  assert.deepEqual(inflate(new Uint8Array(zlib.deflateSync(zeros, { level: 9 })), zeros.length), zeros);
  // Bytes after the stream are not part of it.
  const tail = new Uint8Array([...zlib.deflateSync(big.subarray(0, 100)), 1, 2, 3]);
  assert.deepEqual(inflate(tail, 100), big.subarray(0, 100));
});

test('inflates into the size its caller expects and no further: one buffer of that size, returned without a copy', () => {
  const data = new Uint8Array(70_000).map((_, i) => (i * 31) & 255 ^ (i >> 9));
  for (const [how, options] of [['stored', { level: 0 }], ['fixed', { strategy: zlib.constants.Z_FIXED }], ['dynamic', { level: 9 }]] as const) {
    const wrapped = new Uint8Array(zlib.deflateSync(data, options)), raw = new Uint8Array(zlib.deflateRawSync(data, options));
    // Exactly the size: the buffer allocated for it, whole.
    const exact = inflate(wrapped, data.length);
    assert.deepEqual(exact, data, how);
    assert.equal(exact.buffer.byteLength, data.length, `${how}: one buffer of the expected size`);
    // More room than it needs: a view of that buffer, still without a copy.
    const roomy = inflateRaw(raw, data.length + 1000);
    assert.deepEqual(roomy, data, how);
    assert.equal(roomy.buffer.byteLength, data.length + 1000, `${how}: a view of the buffer`);
    // One byte less than it gives: refused, by our error and with the size.
    for (const run of [() => inflate(wrapped, data.length - 1), () => inflateRaw(raw, data.length - 1), () => inflateRaw(raw, 0)]) {
      assert.throws(run, (e: unknown) => e instanceof GlbError && /^inflate: the data inflates to more than the \d+ bytes expected$/.test(e.message), how);
    }
  }
  for (const limit of [-1, 1.5, Number.NaN, MAX_INFLATED_BYTES + 1]) {
    assert.throws(() => inflate(new Uint8Array(zlib.deflateSync(data)), limit),
      new RegExp(`^GlbError: inflate: a limit of ${limit} bytes, not a whole number from 0 to ${MAX_INFLATED_BYTES}$`), String(limit));
  }
});

test('refuses malformed blocks with the packer\'s error, naming what is wrong', () => {
  refuses(new Bits().put(1, 1).put(3, 2).done(), /^inflate: block type 3, which the format reserves$/, 'BTYPE 3');
  refuses(Uint8Array.from([...new Bits().put(1, 1).put(0, 2).done(), 5, 0, 0, 0, 1, 2, 3, 4, 5]),
    /^inflate: a stored block's length 5 does not match its complement 0$/, 'LEN and NLEN');
  refuses(Uint8Array.from([...new Bits().put(1, 1).put(0, 2).done(), 10, 0, 0xf5, 0xff, 1, 2, 3]),
    /^inflate: a stored block of 10 bytes runs past the end of the data$/, 'a short stored block');
  for (const symbol of [286, 287]) {
    refuses(fixedCode(new Bits().put(1, 1).put(1, 2), symbol).done(), new RegExp(`^inflate: literal/length symbol ${symbol}, which the format reserves$`), `symbol ${symbol}`);
  }
  for (const symbol of [30, 31]) {
    // A literal, then a match of three at distance code 30 or 31.
    const b = fixedCode(fixedCode(new Bits().put(1, 1).put(1, 2), 65), 257).code(symbol, 5);
    refuses(b.done(), new RegExp(`^inflate: distance symbol ${symbol}, which the format reserves$`), `distance code ${symbol}`);
  }
  refuses(fixedCode(new Bits().put(1, 1).put(1, 2), 257).code(0, 5).done(), /^inflate: distance 1 reaches before the start of the data \(0 bytes out\)$/, 'a match first');
  refuses(fixedCode(fixedCode(new Bits().put(1, 1).put(1, 2), 65), 257).code(1, 5).done(), /^inflate: distance 2 reaches before the start of the data \(1 bytes out\)$/, 'too far back');
  // A non-final block, then nothing.
  refuses(fixedCode(new Bits().put(0, 1).put(1, 2), 256).done(), /^inflate: the data ends (before its last block|in the header of a stored block)$/, 'no final block');
  refuses(new Uint8Array(0), /^inflate: the data ends in the header of a stored block$/, 'nothing at all');
});

test('refuses malformed code definitions of a dynamic block', () => {
  const zeros = (n: number): [number, number][] => {
    const out: [number, number][] = [];
    while (n >= 11) { const r = Math.min(n, 138); out.push([18, r - 11]); n -= r; }
    if (n >= 3) { out.push([17, n - 3]); n = 0; }
    for (; n > 0; n--) out.push([0, 0]);
    return out;
  };
  // A code length code of four 2-bit codes, for lengths 0, 1 and 2 and long runs of zeros.
  const four = { 0: 2, 1: 2, 2: 2, 18: 2 };
  const header = (lengths: [number, number?][]): Uint8Array => dynamicHeader(257, 1, four, lengths).done();
  refuses(new Bits().put(1, 1).put(2, 2).put(30, 5).put(0, 5).put(15, 4).done(), /^inflate: a block defines 287 literal\/length codes, more than 286$/, 'HLIT');
  refuses(new Bits().put(1, 1).put(2, 2).put(0, 5).put(30, 5).put(15, 4).done(), /^inflate: a block defines 31 distance codes, more than 30$/, 'HDIST');
  refuses(dynamicHeader(257, 1, { 0: 1, 1: 1, 2: 1 }, []).done(), /^inflate: the code length code lengths over-subscribe the code$/, 'code length code over-subscribed');
  refuses(dynamicHeader(257, 1, { 0: 2, 1: 2 }, []).done(), /^inflate: the code length code lengths leave part of the code undefined$/, 'code length code incomplete');
  refuses(dynamicHeader(257, 1, { 8: 1, 16: 1 }, [[16, 0]]).done(), /^inflate: a code length repeat with no length before it$/, 'repeat first');
  refuses(header([[18, 127], [18, 127]]), /^inflate: code length repeats run past the 258 lengths of the block$/, 'repeats past the end');
  refuses(header(zeros(258)), /^inflate: a block with no code for its end$/, 'no end code');
  // Literals 0, 1, 2 and the end code all of one bit.
  refuses(header([[1], [1], [1], ...zeros(253), [1], [0]]), /^inflate: the literal\/length code lengths over-subscribe the code$/, 'literal code over-subscribed');
  // Literal 0 and the end code of two bits: half the code space.
  refuses(header([[2], ...zeros(255), [2], [0]]), /^inflate: the literal\/length code lengths leave part of the code undefined$/, 'literal code incomplete');
  // A one-symbol literal/length code (the end code, one bit) is read; its other bit pattern is undefined.
  const endOnly = (bit: number): Uint8Array => { const b = dynamicHeader(257, 1, four, [...zeros(256), [1], [0]]); return b.put(bit, 1).done(); };
  assert.deepEqual(inflateRaw(endOnly(0), 0), new Uint8Array(0));
  refuses(endOnly(1), /^inflate: an undefined literal\/length code$/, 'the undefined half');
  // Codes for the end and for a match of three, and no distance code: a block of literals only, until a match comes.
  refuses(dynamicHeader(258, 1, four, [...zeros(256), [1], [1], [0]]).put(1, 1).done(), /^inflate: an undefined distance code$/, 'no distance code');
});

test('refuses zlib wrappers that do not check', () => {
  const good = new Uint8Array(zlib.deflateSync(new TextEncoder().encode('zorza '.repeat(40))));
  refuses(good.subarray(0, 1), /^inflate: the zlib stream ends in its header$/, 'one byte', false);
  refuses(Uint8Array.from([0x79, 0x9c, ...good.subarray(2)]), /^inflate: the zlib stream's compression method is 9, not 8 \(deflate\)$/, 'CM', false);
  refuses(Uint8Array.from([0x88, 0x1c, ...good.subarray(2)]), /^inflate: the zlib stream's window is 2\^16 bytes, more than 32 KiB$/, 'CINFO', false);
  refuses(Uint8Array.from([0x78, 0x9d, ...good.subarray(2)]), /^inflate: the zlib header fails its check bits$/, 'FCHECK', false);
  refuses(Uint8Array.from([0x78, 0xbb, 0, 0, 0, 1, ...good.subarray(2)]), /^inflate: the zlib stream needs a preset dictionary/, 'FDICT', false);
  const adler = good.slice();
  adler[adler.length - 1] ^= 1;
  refuses(adler, /^inflate: the zlib stream's Adler-32 is 0x[0-9a-f]{8}, its data's is 0x[0-9a-f]{8}$/, 'Adler-32', false);
  refuses(good.subarray(0, good.length - 4), /^inflate: the zlib stream ends before its Adler-32 checksum$/, 'no checksum', false);
});

test('every truncation of a stream is refused, within bounds and without looping', () => {
  const data = datasets()[2][1].subarray(0, 3000);
  for (const options of [{ level: 0 }, { strategy: zlib.constants.Z_FIXED }, { level: 9 }]) {
    const wrapped = new Uint8Array(zlib.deflateSync(data, options));
    for (let n = 0; n < wrapped.length; n++) {
      // A copy of exactly n bytes: a read past it would see undefined, not the rest of the stream.
      const cut = wrapped.slice(0, n);
      assert.throws(() => inflate(cut, data.length), GlbError, `${n} of ${wrapped.length} bytes`);
    }
    const raw = new Uint8Array(zlib.deflateRawSync(data, options));
    for (let n = 0; n < raw.length; n++) assert.throws(() => inflateRaw(raw.slice(0, n), data.length), GlbError, `raw: ${n} of ${raw.length} bytes`);
  }
});

test('damaged streams are refused with the packer\'s error exactly when Node refuses them, and read as Node reads them otherwise', () => {
  const rand = mulberry32(19);
  const data = new Uint8Array(3000).map((_, i) => (rand() < 0.7 ? 97 + (i % 13) : Math.floor(rand() * 256)));
  const sources = [{ level: 0 }, { level: 6 }, { strategy: zlib.constants.Z_FIXED }, { level: 1 }].map((o) => new Uint8Array(zlib.deflateSync(data, o)));
  let refused = 0;
  for (let trial = 0; trial < 4000; trial++) {
    const bytes = sources[trial % sources.length].slice();
    for (let f = 1 + Math.floor(rand() * 3); f > 0; f--) {
      const bit = Math.floor(rand() * bytes.length * 8);
      bytes[bit >> 3] ^= 1 << (bit & 7);
    }
    let node: Uint8Array | null = null, ours: Uint8Array | null = null;
    try { node = new Uint8Array(zlib.inflateSync(bytes)); } catch { /* refused */ }
    try { ours = inflate(bytes, 1 << 20); } catch (e) { assert.ok(e instanceof GlbError, String(e)); refused++; }
    assert.equal(ours === null, node === null, `trial ${trial}: ${ours === null ? 'only ours refused' : 'only Node refused'}`);
    if (ours !== null) assert.deepEqual(ours, node);
  }
  assert.ok(refused > 3500, `${refused} refused`);
});
