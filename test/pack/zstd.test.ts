// The packer's own Zstandard decompressor (src/pack/zstd.ts) against Node's zstd: random and structured data of many
// sizes and settings, every frame, block, literals and sequence-table kind (those Node does not write are built here
// bit by bit from RFC 8878), the content checksum, truncated and damaged input. Malformed input must end in the
// packer's error (GlbError) without looping or reading out of bounds.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { GlbError } from '../../src/pack/glb.ts';
import { MAX_ZSTD_BYTES, buildFseTable, xxh64Low, zstdDecompress } from '../../src/pack/zstd.ts';
import { mulberry32 } from './fixtures.ts';

const C = zlib.constants;
const nodeCompress = (data: Uint8Array, params: Record<number, number> = {}): Uint8Array => new Uint8Array(zlib.zstdCompressSync(data, { params }));
const refuses = (bytes: Uint8Array, message: RegExp, what: string, maxBytes = MAX_ZSTD_BYTES): void => {
  assert.throws(() => zstdDecompress(bytes, maxBytes), (e: unknown) => e instanceof GlbError && message.test(e.message), what);
};

// ---------------------------------------------------------------------------
// Writing frames by hand

/** A backward bit stream: items are listed in the order the decoder reads them; the writer puts them in reverse. */
class BackStream {
  private readonly items: [number, number][] = [];

  bits(value: number, n: number): this {
    this.items.push([value, n]);
    return this;
  }

  done(): Uint8Array {
    const out: number[] = [];
    let acc = 0, n = 0;
    const put = (v: number, w: number): void => {
      for (let i = 0; i < w; i++) {
        acc |= ((Math.floor(v / 2 ** i)) & 1) << n;
        if (++n === 8) { out.push(acc); acc = 0; n = 0; }
      }
    };
    for (let i = this.items.length - 1; i >= 0; i--) put(this.items[i][0], this.items[i][1]);
    put(1, 1);
    if (n > 0) out.push(acc);
    return Uint8Array.from(out);
  }
}

const cat = (...parts: (Uint8Array | number[])[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]));
const le = (v: number, n: number): number[] => Array.from({ length: n }, (_, i) => Math.floor(v / 256 ** i) & 255);

interface FrameOptions {
  /** Frame_Content_Size and the bytes it takes (1, 2, 4 or 8; 0 to leave it out). */
  contentSize?: number;
  sizeBytes?: 0 | 1 | 2 | 4 | 8;
  /** Window_Descriptor; absent with a single segment. */
  window?: number;
  single?: boolean;
  checksum?: number | 'auto';
  dictionary?: number;
}

/** A frame of the given blocks (each its header and content), with the header the options ask for. */
function frame(blocks: Uint8Array[], o: FrameOptions = {}, content?: Uint8Array): Uint8Array {
  const sizeBytes = o.sizeBytes ?? 0, single = o.single ?? false;
  const fcsFlag = sizeBytes === 8 ? 3 : sizeBytes === 4 ? 2 : sizeBytes === 2 ? 1 : 0;
  if (sizeBytes === 1 && !single) throw new Error('a one-byte content size needs a single segment');
  const didFlag = o.dictionary === undefined ? 0 : 3;
  const descriptor = (fcsFlag << 6) | (single ? 32 : 0) | (o.checksum !== undefined ? 4 : 0) | didFlag;
  const fcs = sizeBytes === 0 ? [] : le(sizeBytes === 2 ? (o.contentSize ?? 0) - 256 : o.contentSize ?? 0, sizeBytes);
  const header = [...le(0xfd2fb528, 4), descriptor, ...(single ? [] : [o.window ?? 0x50]), ...(didFlag ? le(o.dictionary!, 4) : []), ...fcs];
  const checksum = o.checksum === undefined ? [] : le(o.checksum === 'auto' ? xxh64Low(content!) : o.checksum, 4);
  return cat(header, ...blocks, checksum);
}

const blockHeader = (last: boolean, type: number, size: number): number[] => le((size << 3) | (type << 1) | (last ? 1 : 0), 3);
const rawBlock = (data: Uint8Array, last = true): Uint8Array => cat(blockHeader(last, 0, data.length), data);
const rleBlock = (byte: number, count: number, last = true): Uint8Array => cat(blockHeader(last, 1, count), [byte]);
const compressedBlock = (content: Uint8Array, last = true): Uint8Array => cat(blockHeader(last, 2, content.length), content);

/** A raw or RLE literals section header of `size` literals in its shortest form. */
function plainLiterals(type: 0 | 1, size: number): number[] {
  if (size < 32) return [type | (size << 3)];
  if (size < 4096) return [type | 4 | ((size & 15) << 4), size >> 4];
  return [type | 12 | ((size & 15) << 4), (size >> 4) & 255, size >> 12];
}

/** Canonical Huffman codes from weights (the last symbol's weight included), RFC 8878 § 4.2.1.3. */
function huffmanCodes(weights: number[]): { codes: number[]; lengths: number[]; maxBits: number } {
  const total = weights.reduce((n, w) => n + (w > 0 ? 2 ** (w - 1) : 0), 0), maxBits = Math.log2(total);
  const codes: number[] = [], lengths: number[] = [];
  let next = 0;
  for (let w = 1; w <= maxBits; w++) {
    weights.forEach((sw, s) => {
      if (sw !== w) return;
      lengths[s] = maxBits + 1 - w;
      codes[s] = next >> (w - 1);
      next += 2 ** (w - 1);
    });
  }
  return { codes, lengths, maxBits };
}

