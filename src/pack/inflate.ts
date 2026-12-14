// The packer's own decompressor: raw DEFLATE (RFC 1951) and the zlib stream around it (RFC 1950), written from the two
// RFCs. It is the inflate codec buildPack uses when its caller gives none (codecs.ts), so a PNG texture decodes in a
// browser as it does under Node's zlib: the image data of PNG files and zlib-supercompressed KTX2 levels.
//
// Every malformed or truncated input ends in a GlbError naming what is wrong: a reserved block type or symbol, code
// lengths that over-subscribe their code, a distance before the start of the data, a zlib header or Adler-32 that does
// not check, or data that ends early. Reads past the end of the input see zero bits and are counted, so a truncated
// stream stops within four bytes of its end instead of looping or reading out of bounds.
//
// The caller says how many bytes it expects (`maxBytes`, at most MAX_INFLATED_BYTES): the output is allocated once at
// that size, data that would give more is refused at the first byte beyond it, and the output is returned without a
// copy (a view of it when the data gives fewer bytes). A small hostile stream therefore costs no more memory than its
// header honestly asks for.
//
// Huffman codes are decoded through one table per code, indexed by the code's next bits as they arrive (least
// significant first): each entry holds the symbol and its code length, and an entry of length 0 is a code the block
// does not define.

import { GlbError } from './glb.ts';
import {
  CODE_LENGTH_ORDER, DISTANCE_BASE, DISTANCE_CODES, DISTANCE_EXTRA, END_OF_BLOCK, LENGTH_BASE, LENGTH_EXTRA, LITERAL_CODES, MAX_CODE_BITS,
  adler32, fixedLengths, reversedCodes,
} from './deflate-format.ts';

/** The most bytes a caller may ask one stream to inflate to: the largest section a pack holds (PACK_MAX_SECTION_BYTES). */
export const MAX_INFLATED_BYTES = 1024 * 1024 * 1024;

/** Bits past the end of the input a reader may see as zeros before the stream counts as truncated. */
const SLACK_BYTES = 4;

/** The input and the bit buffer between blocks: `pos` is the next byte to load, `bits` the `count` bits loaded. */
interface Reader {
  readonly src: Uint8Array;
  readonly end: number;
  pos: number;
  bits: number;
  count: number;
}

/** The output so far: `out[0 .. at)`. */
interface Output {
  out: Uint8Array;
  at: number;
}

function fail(message: string): never {
  throw new GlbError(`inflate: ${message}`);
}

/** Loads bytes until `need` bits (at most 24) are buffered. */
function fill(r: Reader, need: number): void {
  while (r.count < need) {
    if (r.pos >= r.end + SLACK_BYTES) fail('the data ends before its last block');
    r.bits |= (r.pos < r.end ? r.src[r.pos] : 0) << r.count;
    r.pos++;
    r.count += 8;
  }
}

function take(r: Reader, n: number): number {
  fill(r, n);
  const v = r.bits & ((1 << n) - 1);
  r.bits >>>= n;
  r.count -= n;
  return v;
}

/** Room for `n` more bytes of output: the output has the size the caller expects and never grows. */
function reserve(o: Output, n: number): Uint8Array {
  if (o.at + n > o.out.length) fail(`the data inflates to more than the ${o.out.length} bytes expected`);
  return o.out;
}

/** A decoding table of a code and the number of bits it is indexed by (the code's longest length, at least 1). */
interface Table {
  readonly entries: Uint16Array;
  bits: number;
}

const newTable = (): Table => ({ entries: new Uint16Array(1 << MAX_CODE_BITS), bits: 1 });

/**
 * Fills `table` from the code lengths `lengths[0 .. count)`; `what` names the code in a refusal. The lengths must use
 * the whole code space, except where `sparse` allows no code at all or a single code of one bit: RFC 1951 § 3.2.7 has
 * a single distance code written with one bit and no distance code for a block of literals, and the packer reads a
 * literal/length code the same way. Any other incomplete code is refused (as Node's zlib refuses it), so damaged
 * lengths cannot decode as data.
 */
function buildTable(lengths: Uint8Array, count: number, table: Table, what: string, sparse = false): void {
  const codes = reversedCodes(lengths, count);
  if (codes === null) fail(`the ${what} code lengths over-subscribe the code`);
  let bits = 1, used = 0, space = 0;
  for (let s = 0; s < count; s++) {
    const n = lengths[s];
    if (n === 0) continue;
    used++;
    space += 1 << (MAX_CODE_BITS - n);
    if (n > bits) bits = n;
  }
  if (space !== 1 << MAX_CODE_BITS && !(sparse && (used === 0 || (used === 1 && bits === 1)))) fail(`the ${what} code lengths leave part of the code undefined`);
  const size = 1 << bits, entries = table.entries;
  entries.fill(0, 0, size);
  for (let s = 0; s < count; s++) {
    const n = lengths[s];
    if (n === 0) continue;
    const entry = (s << 4) | n;
    for (let i = codes[s]; i < size; i += 1 << n) entries[i] = entry;
  }
  table.bits = bits;
}

