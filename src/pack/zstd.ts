// The packer's own Zstandard decompressor, written from RFC 8878 (and the xxHash specification for the frame
// checksum). It is the zstdDecompress codec buildPack uses when its caller gives none (codecs.ts), so a texture whose
// KTX2 levels are Zstandard-supercompressed (UASTC almost always is) packs in a browser as it does under Node's zstd.
//
// What it reads: Zstandard frames, one or several in a row, with skippable frames between them skipped; raw, RLE and
// compressed blocks; raw, RLE, Huffman-coded and treeless literals in one or four streams, the Huffman weights direct
// or FSE-coded; predefined, RLE, FSE-coded and repeated sequence tables; repeat offsets; and the content checksum,
// which is verified when a frame carries one. Frames that need a dictionary are refused (no format the packer reads
// defines one).
//
// Every malformed or truncated input ends in a GlbError naming what is wrong. Sizes are checked before anything is
// allocated: a block holds at most 128 KiB (or the frame's window, if smaller) before and after decoding; the output
// grows as data actually decodes, never past the size its caller expects (`maxBytes`, at most MAX_ZSTD_BYTES) nor past
// a frame's declared content size, and a frame that declares more than the caller expects is refused before any of
// it is decoded. Every bit
// stream is read within its own bytes and must end where the format says it ends, so a damaged stream stops instead
// of reading another's bits or looping.
//
// Bit streams. FSE and Huffman streams are read backwards (RFC 8878 § 4.1, § 4.2.2): from the bit below the marker
// in their last byte down to bit 0 of their first byte, n bits at a time as a little-endian value (BackwardBits). A
// table description is read forwards.

import { GlbError } from './glb.ts';

/** The most bytes a caller may ask for: the largest section a pack holds (pack-format.ts PACK_MAX_SECTION_BYTES). */
export const MAX_ZSTD_BYTES = 1024 * 1024 * 1024;

const FRAME_MAGIC = 0xfd2fb528;
/** Skippable frames: 0x184D2A50 to 0x184D2A5F. */
const SKIPPABLE_MAGIC = 0x184d2a50;
/** The largest block, before and after decoding (§ 3.1.1.2.4). */
const BLOCK_LIMIT = 128 * 1024;
/** The longest Huffman code (§ 4.2.1). */
const HUFFMAN_MAX_BITS = 11;

function fail(message: string): never {
  throw new GlbError(`zstd: ${message}`);
}

/** The position of the highest set bit of v > 0. */
const highBit = (v: number): number => 31 - Math.clz32(v);

// ---------------------------------------------------------------------------
// Sequence codes (§ 3.1.1.3.2.1.1)

/** Literals length codes 0 to 35: baseline and extra bits. */
const LL_BASE = new Uint32Array(36);
const LL_BITS = new Uint8Array(36);
/** Match length codes 0 to 52: baseline and extra bits. */
const ML_BASE = new Uint32Array(53);
const ML_BITS = new Uint8Array(53);
{
  const ll: [number, number][] = [[16, 1], [18, 1], [20, 1], [22, 1], [24, 2], [28, 2], [32, 3], [40, 3], [48, 4], [64, 6], [128, 7],
    [256, 8], [512, 9], [1024, 10], [2048, 11], [4096, 12], [8192, 13], [16384, 14], [32768, 15], [65536, 16]];
  for (let c = 0; c < 16; c++) LL_BASE[c] = c;
  ll.forEach(([base, bits], i) => { LL_BASE[16 + i] = base; LL_BITS[16 + i] = bits; });
  const ml: [number, number][] = [[35, 1], [37, 1], [39, 1], [41, 1], [43, 2], [47, 2], [51, 3], [59, 3], [67, 4], [83, 4], [99, 5],
    [131, 7], [259, 8], [515, 9], [1027, 10], [2051, 11], [4099, 12], [8195, 13], [16387, 14], [32771, 15], [65539, 16]];
  for (let c = 0; c < 32; c++) ML_BASE[c] = c + 3;
  ml.forEach(([base, bits], i) => { ML_BASE[32 + i] = base; ML_BITS[32 + i] = bits; });
}

/** The largest symbol of each sequence code: literals length, offset (§ 3.1.1.3.2.1.1 allows a decoder to stop at 31), match length. */
const LL_MAX = 35, OF_MAX = 31, ML_MAX = 52;
/** The largest accuracy log of an FSE-coded table: literals and match lengths, offsets, Huffman weights. */
const LL_LOG = 9, OF_LOG = 8, ML_LOG = 9, WEIGHT_LOG = 6;

const LL_DEFAULT = [4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1, -1, -1, -1, -1];
const ML_DEFAULT = [1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1];
const OF_DEFAULT = [1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1];

// ---------------------------------------------------------------------------
// FSE tables (§ 4.1)

/** An FSE decoding table: per state, its symbol, the bits the next state reads, and the baseline they are added to. */
export interface FseTable {
  readonly log: number;
  readonly symbol: Uint8Array;
  readonly bits: Uint8Array;
  readonly base: Uint16Array;
}

/**
 * The decoding table of a normalised distribution (`counts[s]` cells for symbol s, −1 for "less than 1") over
 * 2^log states (§ 4.1.1): "less than 1" symbols take one cell each from the end of the table, the others are spread
 * with the step (size / 2) + (size / 8) + 3, and each symbol's states, in their natural order, read one more bit while
 * their count is below the next power of two.
 */