/** Huffman-coded literals with a direct (4-bit) weight description, in one or four streams. */
function huffmanLiterals(literals: Uint8Array, weights: number[], streams: 1 | 4): Uint8Array {
  const { codes, lengths } = huffmanCodes(weights);
  const stored = weights.slice(0, -1);
  const tree = [127 + stored.length, ...Array.from({ length: Math.ceil(stored.length / 2) }, (_, i) => (stored[i * 2] << 4) | (stored[i * 2 + 1] ?? 0))];
  const encode = (part: Uint8Array): Uint8Array => {
    const s = new BackStream();
    for (const b of part) s.bits(codes[b], lengths[b]);
    return s.done();
  };
  let body: Uint8Array;
  if (streams === 1) body = encode(literals);
  else {
    const per = (literals.length + 3) >> 2;
    const parts = [0, 1, 2, 3].map((k) => encode(literals.subarray(k * per, Math.min(literals.length, (k + 1) * per))));
    body = cat([...le(parts[0].length, 2), ...le(parts[1].length, 2), ...le(parts[2].length, 2)], ...parts);
  }
  const compressed = tree.length + body.length, regenerated = literals.length;
  assert.ok(compressed < 1024 && regenerated < 1024, 'a 3-byte literals header');
  const v = 2 | ((streams === 4 ? 1 : 0) << 2) | (regenerated << 4) | (compressed << 14);
  return cat(le(v, 3), tree, body);
}