let fixed: { literals: Table; distances: Table } | null = null;

function fixedTables(): { literals: Table; distances: Table } {
  if (fixed === null) {
    const { literals, distances } = fixedLengths();
    const t = { literals: newTable(), distances: newTable() };
    buildTable(literals, literals.length, t.literals, 'fixed literal/length');
    buildTable(distances, distances.length, t.distances, 'fixed distance');
    fixed = t;
  }
  return fixed;
}

/** Reads a dynamic block's code definitions (RFC 1951 § 3.2.7) into `literals` and `distances`. */
function readDynamicTables(r: Reader, literals: Table, distances: Table, lengthsTable: Table, lengths: Uint8Array): void {
  const nLiterals = take(r, 5) + 257, nDistances = take(r, 5) + 1, nCodeLengths = take(r, 4) + 4;
  if (nLiterals > LITERAL_CODES) fail(`a block defines ${nLiterals} literal/length codes, more than ${LITERAL_CODES}`);
  // RFC 1951 § 3.2.7 lets the field count up to 32 distance codes, but codes 30 and 31 never occur (§ 3.2.5).
  if (nDistances > DISTANCE_CODES) fail(`a block defines ${nDistances} distance codes, more than ${DISTANCE_CODES}`);
  const codeLengths = new Uint8Array(19);
  for (let i = 0; i < nCodeLengths; i++) codeLengths[CODE_LENGTH_ORDER[i]] = take(r, 3);
  buildTable(codeLengths, 19, lengthsTable, 'code length');
  const total = nLiterals + nDistances, entries = lengthsTable.entries, mask = (1 << lengthsTable.bits) - 1;
  lengths.fill(0, 0, total);
  for (let i = 0; i < total;) {
    fill(r, lengthsTable.bits);
    const entry = entries[r.bits & mask], n = entry & 15;
    if (n === 0) fail('an undefined code in the code lengths');
    r.bits >>>= n;
    r.count -= n;
    const symbol = entry >> 4;
    if (symbol < 16) { lengths[i++] = symbol; continue; }
    let value = 0, repeat: number;
    if (symbol === 16) {
      if (i === 0) fail('a code length repeat with no length before it');
      value = lengths[i - 1];
      repeat = 3 + take(r, 2);
    } else repeat = symbol === 17 ? 3 + take(r, 3) : 11 + take(r, 7);
    if (i + repeat > total) fail(`code length repeats run past the ${total} lengths of the block`);
    lengths.fill(value, i, i + repeat);
    i += repeat;
  }
  if (lengths[END_OF_BLOCK] === 0) fail('a block with no code for its end');
  buildTable(lengths, nLiterals, literals, 'literal/length', true);
  buildTable(lengths.subarray(nLiterals), nDistances, distances, 'distance', true);
}

/** Decodes one Huffman-coded block's symbols up to its end code. The hot loop keeps the reader's state in locals. */
function decodeBlock(r: Reader, o: Output, literals: Table, distances: Table): void {
  const src = r.src, end = r.end, limit = end + SLACK_BYTES;
  const lit = literals.entries, litMask = (1 << literals.bits) - 1;
  const dist = distances.entries, distMask = (1 << distances.bits) - 1;
  let pos = r.pos, bits = r.bits, count = r.count, out = o.out, at = o.at;
  for (;;) {
    // 20 bits cover a literal/length code (at most 15) and a length's extra bits (at most 5). Loading stops at 24 or
    // more, so the buffer never holds more than 31 bits.
    if (count < 20) {
      do {
        if (pos >= limit) fail('the data ends before its last block');
        bits |= (pos < end ? src[pos] : 0) << count;
        pos++;
        count += 8;
      } while (count < 24);
    }
    let entry = lit[bits & litMask], n = entry & 15;
    if (n === 0) fail('an undefined literal/length code');
    bits >>>= n;
    count -= n;
    let symbol = entry >> 4;
    if (symbol < 256) {
      if (at >= out.length) { o.at = at; out = reserve(o, 1); }
      out[at++] = symbol;
      continue;
    }
    if (symbol === END_OF_BLOCK) break;
    symbol -= 257;
    if (symbol >= 29) fail(`literal/length symbol ${symbol + 257}, which the format reserves`);
    n = LENGTH_EXTRA[symbol];
    const length = LENGTH_BASE[symbol] + (bits & ((1 << n) - 1));
    bits >>>= n;
    count -= n;
    if (count < 15) {
      do {
        if (pos >= limit) fail('the data ends before its last block');
        bits |= (pos < end ? src[pos] : 0) << count;
        pos++;
        count += 8;
      } while (count < 24);
    }
    entry = dist[bits & distMask];
    n = entry & 15;
    if (n === 0) fail('an undefined distance code');
    bits >>>= n;
    count -= n;
    symbol = entry >> 4;
    if (symbol >= DISTANCE_CODES) fail(`distance symbol ${symbol}, which the format reserves`);
    n = DISTANCE_EXTRA[symbol];
    if (count < n) {
      do {
        if (pos >= limit) fail('the data ends before its last block');
        bits |= (pos < end ? src[pos] : 0) << count;
        pos++;
        count += 8;
      } while (count < 24);
    }
    const distance = DISTANCE_BASE[symbol] + (bits & ((1 << n) - 1));
    bits >>>= n;
    count -= n;
    if (distance > at) fail(`distance ${distance} reaches before the start of the data (${at} bytes out)`);
    if (at + length > out.length) { o.at = at; out = reserve(o, length); }
    for (let from = at - distance, stop = at + length; at < stop;) out[at++] = out[from++];
  }
  r.pos = pos;
  r.bits = bits;
  r.count = count;
  o.at = at;
}