export function buildFseTable(counts: ArrayLike<number>, symbols: number, log: number): FseTable {
  const size = 1 << log, mask = size - 1;
  const symbol = new Uint8Array(size), bits = new Uint8Array(size), base = new Uint16Array(size);
  const next = new Uint16Array(symbols);
  let high = size - 1;
  for (let s = 0; s < symbols; s++) {
    if (counts[s] === -1) { symbol[high--] = s; next[s] = 1; } else next[s] = counts[s];
  }
  const step = (size >> 1) + (size >> 3) + 3;
  for (let s = 0, p = 0; s < symbols; s++) {
    for (let i = 0; i < counts[s]; i++) {
      symbol[p] = s;
      do p = (p + step) & mask; while (p > high);
    }
  }
  for (let u = 0; u < size; u++) {
    const n = next[symbol[u]]++, b = log - highBit(n);
    bits[u] = b;
    base[u] = (n << b) - size;
  }
  return { log, symbol, bits, base };
}

/** A table of one state that always gives `s` and reads no bits (RLE_Mode). */
function rleTable(s: number): FseTable {
  return { log: 0, symbol: Uint8Array.of(s), bits: new Uint8Array(1), base: new Uint16Array(1) };
}

/**
 * Reads an FSE table description (§ 4.1.1) from src[at .. end): its accuracy log (at most `maxLog`), then the
 * normalised count of each symbol up to the last present one (at most `maxSymbol`). Returns the table and the offset
 * of the first byte after the description.
 */
function readFseTable(src: Uint8Array, at: number, end: number, maxSymbol: number, maxLog: number, what: string): { table: FseTable; next: number } {
  const limit = (end - at) * 8;
  let bit = 0;
  /** The next n (≤ 16) bits, read forwards; past the end they read as zeros, and the end is checked once the table is read. */
  const peek = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const b = bit + i;
      if (b < limit) v |= ((src[at + (b >> 3)] >> (b & 7)) & 1) << i;
    }
    return v;
  };
  const log = peek(4) + 5;
  bit = 4;
  if (log > maxLog) fail(`the ${what} table's accuracy log is ${log}, more than ${maxLog}`);
  const counts = new Int16Array(maxSymbol + 1);
  let remaining = 1 << log, s = 0;
  while (remaining > 0) {
    if (s > maxSymbol) fail(`the ${what} table describes more than ${maxSymbol + 1} symbols`);
    // Values 0 to remaining + 1 in `bits` bits, the small ones in one bit fewer (Table 20).
    const max = remaining + 1, bits = highBit(max) + 1, spare = (1 << bits) - 1 - max;
    let value = peek(bits - 1);
    if (value < spare) bit += bits - 1;
    else {
      value = peek(bits);
      if (value >= 1 << (bits - 1)) value -= spare;
      bit += bits;
    }
    const p = value - 1;
    counts[s++] = p;
    remaining -= p === -1 ? 1 : p;
    if (p === 0) {
      // Zero counts are followed by 2-bit repeat flags: 3 means another flag follows.
      for (;;) {
        const r = peek(2);
        bit += 2;
        if (s + r > maxSymbol + 1) fail(`the ${what} table describes more than ${maxSymbol + 1} symbols`);
        s += r;
        if (r !== 3) break;
      }
    }
    if (bit > limit) fail(`the ${what} table description runs past the end of its block`);
  }
  return { table: buildFseTable(counts, s, log), next: at + ((bit + 7) >> 3) };
}

let predefined: { ll: FseTable; of: FseTable; ml: FseTable } | null = null;

function predefinedTables(): { ll: FseTable; of: FseTable; ml: FseTable } {
  predefined ??= {
    ll: buildFseTable(LL_DEFAULT, LL_DEFAULT.length, 6),
    of: buildFseTable(OF_DEFAULT, OF_DEFAULT.length, 5),
    ml: buildFseTable(ML_DEFAULT, ML_DEFAULT.length, 6),
  };
  return predefined;
}

// ---------------------------------------------------------------------------
// Backward bit streams

/**
 * A backward bit stream at src[start .. end): the bits below its last byte's highest set bit (§ 4.1, § 4.2.2), read
 * from the top down, each read a little-endian value. Bytes are loaded one at a time from the end towards `start`,
 * never outside the stream.
 */
class BackwardBits {
  private readonly src: Uint8Array;
  private readonly start: number;
  /** Its low `count` bits are the next to read, the highest first; the bits above them are spent. */
  private acc: number;
  private count: number;
  /** The next byte to load is src[p − 1]. */
  private p: number;

  constructor(src: Uint8Array, start: number, end: number, what: string) {
    if (end <= start) fail(`${what} is empty`);
    this.src = src;
    this.start = start;
    const last = src[end - 1];
    if (last === 0) fail(`${what} does not end with its marker bit`);
    this.acc = last;
    this.count = highBit(last);
    this.p = end - 1;
  }

  /** The bits not read yet. */
  left(): number {
    return this.count + (this.p - this.start) * 8;
  }

  /** Loads bytes until `n` (at most 24) bits are buffered or the stream's first byte is in. */
  private fill(n: number): void {
    while (this.count < n && this.p > this.start) {
      this.acc = (this.acc << 8) | this.src[--this.p];
      this.count += 8;
    }
  }