/** Codes of a literals length, match length or offset value (§ 3.1.1.3.2.1.1): [code, extra bits, extra value]. */
function llCode(v: number): [number, number, number] {
  if (v < 16) return [v, 0, 0];
  const bases = [16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536];
  const bits = [1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
  let i = bases.length - 1;
  while (bases[i] > v) i--;
  return [16 + i, bits[i], v - bases[i]];
}
function mlCode(v: number): [number, number, number] {
  if (v < 35) return [v - 3, 0, 0];
  const bases = [35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027, 2051, 4099, 8195, 16387, 32771, 65539];
  const bits = [1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
  let i = bases.length - 1;
  while (bases[i] > v) i--;
  return [32 + i, bits[i], v - bases[i]];
}
function ofCode(offsetValue: number): [number, number, number] {
  const code = Math.floor(Math.log2(offsetValue));
  return [code, code, offsetValue - 2 ** code];
}

/**
 * The sequences of a block whose three tables are RLE (one symbol each, so no state bits), or repeated from the
 * previous block (`repeat`): every sequence must use the same three codes. Sequences are [literals length, offset
 * value, match length].
 */
function rleSequences(seqs: [number, number, number][], repeat = false): Uint8Array {
  const [ll0, of0, ml0] = [llCode(seqs[0][0])[0], ofCode(seqs[0][1])[0], mlCode(seqs[0][2])[0]];
  const s = new BackStream();
  for (const [ll, of, ml] of seqs) {
    const [lc, lb, lv] = llCode(ll), [oc, ob, ov] = ofCode(of), [mc, mb, mv] = mlCode(ml);
    assert.deepEqual([lc, oc, mc], [ll0, of0, ml0], 'one code per table');
    if (ob > 24) s.bits(Math.floor(ov / 2 ** 24), ob - 24).bits(ov % 2 ** 24, 24); else s.bits(ov, ob);
    s.bits(mv, mb).bits(lv, lb);
  }
  const n = seqs.length;
  const count = n < 128 ? [n] : n < 0x7f00 ? [128 + (n >> 8), n & 255] : [255, ...le(n - 0x7f00, 2)];
  const modes = repeat ? [0xfc] : [0x54, ll0, of0, ml0];
  return cat(count, modes, s.done());
}

// ---------------------------------------------------------------------------
// Frame inspection: which kinds of frame, block, literals and sequence table a stream holds

function kindsOf(b: Uint8Array, kinds: Set<string>): void {
  for (let at = 0; at < b.length;) {
    const magic = (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
    at += 4;
    if ((magic & 0xfffffff0) >>> 0 === 0x184d2a50) { kinds.add('skippable frame'); at += 4 + ((b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0); continue; }
    const d = b[at++], single = (d >> 5) & 1, fcs = d >> 6;
    kinds.add(single ? 'single segment' : 'window descriptor');
    kinds.add(`content size in ${fcs === 0 ? single : 1 << fcs} bytes`);
    if (d & 4) kinds.add('checksum');
    at += (single ? 0 : 1) + [0, 1, 2, 4][d & 3] + (fcs === 0 ? single : 1 << fcs);
    for (let last = 0; !last;) {
      const h = b[at] | (b[at + 1] << 8) | (b[at + 2] << 16), type = (h >> 1) & 3, size = h >>> 3;
      at += 3;
      last = h & 1;
      kinds.add(`${['raw', 'RLE', 'compressed'][type]} block`);
      if (type === 2) {
        const h0 = b[at], lt = h0 & 3, f = (h0 >> 2) & 3;
        kinds.add(`${['raw', 'RLE', 'Huffman', 'treeless'][lt]} literals`);
        let hb: number, skip: number;
        if (lt < 2) {
          hb = (f & 1) === 0 ? 1 : f === 1 ? 2 : 3;
          skip = lt === 1 ? 1 : hb === 1 ? h0 >> 3 : hb === 2 ? (h0 >> 4) + (b[at + 1] << 4) : (h0 >> 4) + (b[at + 1] << 4) + (b[at + 2] << 12);
        } else {
          hb = f < 2 ? 3 : f === 2 ? 4 : 5;
          let v = 0;
          for (let i = hb - 1; i >= 0; i--) v = v * 256 + b[at + i];
          skip = Math.floor(v / 16 / 2 ** (f < 2 ? 10 : f === 2 ? 14 : 18)) % 2 ** (f < 2 ? 10 : f === 2 ? 14 : 18);
          kinds.add(`${f === 0 ? 1 : 4} literal stream${f === 0 ? '' : 's'}`);
          if (lt === 2) kinds.add(b[at + hb] < 128 ? 'FSE-coded weights' : 'direct weights');
        }
        let p = at + hb + skip, n = b[p++];
        if (n === 255) { kinds.add('3-byte sequence count'); p += 2; } else if (n >= 128) { kinds.add('2-byte sequence count'); p++; }
        if (n === 0) kinds.add('no sequences');
        else {
          const m = b[p], names = ['predefined', 'RLE', 'FSE-coded', 'repeated'];
          kinds.add(`${names[m >> 6]} literals lengths`); kinds.add(`${names[(m >> 4) & 3]} offsets`); kinds.add(`${names[(m >> 2) & 3]} match lengths`);
        }
      }
      at += type === 1 ? 1 : size;
    }
    if (d & 4) at += 4;
  }
}

// ---------------------------------------------------------------------------
// Data

function datasets(): [string, Uint8Array][] {
  const rand = mulberry32(11);
  const out: [string, Uint8Array][] = [];
  const words = ['zorza', 'engine', 'pack', 'texture', 'basis', 'universal', 'block', 'level', 'mip', 'the', 'of', 'and'];
  for (const n of [0, 1, 5, 31, 32, 100, 1000, 4097, 70_000, 131_072, 131_073, 400_000]) {
    out.push([`random ${n}`, new Uint8Array(n).map(() => Math.floor(rand() * 256))]);
    out.push([`skewed ${n}`, new Uint8Array(n).map((_, i) => (rand() < 0.95 ? (i * 7) & 15 : Math.floor(rand() * 256)))]);
    out.push([`runs ${n}`, new Uint8Array(n).map((_, i) => 'abcdefgh'.charCodeAt((i >> 3) % 8))]);
  }
  // 16-byte blocks drawn from a few dozen, as UASTC levels are.
  const blocks = new Uint8Array(1 << 20);
  for (let i = 0; i < blocks.length; i += 16) { const k = Math.floor(rand() * 40); for (let j = 0; j < 16; j++) blocks[i + j] = (k * 31 + j * (k & 3)) & 255; }
  out.push(['texture blocks', blocks]);
  out.push(['short matches', new Uint8Array(600_000).map((_, i) => [1, 2, 3, 4, 5, 6, 7, 8][Math.floor(rand() * 8)] * ((i & 3) + 1))]);
  out.push(['words', new TextEncoder().encode(Array.from({ length: 120_000 }, () => words[Math.floor(rand() * words.length)]).join(' '))]);
  out.push(['zeros', new Uint8Array(3 << 20)]);
  return out;
}

const SETTINGS: [string, Record<number, number>][] = [
  ['level 1', { [C.ZSTD_c_compressionLevel]: 1 }],
  ['default', {}],
  ['level 9, 1 KiB window', { [C.ZSTD_c_compressionLevel]: 9, [C.ZSTD_c_windowLog]: 10 }],
  ['level 19', { [C.ZSTD_c_compressionLevel]: 19 }],
  ['level 22 with checksum', { [C.ZSTD_c_compressionLevel]: 22, [C.ZSTD_c_checksumFlag]: 1 }],
  ['fast -50', { [C.ZSTD_c_compressionLevel]: -50 }],
  ['no content size', { [C.ZSTD_c_compressionLevel]: 3, [C.ZSTD_c_contentSizeFlag]: 0 }],
  ['minimum match 3', { [C.ZSTD_c_strategy]: 1, [C.ZSTD_c_minMatch]: 3 }],
  ['long distance', { [C.ZSTD_c_enableLongDistanceMatching]: 1, [C.ZSTD_c_compressionLevel]: 5 }],
];

// ---------------------------------------------------------------------------

test('the predefined FSE tables are those of RFC 8878 appendix A', () => {
  // State by state: symbol, Number_Of_Bits, Base.
  const appendix: [number[], number, string][] = [
    [[4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1, -1, -1, -1, -1], 6,
      '0,4,0 0,4,16 1,5,32 3,5,0 4,5,0 6,5,0 7,5,0 9,5,0 10,5,0 12,5,0 14,6,0 16,5,0 18,5,0 19,5,0 21,5,0 22,5,0 24,5,0 25,5,32 26,5,0 27,6,0 29,6,0 31,6,0 0,4,32 1,4,0 2,5,0 4,5,32 5,5,0 7,5,32 8,5,0 10,5,32 11,5,0 13,6,0 16,5,32 17,5,0 19,5,32 20,5,0 22,5,32 23,5,0 25,4,0 25,4,16 26,5,32 28,6,0 30,6,0 0,4,48 1,4,16 2,5,32 3,5,32 5,5,32 6,5,32 8,5,32 9,5,32 11,5,32 12,5,32 15,6,0 17,5,32 18,5,32 20,5,32 21,5,32 23,5,32 24,5,32 35,6,0 34,6,0 33,6,0 32,6,0'],
    [[1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1], 6,
      '0,6,0 1,4,0 2,5,32 3,5,0 5,5,0 6,5,0 8,5,0 10,6,0 13,6,0 16,6,0 19,6,0 22,6,0 25,6,0 28,6,0 31,6,0 33,6,0 35,6,0 37,6,0 39,6,0 41,6,0 43,6,0 45,6,0 1,4,16 2,4,0 3,5,32 4,5,0 6,5,32 7,5,0 9,6,0 12,6,0 15,6,0 18,6,0 21,6,0 24,6,0 27,6,0 30,6,0 32,6,0 34,6,0 36,6,0 38,6,0 40,6,0 42,6,0 44,6,0 1,4,32 1,4,48 2,4,16 4,5,32 5,5,32 7,5,32 8,5,32 11,6,0 14,6,0 17,6,0 20,6,0 23,6,0 26,6,0 29,6,0 52,6,0 51,6,0 50,6,0 49,6,0 48,6,0 47,6,0 46,6,0'],
    [[1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1], 5,
      '0,5,0 6,4,0 9,5,0 15,5,0 21,5,0 3,5,0 7,4,0 12,5,0 18,5,0 23,5,0 5,5,0 8,4,0 14,5,0 20,5,0 2,5,0 7,4,16 11,5,0 17,5,0 22,5,0 4,5,0 8,4,16 13,5,0 19,5,0 1,5,0 6,4,16 10,5,0 16,5,0 28,5,0 27,5,0 26,5,0 25,5,0 24,5,0'],
  ];
  for (const [counts, log, expected] of appendix) {
    const t = buildFseTable(counts, counts.length, log);
    assert.equal(Array.from(t.symbol, (s, u) => `${s},${t.bits[u]},${t.base[u]}`).join(' '), expected);
  }
});

test('XXH64 gives the specification\'s values', () => {
  // XXH64 of '' is 0xEF46DB3751D8E999 and of 'abc' 0x44BC2CF5AD770999 (seed 0); a frame stores the low 32 bits.
  assert.equal(xxh64Low(new Uint8Array(0)), 0x51d8e999);
  assert.equal(xxh64Low(new TextEncoder().encode('abc')), 0xad770999);
  // Every length up to two stripes and beyond, against the checksum Node writes into a frame.
  const rand = mulberry32(3), data = new Uint8Array(200).map(() => Math.floor(rand() * 256));
  for (const n of [1, 3, 4, 7, 8, 9, 15, 16, 31, 32, 33, 63, 64, 65, 100, 200]) {
    const c = nodeCompress(data.subarray(0, n), { [C.ZSTD_c_checksumFlag]: 1 });
    const stored = (c[c.length - 4] | (c[c.length - 3] << 8) | (c[c.length - 2] << 16) | (c[c.length - 1] << 24)) >>> 0;
    assert.equal(xxh64Low(data.subarray(0, n)), stored, `${n} bytes`);
  }
});

test('decompresses what Node compresses: random and structured data of many sizes, at many settings', () => {
  const kinds = new Set<string>();
  for (const [name, data] of datasets()) {
    for (const [how, params] of SETTINGS) {
      if (data.length > 200_000 && how.startsWith('level 2')) continue;
      const c = nodeCompress(data, params);
      kindsOf(c, kinds);
      assert.deepEqual(zstdDecompress(c, data.length), data, `${name}, ${how}`);
    }
  }
  // A stream of unknown length, as Node's streaming compressor writes it.
  const words = datasets().find(([n]) => n === 'words')![1];
  const stream = zlib.createZstdCompress();
  const chunks: Buffer[] = [];
  stream.on('data', (d: Buffer) => chunks.push(d));
  stream.write(words.subarray(0, 50_000));
  stream.end(words.subarray(50_000));
  return new Promise<void>((resolve) => stream.on('end', () => {
    const c = new Uint8Array(Buffer.concat(chunks));
    kindsOf(c, kinds);
    assert.deepEqual(zstdDecompress(c, words.length), words, 'streamed');
    for (const kind of [
      'single segment', 'window descriptor', 'content size in 0 bytes', 'content size in 1 bytes', 'content size in 2 bytes', 'checksum',
      'raw block', 'RLE block', 'compressed block', 'raw literals', 'Huffman literals', 'treeless literals', '1 literal stream', '4 literal streams',
      'FSE-coded weights', 'no sequences', '2-byte sequence count',
      'predefined literals lengths', 'FSE-coded literals lengths', 'RLE literals lengths', 'repeated literals lengths',
      'predefined offsets', 'FSE-coded offsets', 'RLE offsets', 'repeated offsets',
      'predefined match lengths', 'FSE-coded match lengths', 'RLE match lengths', 'repeated match lengths',
    ]) assert.ok(kinds.has(kind), `Node wrote ${kind}`);
    resolve();
  }));
});

test('reads the kinds Node does not write, built from RFC 8878', () => {
  const kinds = new Set<string>();
  const check = (bytes: Uint8Array, expected: Uint8Array, what: string): void => {
    kindsOf(bytes, kinds);
    assert.deepEqual(zstdDecompress(bytes, expected.length), expected, what);
    // Node reads it the same way.
    assert.deepEqual(new Uint8Array(zlib.zstdDecompressSync(bytes)), expected, `${what}, by Node`);
  };
  const text = new TextEncoder().encode('zorza packs basis textures; ');
  // RLE literals and no sequences, raw and RLE blocks, a content size in 8 bytes and in 4.
  const rle = new Uint8Array(40).fill(0x5a);
  check(frame([compressedBlock(cat(plainLiterals(1, 40), [0x5a, 0]))], { single: true, sizeBytes: 8, contentSize: 40 }), rle, 'RLE literals');
  check(frame([rawBlock(text, false), rleBlock(7, 300)], { sizeBytes: 4, contentSize: text.length + 300 }), cat(text, new Uint8Array(300).fill(7)), 'raw and RLE blocks');
  // Direct Huffman weights, one stream and four: 'a' to 'e' with weights 4, 3, 2, 1 and 1 (the last one not stored).
  const weights = new Array(102).fill(0);
  [4, 3, 2, 1, 1].forEach((w, i) => (weights[97 + i] = w));
  const literals = new TextEncoder().encode('abacabadabacabae'.repeat(20));
  for (const streams of [1, 4] as const) {
    check(frame([compressedBlock(cat(huffmanLiterals(literals, weights, streams), [0]))], { single: true, sizeBytes: 2, contentSize: literals.length }),
      literals, `direct weights, ${streams} streams`);
  }
  // RLE tables in one block, repeated in the next, with repeat offsets: from (1, 4, 8), offset values 2 and 3 after
  // literals name the second and third, so the offsets used are 4, 8, 4, then 1, 4, 1.
  {
    const seqs: [number, number, number][] = [[4, 2, 5], [4, 3, 5], [4, 2, 5]], seqs2: [number, number, number][] = [[4, 3, 5], [4, 2, 5], [4, 2, 5]];
    const lits = new TextEncoder().encode('ABCDEFGHIJKLMNOPQRSTUVWX');
    const first = cat(plainLiterals(0, 12), lits.subarray(0, 12), rleSequences(seqs));
    const second = cat(plainLiterals(0, 12), lits.subarray(12), rleSequences(seqs2, true));
    const expected: number[] = [];
    let l = 0;
    for (const offset of [4, 8, 4, 1, 4, 1]) {
      for (let i = 0; i < 4; i++) expected.push(lits[l++]);
      for (let i = 0; i < 5; i++) expected.push(expected[expected.length - offset]);
    }
    check(frame([compressedBlock(first, false), compressedBlock(second)], { window: 0x50 }), Uint8Array.from(expected), 'RLE and repeated tables');
    // No literals before a match: offset value 3 means the last offset (4) minus one.
    const abcd = new TextEncoder().encode('ABCD');
    check(frame([compressedBlock(cat(plainLiterals(0, 4), abcd, rleSequences([[4, 7, 3]])), false), compressedBlock(cat(plainLiterals(0, 4), abcd, rleSequences([[0, 3, 3]])))], { window: 0x50 }),
      new TextEncoder().encode('ABCDABCABCABCD'), 'offset value 3 after no literals');
  }
  // More than 32,512 sequences: the three-byte count.
  {
    const n = 0x7f00 + 100, seqs = Array.from({ length: n }, (): [number, number, number] => [1, 5, 3]);
    const lits = new Uint8Array(n).map((_, i) => (i * 13) & 255);
    const expected: number[] = [0, 1];
    for (let i = 0; i < n; i++) { expected.push(lits[i]); for (let k = 0; k < 3; k++) expected.push(expected[expected.length - 2]); }
    const content = cat(plainLiterals(0, n), lits, rleSequences(seqs));
    check(frame([rawBlock(Uint8Array.of(0, 1), false), compressedBlock(content)], { window: 0x58 }), Uint8Array.from(expected), 'three-byte sequence count');
  }
  // Skippable frames, several frames, an empty frame, and checksums.
  check(cat([0x5f, 0x2a, 0x4d, 0x18], le(3, 4), [1, 2, 3], frame([rawBlock(text)], { checksum: 'auto' }, text), frame([rawBlock(new Uint8Array(0))], { single: true, sizeBytes: 1, contentSize: 0 }),
    [0x50, 0x2a, 0x4d, 0x18], le(0, 4), frame([rleBlock(9, 2)])), cat(text, [9, 9]), 'skippable and several frames');
  for (const kind of ['RLE literals', 'direct weights', 'content size in 8 bytes', 'content size in 4 bytes', '3-byte sequence count', 'skippable frame']) {
    assert.ok(kinds.has(kind), kind);
  }
});

test('refuses malformed frames with the packer\'s error, naming what is wrong', () => {
  const text = new TextEncoder().encode('zorza');
  refuses(new Uint8Array(0), /^zstd: no data$/, 'empty');
  refuses(Uint8Array.of(1, 2, 3, 4, 5), /^zstd: not Zstandard data \(magic number 0x04030201\)$/, 'not zstd');
  refuses(cat(frame([rawBlock(text)]), [0, 0]), /^zstd: 2 bytes after the last frame are not a frame$/, 'trailing bytes');
  refuses(cat([0x50, 0x2a, 0x4d, 0x18], le(0, 4)), /^zstd: no Zstandard frame, only skippable frames$/, 'only skippable');
  refuses(cat([0x50, 0x2a, 0x4d, 0x18], le(9, 4), [1]), /^zstd: a skippable frame of 9 bytes runs past the end of the data$/, 'short skippable');
  refuses(frame([rawBlock(text)], { dictionary: 1234 }), /^zstd: a frame needs dictionary 1234, and no format the packer reads defines one$/, 'dictionary');
  const reserved = frame([rawBlock(text)]);
  reserved[4] |= 8;
  refuses(reserved, /^zstd: the reserved bit of a frame header is set$/, 'reserved bit');
  refuses(frame([cat(blockHeader(true, 3, 0))]), /^zstd: block type 3, which the format reserves$/, 'block type 3');
  refuses(frame([rawBlock(new Uint8Array(2000))], { window: 0 }), /^zstd: a block of 2000 bytes is larger than the frame's 1024-byte block limit$/, 'window');
  refuses(frame([rleBlock(1, 131_073)]), /^zstd: a block of 131073 bytes is larger than the frame's 131072-byte block limit$/, 'block limit');
  refuses(frame([rawBlock(text)], { single: true, sizeBytes: 1, contentSize: 4 }), /^zstd: a block of 5 bytes is larger than the frame's 4-byte block limit$/, 'single segment');
  refuses(frame([rawBlock(text)], { sizeBytes: 2, contentSize: 300 }), /^zstd: a frame decompresses to 5 bytes, its header says 300$/, 'content size');
  refuses(frame([rawBlock(text, false), rawBlock(text)], { sizeBytes: 4, contentSize: 6 }), /^zstd: a frame decompresses to more than its content size of 6 bytes$/, 'past the content size');
  refuses(frame([rawBlock(text)], { sizeBytes: 8, contentSize: 2 ** 40 }), /^zstd: a frame's content size is 1099511627776 bytes, more than the 1073741824 its caller expects$/, 'huge content size');
  refuses(frame([rawBlock(text)], { checksum: 0x12345678 }, text), /^zstd: a frame's checksum is 0x12345678, its data's is 0x[0-9a-f]{8}$/, 'checksum');
  // Compressed blocks.
  refuses(frame([compressedBlock(new Uint8Array(0))]), /^zstd: an empty compressed block$/, 'empty compressed block');
  refuses(frame([compressedBlock(Uint8Array.of(...plainLiterals(0, 9), 1, 2))]), /^zstd: raw literals run past the end of their block$/, 'raw literals');
  refuses(frame([compressedBlock(Uint8Array.of(...plainLiterals(1, 4), 1, 0, 9))]), /^zstd: a block without sequences has 1 bytes after its literals$/, 'bytes after');
  refuses(frame([compressedBlock(cat(le(3 | (4 << 4) | (1 << 14), 3), [0x80], [0]))]), /^zstd: treeless literals with no Huffman tree before them in the frame$/, 'treeless first');
  refuses(frame([compressedBlock(cat(plainLiterals(0, 2), [1, 2], [1, 0xfc], [1]))]), /^zstd: a repeated literals length table with no table before it in the frame$/, 'repeat first');
  refuses(frame([compressedBlock(cat(plainLiterals(0, 2), [1, 2], [1, 0x55], [1]))]), /^zstd: the reserved bits of the sequence compression modes are set$/, 'reserved modes');
  refuses(frame([compressedBlock(cat(plainLiterals(0, 2), [1, 2], [1, 0x40, 36, 0, 0]))]), /^zstd: literals length code 36 is not defined \(the largest is 35\)$/, 'RLE code');
  // An FSE table with accuracy log 10 for match lengths (at most 9).
  refuses(frame([compressedBlock(cat(plainLiterals(0, 2), [1, 2], [1, 0x08, 5, 0, 0]))]), /^zstd: the match length table's accuracy log is 10, more than 9$/, 'accuracy log');
  // A table description cut by the end of its block: accuracy log 5 in one byte, then nothing.
  refuses(frame([compressedBlock(Uint8Array.of(...plainLiterals(0, 0), 1, 0x80, 0x00))]), /^zstd: the literals length table description runs past the end of its block$/, 'description past the block');
  // An offset table whose first count is 0 and whose repeat flags (3 eleven times) add zeros past its 32 symbols.
  const fields: [number, number][] = [[0, 4], [1, 5], ...new Array(11).fill([3, 2])];
  let acc = 0n, at = 0n;
  for (const [v, n] of fields) { acc |= BigInt(v) << at; at += BigInt(n); }
  const description = Array.from({ length: Number((at + 7n) / 8n) }, (_, i) => Number((acc >> BigInt(i * 8)) & 255n));
  refuses(frame([compressedBlock(Uint8Array.of(...plainLiterals(0, 0), 1, 0x20, ...description))]), /^zstd: the offset table describes more than 32 symbols$/, 'zeros past the alphabet');
  // Literals 'ab', then one sequence copying 3 bytes from offset 5: before the frame's start.
  const seq = (ll: number, of: number, ml: number, lits = 'ab'): Uint8Array =>
    frame([compressedBlock(cat(plainLiterals(0, lits.length), new TextEncoder().encode(lits), rleSequences([[ll, of, ml]])))]);
  refuses(seq(2, 8, 3), /^zstd: offset 5 reaches before the start of the frame \(2 bytes out\)$/, 'offset');
  refuses(seq(3, 4, 3), /^zstd: a sequence copies 3 literals, 2 are left$/, 'literals');
  refuses(seq(0, 3, 3, ''), /^zstd: a repeat offset of zero$/, 'zero offset');
  // A sequence stream with bits left over, and one that ends early.
  const good = seq(2, 5, 3);
  assert.deepEqual(zstdDecompress(good, 5), Uint8Array.of(97, 98, 97, 98, 97));
  const stream = good.length - 1;
  const left = good.slice();
  left[stream] = (left[stream] << 1) | 0; // the marker one bit higher: one more bit to read
  refuses(left, /^zstd: the sequences' bit stream has 1 bits left after its last sequence$/, 'bits left');
  // Huffman weights: all zero, a remainder that is not a power of two, and codes longer than 11 bits.
  const tree = (stored: number[]): Uint8Array => {
    const body = [127 + stored.length, ...Array.from({ length: Math.ceil(stored.length / 2) }, (_, i) => (stored[i * 2] << 4) | (stored[i * 2 + 1] ?? 0)), 0x80];
    return frame([compressedBlock(cat(le(2 | (1 << 4) | (body.length << 14), 3), body, [0]))]);
  };
  refuses(tree([0, 0]), /^zstd: the Huffman weights are all zero$/, 'zero weights');
  refuses(tree([3, 1]), /^zstd: the Huffman weights leave 3 codes, not a power of two$/, 'remainder');
  refuses(tree([12, 1]), /^zstd: a Huffman weight of 12, more than 11$/, 'weight');
  refuses(tree([11, 11]), /^zstd: the Huffman codes need 12 bits, more than 11$/, 'code length');
});

test('a match may reach as far back as the window and no farther', () => {
  // A 1 KiB window (descriptor 0), 2,000 bytes in two raw blocks, then one sequence of 4 bytes at an offset of 1,024
  // (the window, which Node's own encoder writes at level 19) or 1,500. RFC 8878 3.1.1.4: offsets reaching previously
  // decoded data "must be smaller than Window_Size", read as at most the window since encoders emit it; Node also
  // accepts 1,500, which the RFC forbids, and the packer refuses.
  const data = new Uint8Array(2000).map((_, i) => (i * 7 + (i >> 5)) & 255);
  const window = (offset: number): Uint8Array => frame([rawBlock(data.subarray(0, 1000), false), rawBlock(data.subarray(1000), false),
    compressedBlock(cat(plainLiterals(0, 0), rleSequences([[0, offset + 3, 4]])))], { window: 0 });
  const expected = cat(data, data.subarray(2000 - 1024, 2000 - 1020));
  assert.deepEqual(zstdDecompress(window(1024), 2004), expected);
  assert.deepEqual(new Uint8Array(zlib.zstdDecompressSync(window(1024))), expected, 'Node reads it the same');
  refuses(window(1025), /^zstd: offset 1025 is past the frame's 1024-byte window$/, 'one past the window');
  refuses(window(1500), /^zstd: offset 1500 is past the frame's 1024-byte window$/, 'within the output, past the window');
  assert.equal(zlib.zstdDecompressSync(window(1500)).length, 2004, 'Node accepts it');
});

test('frames that hold nothing cost next to nothing, whatever their window', () => {
  // 300,000 9-byte frames, each an empty last raw block, under a 128 KiB window and under a 1 KiB one. The block
  // literals buffer is made when a block needs it, once per input, so the window costs nothing: allocated per frame,
  // as large as the window up to 128 KiB, the first took 1.5 s on a quiet machine and many times the second. Timed
  // against each other, alternately, best of three, in CPU time of this thread: other work on a busy host adds to
  // neither.
  const frames = (window: number): Uint8Array => {
    const one = [0x28, 0xb5, 0x2f, 0xfd, 0x00, window, 0x01, 0x00, 0x00], n = 300_000, bytes = new Uint8Array(one.length * n);
    for (let i = 0; i < n; i++) bytes.set(one, i * one.length);
    return bytes;
  };
  const wide = frames(0x38), narrow = frames(0x00), best = [Infinity, Infinity];
  for (let round = 0; round < 3; round++) {
    [wide, narrow].forEach((bytes, k) => {
      const t = process.threadCpuUsage();
      assert.equal(zstdDecompress(bytes, 0).length, 0);
      const d = process.threadCpuUsage(t);
      best[k] = Math.min(best[k], (d.user + d.system) / 1000);
    });
  }
  assert.ok(best[0] < best[1] * 2 + 50, `${best[0].toFixed(0)} ms of CPU under a 128 KiB window, ${best[1].toFixed(0)} ms under 1 KiB`);
});

test('two kinds of stream Node refuses are read on purpose', () => {
  // A raw block of 3 bytes under a window of 2^27 bytes (descriptor 0x88), 2^27 + 2^24 bytes (0x89) and 2^34 bytes
  // (0xc6): Node reads the first and refuses a window above its 2^27-byte limit ("Frame requires too much memory for
  // decoding"), mantissa included. The packer allocates nothing from the window size, only what the data and its
  // caller's limit allow, so it reads all three.
  for (const [descriptor, nodeReads] of [['88', true], ['89', false], ['c6', false]] as const) {
    const frame = Uint8Array.from(Buffer.from(`28b52ffd00${descriptor}190000706163`, 'hex'));
    assert.deepEqual(zstdDecompress(frame, 3), new TextEncoder().encode('pac'), descriptor);
    if (nodeReads) assert.equal(zlib.zstdDecompressSync(frame).toString(), 'pac');
    else assert.throws(() => zlib.zstdDecompressSync(frame), /too much memory/, descriptor);
  }
  // A Huffman tree whose two literals ('A' and 'C') both have weight 2, so no symbol has weight 1, from a fuzzed
  // stream. Node refuses it ("Data corruption detected"); RFC 8878 4.2.1 sets no rule against it: the weights reach a
  // power of two (2 + 2 = 4, codes of one bit each), and the packer reads it.
  const tree = Uint8Array.from(Buffer.from('28b52ffd600100750100924f0904e007013015e28e9ef8a244eab0d51ecbb0351ffe55f9daed0a28e65d2e864fb023a2fe030100791961a4', 'hex'));
  const read = zstdDecompress(tree, 257);
  assert.equal(read.length, 257);
  assert.deepEqual([...new Set(read)].sort(), [0x41, 0x43]);
  assert.throws(() => zlib.zstdDecompressSync(tree), /corruption/);
});

test('every truncation of a stream is refused, within bounds and without looping', () => {
  const rand = mulberry32(23);
  const data = new Uint8Array(6000).map((_, i) => (rand() < 0.8 ? 97 + (i % 11) : Math.floor(rand() * 256)));
  for (const params of [{}, { [C.ZSTD_c_compressionLevel]: 19, [C.ZSTD_c_checksumFlag]: 1 }, { [C.ZSTD_c_compressionLevel]: 1, [C.ZSTD_c_contentSizeFlag]: 0 }]) {
    const c = nodeCompress(data, params);
    for (let n = 0; n < c.length; n++) assert.throws(() => zstdDecompress(c.slice(0, n), data.length), GlbError, `${n} of ${c.length} bytes`);
  }
});

test('damaged streams are refused with the packer\'s error when Node refuses them (large windows aside), and read as Node reads them otherwise', () => {
  const rand = mulberry32(29);
  const data = new Uint8Array(5000).map((_, i) => (rand() < 0.7 ? 97 + (i % 13) : Math.floor(rand() * 256)));
  const sources = [
    nodeCompress(data, {}), nodeCompress(data, { [C.ZSTD_c_compressionLevel]: 19 }), nodeCompress(data, { [C.ZSTD_c_compressionLevel]: -5 }),
    nodeCompress(data, { [C.ZSTD_c_checksumFlag]: 1 }), nodeCompress(data, { [C.ZSTD_c_contentSizeFlag]: 0, [C.ZSTD_c_compressionLevel]: 9 }),
  ];
  let refused = 0, both = 0;
  const onlyNode: { trial: number; window: number }[] = [], onlyOurs = new Map<string, number>();
  for (let trial = 0; trial < 5000; trial++) {
    const bytes = sources[trial % sources.length].slice();
    for (let f = 1 + Math.floor(rand() * 3); f > 0; f--) {
      const bit = Math.floor(rand() * bytes.length * 8);
      bytes[bit >> 3] ^= 1 << (bit & 7);
    }
    let node: Uint8Array | null = null, ours: Uint8Array | null = null, why = '';
    try { node = new Uint8Array(zlib.zstdDecompressSync(bytes)); } catch { /* refused */ }
    try { ours = zstdDecompress(bytes, MAX_ZSTD_BYTES); } catch (e) { assert.ok(e instanceof GlbError, String(e)); refused++; why = e.message.replace(/\d+/g, 'N'); }
    if (ours !== null && node !== null) { assert.deepEqual(ours, node, `trial ${trial}`); both++; }
    else if (ours !== null) onlyNode.push({ trial, window: (bytes[4] & 32) ? 0 : 2 ** (10 + (bytes[5] >> 3)) * (1 + (bytes[5] & 7) / 8) });
    else if (node !== null) onlyOurs.set(why, (onlyOurs.get(why) ?? 0) + 1);
  }
  // Node refuses a window above 2^27 bytes (its default limit, counting the descriptor's mantissa), which the packer
  // reads: it allocates nothing from the window size (pinned in the test before). Every other stream Node refuses here is refused; elsewhere a Huffman tree
  // with no weight-1 symbol is also read on purpose (pinned there too).
  assert.deepEqual(onlyNode.filter((x) => x.window <= 2 ** 27), [], 'every stream Node refuses is refused, but for large windows');
  // Node reads a Huffman literal stream that runs out before its last literal, or has bits left after it; RFC 8878
  // § 4.2.2 calls such a stream faulty ("not entirely and exactly consumed"), and the packer refuses it.
  assert.deepEqual([...onlyOurs.keys()].sort(), ['zstd: a Huffman literal stream ends before its last literal', 'zstd: a Huffman literal stream has N bits left after its last literal']);
  assert.ok(refused > 2500 && both > 100, `${refused} refused, ${both} read by both`);
});

test('never decompresses past the size its caller expects, nor allocates for it', () => {
  assert.equal(MAX_ZSTD_BYTES, 1024 * 1024 * 1024, 'a caller may ask for up to the largest pack section');
  const text = new TextEncoder().encode('zorza packs basis textures');
  // Exactly the expected size passes; a byte less is refused, through raw, RLE and compressed blocks alike.
  const sources = [frame([rawBlock(text)]), frame([rleBlock(7, 26)]), nodeCompress(text, { [C.ZSTD_c_contentSizeFlag]: 0 })];
  for (const c of sources) {
    assert.equal(zstdDecompress(c, 26).length, 26);
    refuses(c, /^zstd: the data decompresses to more than the 25 bytes its caller expects$/, 'one byte short', 25);
  }
  // A frame that declares more than the caller expects is refused before any of it is decoded.
  refuses(nodeCompress(text), /^zstd: a frame's content size is 26 bytes, more than the 25 its caller expects$/, 'content size', 25);
  refuses(frame([rawBlock(text)], { sizeBytes: 4, contentSize: 26 }), /^zstd: a frame's content size is 26 bytes, more than the 0 its caller expects$/, 'nothing expected', 0);
  // Several frames share the limit.
  assert.deepEqual(zstdDecompress(cat(frame([rawBlock(text)]), frame([rleBlock(9, 4)])), 30), cat(text, [9, 9, 9, 9]));
  refuses(cat(frame([rawBlock(text)]), frame([rleBlock(9, 4)])), /^zstd: the data decompresses to more than the 29 bytes its caller expects$/, 'two frames', 29);
  // 8,193 RLE blocks of 128 KiB in 32 KiB, no content size: more than 1 GiB, refused at its first block.
  const bomb = frame(Array.from({ length: 8193 }, (_, i) => rleBlock(0x41, 128 * 1024, i === 8192)), { window: 0x88 });
  const t = performance.now();
  refuses(bomb, /^zstd: the data decompresses to more than the 16 bytes its caller expects$/, 'bomb', 16);
  assert.ok(performance.now() - t < 1000, `${(performance.now() - t).toFixed(1)} ms`);
  for (const bad of [-1, 1.5, MAX_ZSTD_BYTES + 1, Number.NaN]) {
    refuses(text, new RegExp(`^zstd: asked for at most ${bad} bytes; a caller may ask for 0 to 1073741824$`), `maxBytes ${bad}`, bad);
  }
});