/**
 * Inflates the raw DEFLATE data of `src[start ..]` into at most `maxBytes` bytes; returns the data and the offset of the
 * first byte after it (the rest of its last byte is padding).
 */
function inflateFrom(src: Uint8Array, start: number, maxBytes: number): { bytes: Uint8Array; next: number } {
  if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_INFLATED_BYTES) {
    fail(`a limit of ${maxBytes} bytes, not a whole number from 0 to ${MAX_INFLATED_BYTES}`);
  }
  const r: Reader = { src, end: src.length, pos: start, bits: 0, count: 0 };
  const o: Output = { out: new Uint8Array(maxBytes), at: 0 };
  const literals = newTable(), distances = newTable(), lengthsTable = newTable(), lengths = new Uint8Array(LITERAL_CODES + 32);
  for (let last = 0; !last;) {
    last = take(r, 1);
    const type = take(r, 2);
    if (type === 0) {
      // Stored: the rest of the byte is skipped, and the bytes already buffered are read again from the input.
      r.bits = 0;
      r.pos -= r.count >> 3;
      r.count = 0;
      if (r.pos + 4 > r.end) fail('the data ends in the header of a stored block');
      const length = src[r.pos] | (src[r.pos + 1] << 8), complement = src[r.pos + 2] | (src[r.pos + 3] << 8);
      if ((length ^ 0xffff) !== complement) fail(`a stored block's length ${length} does not match its complement ${complement}`);
      r.pos += 4;
      if (r.pos + length > r.end) fail(`a stored block of ${length} bytes runs past the end of the data`);
      const out = reserve(o, length);
      out.set(src.subarray(r.pos, r.pos + length), o.at);
      o.at += length;
      r.pos += length;
    } else if (type === 1) {
      const t = fixedTables();
      decodeBlock(r, o, t.literals, t.distances);
    } else if (type === 2) {
      readDynamicTables(r, literals, distances, lengthsTable, lengths);
      decodeBlock(r, o, literals, distances);
    } else {
      fail('block type 3, which the format reserves');
    }
  }
  // Whole bytes still buffered were read ahead and belong to what follows the data.
  const next = r.pos - (r.count >> 3);
  if (next > r.end) fail('the data ends before its last block');
  return { bytes: o.at === o.out.length ? o.out : o.out.subarray(0, o.at), next };
}

/**
 * Inflates raw DEFLATE data (RFC 1951) into at most `maxBytes` bytes; data that would give more is refused. Bytes after
 * its last block are ignored.
 */
export function inflateRaw(bytes: Uint8Array, maxBytes: number): Uint8Array {
  return inflateFrom(bytes, 0, maxBytes).bytes;
}

/**
 * Inflates a zlib stream (RFC 1950) into at most `maxBytes` bytes; data that would give more is refused. Its header must
 * name deflate with a window of at most 32 KiB, pass its check and use no preset dictionary (no format the packer reads
 * defines one), and its Adler-32 must match the data. Bytes after the checksum are not part of the stream and are
 * ignored.
 */
export function inflate(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (bytes.length < 2) fail('the zlib stream ends in its header');
  const cmf = bytes[0], flg = bytes[1];
  if ((cmf & 15) !== 8) fail(`the zlib stream's compression method is ${cmf & 15}, not 8 (deflate)`);
  if (cmf >> 4 > 7) fail(`the zlib stream's window is 2^${(cmf >> 4) + 8} bytes, more than 32 KiB`);
  if (((cmf << 8) | flg) % 31 !== 0) fail('the zlib header fails its check bits');
  if (flg & 0x20) fail('the zlib stream needs a preset dictionary, which no format the packer reads defines');
  const { bytes: data, next } = inflateFrom(bytes, 2, maxBytes);
  if (next + 4 > bytes.length) fail('the zlib stream ends before its Adler-32 checksum');
  const stored = ((bytes[next] << 24) | (bytes[next + 1] << 16) | (bytes[next + 2] << 8) | bytes[next + 3]) >>> 0;
  const actual = adler32(data);
  if (stored !== actual) fail(`the zlib stream's Adler-32 is ${hex(stored)}, its data's is ${hex(actual)}`);
  return data;
}

const hex = (v: number): string => `0x${v.toString(16).padStart(8, '0')}`;