  /** The next n (at most 24) bits, or −1, reading nothing, when fewer are left. */
  read(n: number): number {
    if (this.count < n) {
      this.fill(n);
      if (this.count < n) return -1;
    }
    this.count -= n;
    return (this.acc >>> this.count) & ((1 << n) - 1);
  }
}

// ---------------------------------------------------------------------------
// Huffman literals (§ 4.2)

/** A Huffman decoding table indexed by the next `bits` bits: (symbol << 4) | code length. */
interface HuffmanTable {
  readonly bits: number;
  readonly entries: Uint16Array;
}

/**
 * Reads a Huffman tree description (§ 4.2.1) at src[at ..), within src[.. end); returns its table and the offset of
 * the first byte after it.
 */
function readHuffmanTable(src: Uint8Array, at: number, end: number): { table: HuffmanTable; next: number } {
  if (at >= end) fail('the literals end before their Huffman tree');
  const header = src[at];
  const weights = new Uint8Array(256);
  let count: number, next: number;
  if (header < 128) {
    // FSE-coded weights: a table description, then a backward stream decoded by two interleaved states.
    const stop = at + 1 + header;
    if (header === 0 || stop > end) fail(`the Huffman weights take ${header} bytes, outside the literals section`);
    const { table, next: streamStart } = readFseTable(src, at + 1, stop, 15, WEIGHT_LOG, 'Huffman weight');
    const stream = new BackwardBits(src, streamStart, stop, 'the Huffman weight stream');
    const { symbol, bits, base } = table;
    let s1 = stream.read(table.log), s2 = stream.read(table.log);
    if (s1 < 0 || s2 < 0) fail('the Huffman weight stream ends before its states');
    count = 0;
    // The last symbol's weight is not stored: at most 255 of the 256 are.
    const push = (s: number): void => {
      if (count === 255) fail('the Huffman weights describe more than 256 symbols');
      weights[count++] = s;
    };
    // Each state gives its symbol, then moves on; once a move would need more bits than are left, the other state's
    // symbol is the last one (§ 4.2.1.2).
    for (;;) {
      push(symbol[s1]);
      if (bits[s1] > stream.left()) { push(symbol[s2]); break; }
      s1 = base[s1] + stream.read(bits[s1]);
      push(symbol[s2]);
      if (bits[s2] > stream.left()) { push(symbol[s1]); break; }
      s2 = base[s2] + stream.read(bits[s2]);
    }
    next = stop;
  } else {
    count = header - 127;
    next = at + 1 + ((count + 1) >> 1);
    if (next > end) fail('the Huffman weights run past the end of the literals section');
    for (let i = 0; i < count; i++) {
      const b = src[at + 1 + (i >> 1)];
      weights[i] = i & 1 ? b & 15 : b >> 4;
    }
  }
  // The last symbol's weight brings the total to the next power of two, which gives the longest code (§ 4.2.1).
  let total = 0;
  for (let i = 0; i < count; i++) {
    const w = weights[i];
    if (w > HUFFMAN_MAX_BITS) fail(`a Huffman weight of ${w}, more than ${HUFFMAN_MAX_BITS}`);
    if (w > 0) total += 1 << (w - 1);
  }
  if (total === 0) fail('the Huffman weights are all zero');
  const maxBits = highBit(total) + 1;
  if (maxBits > HUFFMAN_MAX_BITS) fail(`the Huffman codes need ${maxBits} bits, more than ${HUFFMAN_MAX_BITS}`);
  const rest = (1 << maxBits) - total;
  if ((rest & (rest - 1)) !== 0) fail(`the Huffman weights leave ${rest} codes, not a power of two`);
  weights[count++] = highBit(rest) + 1;
  // Codes in order of weight, then of symbol; a symbol of weight w takes 2^(w − 1) entries (§ 4.2.1.3).
  const start = new Uint32Array(HUFFMAN_MAX_BITS + 2);
  for (let i = 0; i < count; i++) if (weights[i] > 0) start[weights[i]] += 1 << (weights[i] - 1);
  for (let w = 1, at2 = 0; w <= HUFFMAN_MAX_BITS + 1; w++) { const n = start[w]; start[w] = at2; at2 += n; }
  const entries = new Uint16Array(1 << maxBits);
  for (let s = 0; s < count; s++) {
    const w = weights[s];
    if (w === 0) continue;
    const entry = (s << 4) | (maxBits + 1 - w);
    entries.fill(entry, start[w], start[w] + (1 << (w - 1)));
    start[w] += 1 << (w - 1);
  }
  return { table: { bits: maxBits, entries }, next };
}

/** Decodes `count` literals of the backward Huffman stream src[start .. end) into out[at ..]; the stream must be used exactly. */
function decodeHuffmanStream(src: Uint8Array, start: number, end: number, table: HuffmanTable, out: Uint8Array, at: number, count: number): void {
  // BackwardBits, kept in locals for speed.
  if (end <= start) fail('a Huffman literal stream is empty');
  let acc = src[end - 1], bits = highBit(acc), p = end - 1;
  if (acc === 0) fail('a Huffman literal stream does not end with its marker bit');
  const n = table.bits, mask = (1 << n) - 1, entries = table.entries;
  for (let i = 0; i < count; i++) {
    if (bits < n) while (bits < 25 && p > start) { acc = (acc << 8) | src[--p]; bits += 8; }
    const entry = entries[(bits >= n ? acc >>> (bits - n) : acc << (n - bits)) & mask];
    bits -= entry & 15;
    if (bits < 0) fail('a Huffman literal stream ends before its last literal');
    out[at + i] = entry >> 4;
  }
  const left = bits + (p - start) * 8;
  if (left !== 0) fail(`a Huffman literal stream has ${left} bits left after its last literal`);
}

// ---------------------------------------------------------------------------
// Frames

/**
 * The output so far: out[0 .. at), and the most it may hold, the caller's maxBytes. `literals` is the block literals
 * buffer, made the first time a block needs it and shared by every frame of the input.
 */
interface Output {
  out: Uint8Array;
  at: number;
  readonly max: number;
  literals: Uint8Array | null;
}

/**
 * Room for `n` more bytes, growing by at least half; never past `limit` (the caller's maxBytes, or the end of the
 * frame's content size), and never allocating past the caller's maxBytes.
 */
function reserve(o: Output, n: number, limit: number): Uint8Array {
  const want = o.at + n;
  if (want > limit) {
    fail(limit === o.max ? `the data decompresses to more than the ${o.max} bytes its caller expects` : `a frame decompresses to more than its content size of ${limit} bytes`);
  }
  if (want <= o.out.length) return o.out;
  const grown = new Uint8Array(Math.min(o.max, Math.max(want, o.out.length + (o.out.length >> 1), 65536)));
  grown.set(o.out.subarray(0, o.at));
  o.out = grown;
  return grown;
}

/** What carries from one compressed block of a frame to the next (§ 3.1.1.3). */
interface FrameState {
  readonly start: number;
  readonly window: number;
  readonly blockLimit: number;
  /** The output may not pass this (the end of the content size, or the caller's maxBytes). */
  readonly limit: number;
  huffman: HuffmanTable | null;
  ll: FseTable | null;
  of: FseTable | null;
  ml: FseTable | null;
  readonly offsets: number[];
}

/** Decodes the compressed block src[at .. end) (§ 3.1.1.3) onto the output. */
function decodeCompressedBlock(src: Uint8Array, at: number, end: number, o: Output, f: FrameState): void {
  // Literals section header (§ 3.1.1.3.1.1).
  const h0 = src[at], type = h0 & 3, format = (h0 >> 2) & 3;
  let regenerated: number, compressed = 0, streams = 1;
  const headerBytes = type < 2 ? ((format & 1) === 0 ? 1 : format === 1 ? 2 : 3) : format < 2 ? 3 : format === 2 ? 4 : 5;
  if (at + headerBytes > end) fail('a block ends in its literals header');
  if (type < 2) {
    regenerated = headerBytes === 1 ? h0 >> 3 : headerBytes === 2 ? (h0 >> 4) + (src[at + 1] << 4) : (h0 >> 4) + (src[at + 1] << 4) + (src[at + 2] << 12);
  } else {
    streams = format === 0 ? 1 : 4;
    // The header as one little-endian number of up to 40 bits: 4 bits of type and format, then both sizes.
    let v = 0;
    for (let i = headerBytes - 1; i >= 0; i--) v = v * 256 + src[at + i];
    const sizeBits = format < 2 ? 10 : format === 2 ? 14 : 18, unit = 2 ** sizeBits;
    regenerated = Math.floor(v / 16) % unit;
    compressed = Math.floor(v / 16 / unit) % unit;
  }
  if (regenerated > f.blockLimit) fail(`a block holds ${regenerated} literals, more than its ${f.blockLimit}-byte limit`);
  let p = at + headerBytes;
  let literals: Uint8Array, litStart = 0;
  if (type === 0) {
    if (p + regenerated > end) fail('raw literals run past the end of their block');
    literals = src;
    litStart = p;
    p += regenerated;
  } else if (type === 1) {
    if (p + 1 > end) fail('RLE literals run past the end of their block');
    literals = o.literals ??= new Uint8Array(BLOCK_LIMIT);
    literals.fill(src[p], 0, regenerated);
    p += 1;
  } else {
    const stop = p + compressed;
    if (stop > end) fail(`Huffman-coded literals of ${compressed} bytes run past the end of their block`);
    let streamStart = p;
    if (type === 2) {
      const read = readHuffmanTable(src, p, stop);
      f.huffman = read.table;
      streamStart = read.next;
    } else if (f.huffman === null) fail('treeless literals with no Huffman tree before them in the frame');
    const table = f.huffman as HuffmanTable;
    literals = o.literals ??= new Uint8Array(BLOCK_LIMIT);
    if (streams === 1) decodeHuffmanStream(src, streamStart, stop, table, literals, 0, regenerated);
    else {
      // A jump table of three stream sizes, then four streams of (regenerated + 3) / 4 literals, the last one shorter.
      if (streamStart + 6 > stop) fail('Huffman-coded literals end in their jump table');
      const s1 = src[streamStart] | (src[streamStart + 1] << 8), s2 = src[streamStart + 2] | (src[streamStart + 3] << 8);
      const s3 = src[streamStart + 4] | (src[streamStart + 5] << 8);
      const per = (regenerated + 3) >> 2, last = regenerated - 3 * per;
      if (last < 0) fail(`${regenerated} literals cannot be split into four streams`);
      const a = streamStart + 6, b = a + s1, c = b + s2, d = c + s3;
      if (d > stop) fail('the jump table of Huffman-coded literals points past their end');
      decodeHuffmanStream(src, a, b, table, literals, 0, per);
      decodeHuffmanStream(src, b, c, table, literals, per, per);
      decodeHuffmanStream(src, c, d, table, literals, per * 2, per);
      decodeHuffmanStream(src, d, stop, table, literals, per * 3, last);
    }
    p = stop;
  }

  // Sequences section header (§ 3.1.1.3.2.1).
  if (p >= end) fail('a block ends before its sequences section');
  let sequences = src[p++];
  if (sequences >= 128) {
    if (sequences === 255) {
      if (p + 2 > end) fail('a block ends in its number of sequences');
      sequences = src[p] + (src[p + 1] << 8) + 0x7f00;
      p += 2;
    } else {
      if (p + 1 > end) fail('a block ends in its number of sequences');
      sequences = ((sequences - 128) << 8) + src[p++];
    }
  }
  const blockStart = o.at;
  if (sequences === 0) {
    if (p !== end) fail(`a block without sequences has ${end - p} bytes after its literals`);
    const out = reserve(o, regenerated, f.limit);
    out.set(literals.subarray(litStart, litStart + regenerated), o.at);
    o.at += regenerated;
    return;
  }
  if (p >= end) fail('a block ends before its sequence compression modes');
  const modes = src[p++];
  if (modes & 3) fail('the reserved bits of the sequence compression modes are set');
  const tables: FseTable[] = [];
  const kinds: [mode: number, previous: FseTable | null, defaults: FseTable, max: number, log: number, what: string][] = [
    [modes >> 6, f.ll, predefinedTables().ll, LL_MAX, LL_LOG, 'literals length'],
    [(modes >> 4) & 3, f.of, predefinedTables().of, OF_MAX, OF_LOG, 'offset'],
    [(modes >> 2) & 3, f.ml, predefinedTables().ml, ML_MAX, ML_LOG, 'match length'],
  ];
  for (const [mode, previous, defaults, max, log, what] of kinds) {
    if (mode === 0) tables.push(defaults);
    else if (mode === 1) {
      if (p >= end) fail(`a block ends in its ${what} code`);
      const s = src[p++];
      if (s > max) fail(`${what} code ${s} is not defined (the largest is ${max})`);
      tables.push(rleTable(s));
    } else if (mode === 2) {
      const read = readFseTable(src, p, end, max, log, what);
      tables.push(read.table);
      p = read.next;
    } else {
      if (previous === null) fail(`a repeated ${what} table with no table before it in the frame`);
      tables.push(previous as FseTable);
    }
  }
  const [ll, of, ml] = tables;
  f.ll = ll; f.of = of; f.ml = ml;

  // The sequences' bit stream, read backwards (§ 3.1.1.3.2.1.2), executed as it is read (§ 3.1.1.4).
  // BackwardBits, kept in locals for speed: before each read of n bits, at least n are loaded (up to 32 at a time).
  const start = p;
  if (end <= start) fail('the sequences\' bit stream is empty');
  let acc = src[end - 1], bits = highBit(acc), q = end - 1;
  if (acc === 0) fail('the sequences\' bit stream does not end with its marker bit');
  const ends = (): never => fail('the sequences\' bit stream ends early');
  const llSymbol = ll.symbol, llBits = ll.bits, llBase = ll.base, mlSymbol = ml.symbol, mlBits = ml.bits, mlBase = ml.base;
  const ofSymbol = of.symbol, ofBits = of.bits, ofBase = of.base;
  const initial = (n: number): number => {
    if (bits < n) { while (bits < 25 && q > start) { acc = (acc << 8) | src[--q]; bits += 8; } if (bits < n) ends(); }
    bits -= n;
    return (acc >>> bits) & ((1 << n) - 1);
  };
  let llState = initial(ll.log), ofState = initial(of.log), mlState = initial(ml.log);
  const offsets = f.offsets, blockLimit = f.blockLimit, frameStart = f.start, window = f.window;
  let out = o.out, at2 = o.at, lit = litStart;
  const litEnd = litStart + regenerated;
  for (let i = 0; i < sequences; i++) {
    const ofCode = ofSymbol[ofState], mlCode = mlSymbol[mlState], llCode = llSymbol[llState];
    // An offset code of n reads n extra bits: up to 31, the bits above the lowest 24 first.
    let extra = 0, n = ofCode;
    if (n > 24) {
      if (bits < n - 24) { while (bits < 25 && q > start) { acc = (acc << 8) | src[--q]; bits += 8; } if (bits < n - 24) ends(); }
      bits -= n - 24;
      extra = ((acc >>> bits) & ((1 << (n - 24)) - 1)) * 16777216;
      n = 24;
    }
    if (bits < n) { while (bits < 25 && q > start) { acc = (acc << 8) | src[--q]; bits += 8; } if (bits < n) ends(); }
    bits -= n;
    extra += (acc >>> bits) & ((1 << n) - 1);
    const offsetValue = 2 ** ofCode + extra;
    n = ML_BITS[mlCode];
    if (bits < n) { while (bits < 25 && q > start) { acc = (acc << 8) | src[--q]; bits += 8; } if (bits < n) ends(); }
    bits -= n;
    const matchLength = ML_BASE[mlCode] + ((acc >>> bits) & ((1 << n) - 1));
    n = LL_BITS[llCode];
    if (bits < n) { while (bits < 25 && q > start) { acc = (acc << 8) | src[--q]; bits += 8; } if (bits < n) ends(); }
    bits -= n;
    const literalLength = LL_BASE[llCode] + ((acc >>> bits) & ((1 << n) - 1));
    // Repeat offsets (§ 3.1.1.5): values 1 to 3 name one of the last three offsets, shifted by one after no literals.
    let offset: number;
    if (offsetValue > 3) {
      offset = offsetValue - 3;
      offsets[2] = offsets[1]; offsets[1] = offsets[0]; offsets[0] = offset;
    } else {
      const index = offsetValue - 1 + (literalLength === 0 ? 1 : 0);
      if (index === 0) offset = offsets[0];
      else {
        offset = index === 3 ? offsets[0] - 1 : offsets[index];
        if (offset === 0) fail('a repeat offset of zero');
        if (index !== 1) offsets[2] = offsets[1];
        offsets[1] = offsets[0];
        offsets[0] = offset;
      }
    }
    if (literalLength > litEnd - lit) fail(`a sequence copies ${literalLength} literals, ${litEnd - lit} are left`);
    const total = literalLength + matchLength;
    if (at2 - blockStart + total > blockLimit) fail(`a block decompresses to more than its ${blockLimit}-byte limit`);
    if (at2 + total > out.length) { o.at = at2; out = reserve(o, total, f.limit); }
    else if (at2 + total > f.limit) { o.at = at2; reserve(o, total, f.limit); }
    // Short copies byte by byte: a subarray costs more than the bytes it moves.
    if (literalLength > 32) { out.set(literals.subarray(lit, lit + literalLength), at2); at2 += literalLength; lit += literalLength; }
    else for (const stop = lit + literalLength; lit < stop;) out[at2++] = literals[lit++];
    if (offset > at2 - frameStart) fail(`offset ${offset} reaches before the start of the frame (${at2 - frameStart} bytes out)`);
    if (offset > window) fail(`offset ${offset} is past the frame's ${window}-byte window`);
    let from = at2 - offset;
    if (matchLength > 32 && offset >= matchLength) { out.copyWithin(at2, from, from + matchLength); at2 += matchLength; }
    else for (const stop = at2 + matchLength; at2 < stop;) out[at2++] = out[from++];
    if (i + 1 < sequences) {
      // At most 9 + 9 + 8 bits: two loads cover them.
      n = llBits[llState];
      if (bits < n) { while (bits < 25 && q > start) { acc = (acc << 8) | src[--q]; bits += 8; } if (bits < n) ends(); }
      bits -= n;
      llState = llBase[llState] + ((acc >>> bits) & ((1 << n) - 1));
      n = mlBits[mlState];
      if (bits < n) { while (bits < 25 && q > start) { acc = (acc << 8) | src[--q]; bits += 8; } if (bits < n) ends(); }
      bits -= n;
      mlState = mlBase[mlState] + ((acc >>> bits) & ((1 << n) - 1));
      n = ofBits[ofState];
      if (bits < n) { while (bits < 25 && q > start) { acc = (acc << 8) | src[--q]; bits += 8; } if (bits < n) ends(); }
      bits -= n;
      ofState = ofBase[ofState] + ((acc >>> bits) & ((1 << n) - 1));
    }
  }
  const left = bits + (q - start) * 8;
  if (left !== 0) fail(`the sequences' bit stream has ${left} bits left after its last sequence`);
  const rest = litEnd - lit;
  if (at2 - blockStart + rest > f.blockLimit) fail(`a block decompresses to more than its ${f.blockLimit}-byte limit`);
  o.at = at2;
  out = reserve(o, rest, f.limit);
  out.set(literals.subarray(lit, litEnd), at2);
  o.at = at2 + rest;
}

/** Decodes the frame whose header starts at src[at] (after its magic number); returns the offset after it. */
function decodeFrame(src: Uint8Array, at: number, o: Output): number {
  const end = src.length;
  if (at >= end) fail('a frame ends in its header');
  const descriptor = src[at++];
  const fcsFlag = descriptor >> 6, single = (descriptor >> 5) & 1, checksum = (descriptor >> 2) & 1, didFlag = descriptor & 3;
  if (descriptor & 8) fail('the reserved bit of a frame header is set');
  const fcsBytes = fcsFlag === 0 ? single : 1 << fcsFlag, didBytes = didFlag === 3 ? 4 : didFlag;
  if (at + (single ? 0 : 1) + didBytes + fcsBytes > end) fail('a frame ends in its header');
  let window = 0;
  if (!single) {
    const w = src[at++], log = 10 + (w >> 3);
    window = 2 ** log + (2 ** log / 8) * (w & 7);
  }
  let dictionary = 0;
  for (let i = didBytes - 1; i >= 0; i--) dictionary = dictionary * 256 + src[at + i];
  at += didBytes;
  if (dictionary !== 0) fail(`a frame needs dictionary ${dictionary}, and no format the packer reads defines one`);
  let contentSize = -1;
  if (fcsBytes > 0) {
    contentSize = 0;
    for (let i = fcsBytes - 1; i >= 0; i--) contentSize = contentSize * 256 + src[at + i];
    if (fcsBytes === 2) contentSize += 256;
    at += fcsBytes;
    // Refused before any of it is decoded: a frame cannot hold more than its caller expects.
    if (contentSize > o.max - o.at) fail(`a frame's content size is ${contentSize} bytes, more than the ${o.max - o.at} its caller expects`);
  }
  if (single) window = contentSize;
  const f: FrameState = {
    start: o.at, window, blockLimit: Math.min(window, BLOCK_LIMIT),
    limit: contentSize >= 0 ? o.at + contentSize : o.max,
    huffman: null, ll: null, of: null, ml: null, offsets: [1, 4, 8],
  };
  if (contentSize > 0) reserve(o, Math.min(contentSize, Math.max(65536, (end - at) * 64)), f.limit);
  for (let last = 0; !last;) {
    if (at + 3 > end) fail('a frame ends in a block header');
    const header = src[at] | (src[at + 1] << 8) | (src[at + 2] << 16);
    at += 3;
    last = header & 1;
    const type = (header >> 1) & 3, size = header >>> 3;
    if (type === 3) fail('block type 3, which the format reserves');
    if (size > f.blockLimit) fail(`a block of ${size} bytes is larger than the frame's ${f.blockLimit}-byte block limit`);
    if (type === 1) {
      if (at + 1 > end) fail('a frame ends in an RLE block');
      const out = reserve(o, size, f.limit);
      out.fill(src[at], o.at, o.at + size);
      o.at += size;
      at += 1;
      continue;
    }
    if (at + size > end) fail(`a block of ${size} bytes runs past the end of the data`);
    if (type === 0) {
      const out = reserve(o, size, f.limit);
      out.set(src.subarray(at, at + size), o.at);
      o.at += size;
    } else {
      if (size === 0) fail('an empty compressed block');
      decodeCompressedBlock(src, at, at + size, o, f);
    }
    at += size;
  }
  if (contentSize >= 0 && o.at - f.start !== contentSize) fail(`a frame decompresses to ${o.at - f.start} bytes, its header says ${contentSize}`);
  if (checksum) {
    if (at + 4 > end) fail('a frame ends before its checksum');
    const stored = (src[at] | (src[at + 1] << 8) | (src[at + 2] << 16) | (src[at + 3] << 24)) >>> 0;
    const actual = xxh64Low(o.out.subarray(f.start, o.at));
    if (stored !== actual) fail(`a frame's checksum is ${hex(stored)}, its data's is ${hex(actual)}`);
    at += 4;
  }
  return at;
}

/**
 * Decompresses Zstandard data (RFC 8878): one or more frames, skippable frames among them, to at most `maxBytes` (an
 * integer up to MAX_ZSTD_BYTES): the bytes its caller expects. Throws a GlbError naming what is wrong with malformed
 * or truncated data, or with data that would decompress to more than `maxBytes`, before allocating for the excess.
 */
export function zstdDecompress(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_ZSTD_BYTES) fail(`asked for at most ${maxBytes} bytes; a caller may ask for 0 to ${MAX_ZSTD_BYTES}`);
  const o: Output = { out: new Uint8Array(0), at: 0, max: maxBytes, literals: null };
  let at = 0, frames = 0;
  while (at < bytes.length) {
    if (at + 4 > bytes.length) fail(frames === 0 ? 'the data ends in its magic number' : `${bytes.length - at} bytes after the last frame are not a frame`);
    const magic = (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
    at += 4;
    if (magic === FRAME_MAGIC) { at = decodeFrame(bytes, at, o); frames++; continue; }
    if ((magic & 0xfffffff0) >>> 0 === SKIPPABLE_MAGIC) {
      if (at + 4 > bytes.length) fail('a skippable frame ends in its size');
      const size = (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
      if (size > bytes.length - at - 4) fail(`a skippable frame of ${size} bytes runs past the end of the data`);
      at += 4 + size;
      continue;
    }
    fail(frames === 0 ? `not Zstandard data (magic number ${hex(magic)})` : `bytes after the last frame are not a frame (magic number ${hex(magic)})`);
  }
  if (frames === 0) fail(bytes.length === 0 ? 'no data' : 'no Zstandard frame, only skippable frames');
  return o.at === o.out.length ? o.out : o.out.slice(0, o.at);
}

const hex = (v: number): string => `0x${v.toString(16).padStart(8, '0')}`;

// ---------------------------------------------------------------------------
// XXH64 (the xxHash specification), on 64-bit values held as two 32-bit halves

const P1 = [0x9e3779b1, 0x85ebca87], P2 = [0xc2b2ae3d, 0x27d4eb4f], P3 = [0x165667b1, 0x9e3779f9];
const P4 = [0x85ebca77, 0xc2b2ae63], P5 = [0x27d4eb2f, 0x165667c5];

/** (ah, al) · (bh, bl) mod 2^64 into r. */
function mul(r: Uint32Array, ah: number, al: number, bh: number, bl: number): void {
  const a0 = al & 0xffff, a1 = al >>> 16, b0 = bl & 0xffff, b1 = bl >>> 16;
  const mid = a0 * b1 + a1 * b0, low = a0 * b0 + (mid % 65536) * 65536;
  const carry = Math.floor(low / 4294967296) + Math.floor(mid / 65536) + a1 * b1;
  r[1] = low >>> 0;
  r[0] = (carry + Math.imul(ah, bl) + Math.imul(al, bh)) >>> 0;
}

/** (ah, al) + (bh, bl) mod 2^64 into r. */
function add(r: Uint32Array, ah: number, al: number, bh: number, bl: number): void {
  const low = al + bl;
  r[1] = low >>> 0;
  r[0] = (ah + bh + (low > 0xffffffff ? 1 : 0)) >>> 0;
}

/** (h, l) rotated left by s (0 < s < 64) into r. */
function rotl(r: Uint32Array, h: number, l: number, s: number): void {
  if (s >= 32) { const t = h; h = l; l = t; s -= 32; }
  if (s === 0) { r[0] = h; r[1] = l; return; }
  r[0] = ((h << s) | (l >>> (32 - s))) >>> 0;
  r[1] = ((l << s) | (h >>> (32 - s))) >>> 0;
}

const t = new Uint32Array(2), u = new Uint32Array(2);

/** round(acc, lane) into acc[i], acc[i + 1]: acc + lane · P2, rotated left by 31, times P1. */
function round(acc: Uint32Array, i: number, lh: number, ll: number): void {
  mul(t, lh, ll, P2[0], P2[1]);
  add(t, acc[i], acc[i + 1], t[0], t[1]);
  rotl(t, t[0], t[1], 31);
  mul(t, t[0], t[1], P1[0], P1[1]);
  acc[i] = t[0]; acc[i + 1] = t[1];
}

/** The low 32 bits of XXH64 of `data` with seed 0, which a frame's checksum stores (§ 3.1.1). */
export function xxh64Low(data: Uint8Array): number {
  const n = data.length;
  const le32 = (o: number): number => (data[o] | (data[o + 1] << 8) | (data[o + 2] << 16) | (data[o + 3] << 24)) >>> 0;
  const acc = new Uint32Array(8), h = new Uint32Array(2);
  let o = 0;
  if (n >= 32) {
    add(t, P1[0], P1[1], P2[0], P2[1]); acc[0] = t[0]; acc[1] = t[1];
    acc[2] = P2[0]; acc[3] = P2[1];
    acc[4] = 0; acc[5] = 0;
    add(t, 0, 0, ~P1[0] >>> 0, ~P1[1] >>> 0); add(t, t[0], t[1], 0, 1); acc[6] = t[0]; acc[7] = t[1];
    for (; o + 32 <= n; o += 32) for (let k = 0; k < 4; k++) round(acc, k * 2, le32(o + k * 8 + 4), le32(o + k * 8));
    rotl(h, acc[0], acc[1], 1);
    for (const [k, s] of [[1, 7], [2, 12], [3, 18]]) { rotl(u, acc[k * 2], acc[k * 2 + 1], s); add(h, h[0], h[1], u[0], u[1]); }
    for (let k = 0; k < 4; k++) {
      // mergeAccumulator: acc xor round(0, accN), times P1, plus P4.
      const m = new Uint32Array(2);
      round(m, 0, acc[k * 2], acc[k * 2 + 1]);
      mul(h, (h[0] ^ m[0]) >>> 0, (h[1] ^ m[1]) >>> 0, P1[0], P1[1]);
      add(h, h[0], h[1], P4[0], P4[1]);
    }
  } else { h[0] = P5[0]; h[1] = P5[1]; }
  add(h, h[0], h[1], Math.floor(n / 4294967296), n >>> 0);
  for (; o + 8 <= n; o += 8) {
    const m = new Uint32Array(2);
    round(m, 0, le32(o + 4), le32(o));
    rotl(h, (h[0] ^ m[0]) >>> 0, (h[1] ^ m[1]) >>> 0, 27);
    mul(h, h[0], h[1], P1[0], P1[1]);
    add(h, h[0], h[1], P4[0], P4[1]);
  }
  if (o + 4 <= n) {
    mul(u, 0, le32(o), P1[0], P1[1]);
    rotl(h, (h[0] ^ u[0]) >>> 0, (h[1] ^ u[1]) >>> 0, 23);
    mul(h, h[0], h[1], P2[0], P2[1]);
    add(h, h[0], h[1], P3[0], P3[1]);
    o += 4;
  }
  for (; o < n; o++) {
    mul(u, 0, data[o], P5[0], P5[1]);
    rotl(h, (h[0] ^ u[0]) >>> 0, (h[1] ^ u[1]) >>> 0, 11);
    mul(h, h[0], h[1], P1[0], P1[1]);
  }
  // Avalanche: xor with itself shifted right by 33, times P2, by 29, times P3, by 32.
  h[1] = (h[1] ^ (h[0] >>> 1)) >>> 0;
  mul(h, h[0], h[1], P2[0], P2[1]);
  h[1] = (h[1] ^ ((h[1] >>> 29) | (h[0] << 3))) >>> 0; h[0] = (h[0] ^ (h[0] >>> 29)) >>> 0;
  mul(h, h[0], h[1], P3[0], P3[1]);
  h[1] = (h[1] ^ h[0]) >>> 0;
  return h[1];
}
