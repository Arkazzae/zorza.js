// The packer's own compressor: raw DEFLATE (RFC 1951), written from the RFC. It is the deflateRaw codec buildPack uses
// when its caller gives none (codecs.ts), so a pack made in a browser has its sections compressed and its impostor
// atlases encoded. Its output is valid DEFLATE that any inflater reads back exactly; its bytes are its own, not those
// of Node's zlib at the same settings, so a pack it makes reads the same as the CLI's and has other bytes.
//
// How it works:
//   - Matches: a hash of the next three bytes heads a chain of earlier positions with the same hash, searched newest
//     first within the 32 KiB window (RFC 1951 § 4). At levels 4 to 9 a match is deferred by one byte while the next
//     position may start a longer one (lazy matching); a match of three bytes further than 4 KiB back is dropped,
//     since its distance costs more bits than the three literals it replaces.
//   - Blocks: symbols collect in a buffer; a full buffer is split in halves, recursively, while two blocks of their
//     own codes cost fewer bits than one, and each block is written in the cheapest of the three forms the format
//     has: stored, fixed Huffman codes, or its own Huffman codes. Its codes are optimal for its symbol counts under
//     the format's length limits (15 bits, 7 for the code length code): a Huffman code where it fits, else the
//     package-merge algorithm's.
//
// The settings are zlib's, so that a caller passes one object to either compressor:
//   - `level` 0 stores the data in blocks of up to 65,535 bytes; 1 to 3 match greedily; 4 to 9 match lazily. A higher
//     level follows longer hash chains and defers more matches (EFFORT below): slower, and smaller output.
//   - `memLevel` 1 to 9 sizes the hash table (2^(memLevel + 7) heads) and the symbol buffer (2^(memLevel + 6)
//     symbols), as it sizes zlib's: more memory, fewer hash collisions and larger blocks.
//
// Reference: RFC 1951 § 3.2 and § 4. The package-merge algorithm: L. L. Larmore and D. S. Hirschberg, "A fast
// algorithm for optimal length-limited Huffman codes", Journal of the ACM 37(3), 1990.

import type { DeflateSettings } from './codecs.ts';
import { GlbError } from './limits.ts';
import {
  CODE_LENGTH_ORDER, DISTANCE_BASE, DISTANCE_CODES, DISTANCE_EXTRA, END_OF_BLOCK, LENGTH_BASE, LENGTH_EXTRA, LITERAL_CODES, MAX_CODE_BITS,
  MAX_MATCH, MIN_MATCH, WINDOW, fixedLengths, reversedCodes,
} from './deflate-format.ts';

/**
 * How hard each level 1 to 9 looks for matches: `chain` candidates at most per search, `nice` a length that ends the
 * search, `lazy` the longest pending match that still looks one byte ahead (greedy levels: the longest match whose
 * positions are entered in the hash table), `good` a pending length above which the look ahead searches a quarter of
 * the chain. Level 9 stops at 1,024 candidates: on 23.6 MB of sections from six sample models, 4,096 made the output
 * 0.05 % smaller and took twice the time, and 1,024 is already 1.5 % smaller than Node's zlib at level 9.
 */
const EFFORT: readonly { readonly greedy: boolean; readonly chain: number; readonly nice: number; readonly lazy: number; readonly good: number }[] = [
  { greedy: true, chain: 0, nice: 0, lazy: 0, good: 0 },
  { greedy: true, chain: 4, nice: 8, lazy: 4, good: 4 },
  { greedy: true, chain: 8, nice: 16, lazy: 5, good: 4 },
  { greedy: true, chain: 32, nice: 32, lazy: 6, good: 4 },
  { greedy: false, chain: 16, nice: 16, lazy: 4, good: 4 },
  { greedy: false, chain: 32, nice: 32, lazy: 16, good: 8 },
  { greedy: false, chain: 128, nice: 128, lazy: 16, good: 8 },
  { greedy: false, chain: 256, nice: 128, lazy: 32, good: 8 },
  { greedy: false, chain: 512, nice: 258, lazy: 128, good: 32 },
  { greedy: false, chain: 1024, nice: 258, lazy: 258, good: 32 },
];

/** A match of MIN_MATCH bytes further back than this is not taken: its distance code and extra bits cost too much. */
const TOO_FAR = 4096;
/** A symbol range shorter than this is not split further. */
const MIN_BLOCK_SYMBOLS = 512;
/** The most bytes one stored block holds. */
const MAX_STORED = 65535;

/** The length code (0 to 28, for symbols 257 to 285) of each match length 3 to 258. */
const LENGTH_CODE = new Uint8Array(MAX_MATCH + 1);
/** The distance code of distance d: DISTANCE_CODE[d - 1] for d ≤ 256, else DISTANCE_CODE[256 + ((d - 1) >> 7)]. */
const DISTANCE_CODE = new Uint8Array(512);
for (let c = 0; c < LENGTH_BASE.length; c++) {
  for (let l = LENGTH_BASE[c]; l < LENGTH_BASE[c] + (1 << LENGTH_EXTRA[c]) && l <= MAX_MATCH; l++) LENGTH_CODE[l] = c;
}
LENGTH_CODE[MAX_MATCH] = 28;
for (let c = 0; c < DISTANCE_CODES; c++) {
  for (let d = DISTANCE_BASE[c]; d < DISTANCE_BASE[c] + (1 << DISTANCE_EXTRA[c]); d++) DISTANCE_CODE[d <= 256 ? d - 1 : 256 + ((d - 1) >> 7)] = c;
}
const distanceCode = (d: number): number => DISTANCE_CODE[d <= 256 ? d - 1 : 256 + ((d - 1) >> 7)];

const FIXED = fixedLengths();
const FIXED_LITERAL_CODES = reversedCodes(FIXED.literals)!;
const FIXED_DISTANCE_CODES = reversedCodes(FIXED.distances)!;

function fail(message: string): never {
  throw new GlbError(`deflate: ${message}`);
}

/** Scratch space of codeLengths: sort keys, and the weights and parents of a Huffman tree's nodes. */
const KEYS = new Float64Array(LITERAL_CODES), NODE_WEIGHT = new Float64Array(2 * LITERAL_CODES), NODE_PARENT = new Int32Array(2 * LITERAL_CODES);
const NODE_DEPTH = new Uint16Array(2 * LITERAL_CODES);

/**
 * Optimal code lengths of at most `maxBits` for the symbols `0 .. n)` of `freq`, into `out`; a symbol with frequency 0
 * gets 0. A Huffman code (two queues over the symbols sorted by frequency) is optimal when its longest code fits;
 * otherwise package-merge finds the optimal code under the limit. When fewer than two symbols occur, the code is
 * completed with a second length-1 code, so every code the encoder writes is complete.
 */
function codeLengths(freq: Uint32Array, n: number, maxBits: number, out: Uint8Array): void {
  out.fill(0, 0, n);
  // Sorted by frequency, then symbol: freq · 512 + symbol, exact in a double.
  let m = 0;
  for (let s = 0; s < n; s++) if (freq[s] > 0) KEYS[m++] = freq[s] * 512 + s;
  if (m < 2) {
    const used = m === 1 ? KEYS[0] % 512 : 0;
    out[used] = 1;
    out[used === 0 ? 1 : 0] = 1;
    return;
  }
  const keys = KEYS.subarray(0, m).sort();
  // Leaves are nodes 0 .. m − 1 in that order, internal nodes m .. 2m − 2 in the order they are made, which is also
  // ascending weight: each takes the two lightest of the next leaf and the next unused internal node.
  const weight = NODE_WEIGHT, parent = NODE_PARENT, depth = NODE_DEPTH;
  for (let i = 0; i < m; i++) weight[i] = Math.floor(keys[i] / 512);
  for (let leaf = 0, inner = m, next = m; next < 2 * m - 1; next++) {
    let pick = leaf < m && (inner >= next || weight[leaf] <= weight[inner]) ? leaf++ : inner++;
    weight[next] = weight[pick];
    parent[pick] = next;
    pick = leaf < m && (inner >= next || weight[leaf] <= weight[inner]) ? leaf++ : inner++;
    weight[next] += weight[pick];
    parent[pick] = next;
  }
  depth[2 * m - 2] = 0;
  let longest = 0;
  for (let node = 2 * m - 3; node >= 0; node--) {
    depth[node] = depth[parent[node]] + 1;
    if (node < m && depth[node] > longest) longest = depth[node];
  }
  if (longest <= maxBits) {
    for (let i = 0; i < m; i++) out[keys[i] % 512] = depth[i];
    return;
  }
  packageMerge(keys, m, maxBits, out);
}

/**
 * Package-merge: lists from the deepest level (maxBits) up to level 1, each item a leaf (its place in `keys`) or a
 * package (−1) of two adjacent items of the list below, merged by weight. The first 2m − 2 items of the top list are
 * taken; each package taken takes the next two items of the list below, and a symbol's length is the number of lists
 * it is taken from.
 */
function packageMerge(keys: Float64Array, m: number, maxBits: number, out: Uint8Array): void {
  const leafWeight = new Float64Array(m);
  for (let i = 0; i < m; i++) leafWeight[i] = Math.floor(keys[i] / 512);
  let weights = leafWeight;
  const levels: Int16Array[] = [Int16Array.from({ length: m }, (_, i) => i)];
  for (let level = maxBits - 1; level >= 1; level--) {
    const packages = weights.length >> 1, size = m + packages;
    const w = new Float64Array(size), items = new Int16Array(size);
    for (let i = 0, j = 0, k = 0; k < size; k++) {
      const pw = j < packages ? weights[2 * j] + weights[2 * j + 1] : Infinity;
      if (i < m && leafWeight[i] <= pw) { w[k] = leafWeight[i]; items[k] = i++; } else { w[k] = pw; items[k] = -1; j++; }
    }
    weights = w;
    levels.push(items);
  }
  for (let level = levels.length - 1, take = 2 * m - 2; level >= 0 && take > 0; level--) {
    const list = levels[level];
    let packages = 0;
    for (let t = 0; t < take; t++) {
      const leaf = list[t];
      if (leaf >= 0) out[keys[leaf] % 512]++; else packages++;
    }
    take = packages * 2;
  }
}

/** The run-length form of a dynamic block's code lengths (RFC 1951 § 3.2.7): symbols 0 to 18, each with its extra bits. */
function runLengths(lengths: Uint8Array, total: number, symbols: Uint8Array, extras: Uint8Array): number {
  let k = 0;
  for (let i = 0; i < total;) {
    const v = lengths[i];
    let run = 1;
    while (i + run < total && lengths[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) { const r = Math.min(run, 138); symbols[k] = 18; extras[k++] = r - 11; run -= r; }
      if (run >= 3) { symbols[k] = 17; extras[k++] = run - 3; run = 0; }
    } else {
      symbols[k] = v; extras[k++] = 0; run--;
      while (run >= 3) { const r = Math.min(run, 6); symbols[k] = 16; extras[k++] = r - 3; run -= r; }
    }
    while (run > 0) { symbols[k] = v; extras[k++] = 0; run--; }
  }
  return k;
}

const CODE_LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 7];

/** A dynamic block's codes and the bits its header takes. */
interface DynamicCodes {
  literalLengths: Uint8Array;
  distanceLengths: Uint8Array;
  nLiterals: number;
  nDistances: number;
  codeLengthLengths: Uint8Array;
  nCodeLengths: number;
  rle: Uint8Array;
  rleExtra: Uint8Array;
  rleCount: number;
  headerBits: number;
}

/** The symbol counts of a range of symbols, and the extra bits its lengths and distances take. */
class Counts {
  readonly literals = new Uint32Array(LITERAL_CODES);
  readonly distances = new Uint32Array(DISTANCE_CODES);
  extraBits = 0;

  count(symbols: Uint32Array, from: number, to: number): this {
    const lit = this.literals, dist = this.distances;
    lit.fill(0);
    dist.fill(0);
    let extra = 0;
    for (let i = from; i < to; i++) {
      const s = symbols[i], length = s >>> 16;
      if (length === 0) { lit[s]++; continue; }
      const lc = LENGTH_CODE[length], dc = distanceCode(s & 0xffff);
      lit[257 + lc]++;
      dist[dc]++;
      extra += LENGTH_EXTRA[lc] + DISTANCE_EXTRA[dc];
    }
    lit[END_OF_BLOCK] = 1;
    this.extraBits = extra;
    return this;
  }
}

function dynamicCodes(c: Counts): DynamicCodes {
  const literalLengths = new Uint8Array(LITERAL_CODES), distanceLengths = new Uint8Array(DISTANCE_CODES);
  codeLengths(c.literals, LITERAL_CODES, MAX_CODE_BITS, literalLengths);
  codeLengths(c.distances, DISTANCE_CODES, MAX_CODE_BITS, distanceLengths);
  let nLiterals = LITERAL_CODES, nDistances = DISTANCE_CODES;
  while (nLiterals > 257 && literalLengths[nLiterals - 1] === 0) nLiterals--;
  while (nDistances > 1 && distanceLengths[nDistances - 1] === 0) nDistances--;
  const all = new Uint8Array(nLiterals + nDistances);
  all.set(literalLengths.subarray(0, nLiterals));
  all.set(distanceLengths.subarray(0, nDistances), nLiterals);
  const rle = new Uint8Array(all.length), rleExtra = new Uint8Array(all.length);
  const rleCount = runLengths(all, all.length, rle, rleExtra);
  const freq = new Uint32Array(19);
  for (let i = 0; i < rleCount; i++) freq[rle[i]]++;
  const codeLengthLengths = new Uint8Array(19);
  codeLengths(freq, 19, 7, codeLengthLengths);
  let nCodeLengths = 19;
  while (nCodeLengths > 4 && codeLengthLengths[CODE_LENGTH_ORDER[nCodeLengths - 1]] === 0) nCodeLengths--;
  let headerBits = 5 + 5 + 4 + 3 * nCodeLengths;
  for (let s = 0; s < 19; s++) headerBits += freq[s] * (codeLengthLengths[s] + CODE_LENGTH_EXTRA[s]);
  return { literalLengths, distanceLengths, nLiterals, nDistances, codeLengthLengths, nCodeLengths, rle, rleExtra, rleCount, headerBits };
}

/** Bits of the symbols of `c` under the given code lengths, without the block header. */
function dataBits(c: Counts, literalLengths: Uint8Array, distanceLengths: Uint8Array): number {
  let bits = c.extraBits;
  for (let s = 0; s < LITERAL_CODES; s++) bits += c.literals[s] * literalLengths[s];
  for (let s = 0; s < DISTANCE_CODES; s++) bits += c.distances[s] * distanceLengths[s];
  return bits;
}

/** Stored blocks of `bytes` bytes: per block 3 header bits, up to 7 of padding, LEN and NLEN. */
const storedBits = (bytes: number): number => bytes * 8 + Math.max(1, Math.ceil(bytes / MAX_STORED)) * (3 + 7 + 32);

type Form = 'stored' | 'fixed' | 'dynamic';

/** The cheapest form of a block of the symbols `c` counts, covering `bytes` input bytes, and its size in bits. */
function cheapest(c: Counts, bytes: number): { form: Form; bits: number; codes: DynamicCodes | null } {
  const codes = dynamicCodes(c);
  const dynamic = 3 + codes.headerBits + dataBits(c, codes.literalLengths, codes.distanceLengths);
  const fixed = 3 + dataBits(c, FIXED.literals, FIXED.distances);
  const stored = storedBits(bytes);
  if (stored <= fixed && stored <= dynamic) return { form: 'stored', bits: stored, codes: null };
  return fixed <= dynamic ? { form: 'fixed', bits: fixed, codes: null } : { form: 'dynamic', bits: dynamic, codes };
}

/** The compressed stream, written least significant bit first. */
class BitWriter {
  out: Uint8Array;
  at = 0;
  acc = 0;
  count = 0;

  constructor(capacity: number) {
    this.out = new Uint8Array(capacity);
  }

  /** Room for `bytes` more bytes. */
  reserve(bytes: number): void {
    if (this.at + bytes + 8 <= this.out.length) return;
    const grown = new Uint8Array(Math.max(this.at + bytes + 8, this.out.length * 2));
    grown.set(this.out.subarray(0, this.at));
    this.out = grown;
  }

  /** Writes the low `n` bits of `v` (n ≤ 16); the room must be reserved. */
  put(v: number, n: number): void {
    this.acc |= v << this.count;
    this.count += n;
    while (this.count >= 8) {
      this.out[this.at++] = this.acc & 255;
      this.acc >>>= 8;
      this.count -= 8;
    }
  }

  /** Pads to a byte boundary with zero bits. */
  align(): void {
    if (this.count > 0) {
      this.out[this.at++] = this.acc & 255;
      this.acc = 0;
      this.count = 0;
    }
  }

  finish(): Uint8Array {
    this.align();
    return this.out.slice(0, this.at);
  }
}

function writeStored(w: BitWriter, data: Uint8Array, from: number, to: number, last: boolean): void {
  do {
    const length = Math.min(MAX_STORED, to - from), final = last && from + length === to;
    w.reserve(length + 8);
    w.put(final ? 1 : 0, 3);
    w.align();
    const out = w.out;
    out[w.at] = length & 255;
    out[w.at + 1] = length >> 8;
    out[w.at + 2] = ~length & 255;
    out[w.at + 3] = (~length >> 8) & 255;
    out.set(data.subarray(from, from + length), w.at + 4);
    w.at += 4 + length;
    from += length;
  } while (from < to);
}

/** Writes `symbols[from .. to)` and the end code with the given codes (bit-reversed); the room must be reserved. */
function writeSymbols(w: BitWriter, symbols: Uint32Array, from: number, to: number, literalCodes: Uint16Array, literalLengths: Uint8Array,
  distanceCodes: Uint16Array, distanceLengths: Uint8Array): void {
  const out = w.out;
  let at = w.at, acc = w.acc, count = w.count;
  for (let i = from; i <= to; i++) {
    let code: number, n: number;
    const s = i < to ? symbols[i] : END_OF_BLOCK, length = s >>> 16;
    if (length === 0) {
      code = literalCodes[s];
      n = literalLengths[s];
      acc |= code << count;
      count += n;
    } else {
      const lc = LENGTH_CODE[length], distance = s & 0xffff, dc = distanceCode(distance);
      acc |= literalCodes[257 + lc] << count;
      count += literalLengths[257 + lc];
      while (count >= 8) { out[at++] = acc & 255; acc >>>= 8; count -= 8; }
      n = LENGTH_EXTRA[lc];
      acc |= (length - LENGTH_BASE[lc]) << count;
      count += n;
      while (count >= 8) { out[at++] = acc & 255; acc >>>= 8; count -= 8; }
      acc |= distanceCodes[dc] << count;
      count += distanceLengths[dc];
      while (count >= 8) { out[at++] = acc & 255; acc >>>= 8; count -= 8; }
      acc |= (distance - DISTANCE_BASE[dc]) << count;
      count += DISTANCE_EXTRA[dc];
    }
    while (count >= 8) { out[at++] = acc & 255; acc >>>= 8; count -= 8; }
  }
  w.at = at;
  w.acc = acc;
  w.count = count;
}

/** Writes one block of `symbols[from .. to)`, which cover `data[start .. end)`, in the cheapest form. */
function writeBlock(w: BitWriter, data: Uint8Array, symbols: Uint32Array, from: number, to: number, start: number, end: number, last: boolean, c: Counts): void {
  const { form, bits, codes } = cheapest(c.count(symbols, from, to), end - start);
  if (form === 'stored') { writeStored(w, data, start, end, last); return; }
  w.reserve((bits >> 3) + 16);
  if (form === 'fixed') {
    w.put(last ? 3 : 2, 3);
    writeSymbols(w, symbols, from, to, FIXED_LITERAL_CODES, FIXED.literals, FIXED_DISTANCE_CODES, FIXED.distances);
    return;
  }
  const d = codes!;
  w.put(last ? 5 : 4, 3);
  w.put(d.nLiterals - 257, 5);
  w.put(d.nDistances - 1, 5);
  w.put(d.nCodeLengths - 4, 4);
  for (let i = 0; i < d.nCodeLengths; i++) w.put(d.codeLengthLengths[CODE_LENGTH_ORDER[i]], 3);
  const clCodes = reversedCodes(d.codeLengthLengths)!;
  for (let i = 0; i < d.rleCount; i++) {
    const s = d.rle[i];
    w.put(clCodes[s], d.codeLengthLengths[s]);
    if (s >= 16) w.put(d.rleExtra[i], CODE_LENGTH_EXTRA[s]);
  }
  writeSymbols(w, symbols, from, to, reversedCodes(d.literalLengths)!, d.literalLengths, reversedCodes(d.distanceLengths)!, d.distanceLengths);
}

/** Input bytes `symbols[from .. to)` stand for. */
function coveredBytes(symbols: Uint32Array, from: number, to: number): number {
  let bytes = 0;
  for (let i = from; i < to; i++) bytes += symbols[i] >>> 16 || 1;
  return bytes;
}

/**
 * Writes `symbols[from .. to)`, which cover `data[start .. end)`, as one block, or as the blocks of its two halves
 * when those cost fewer bits, deciding each half the same way. `bits` is the cost of the range as one block.
 */
function writeRange(w: BitWriter, data: Uint8Array, symbols: Uint32Array, from: number, to: number, start: number, end: number, last: boolean,
  c: Counts, bits: number): void {
  if (to - from >= 2 * MIN_BLOCK_SYMBOLS) {
    const mid = (from + to) >> 1, split = start + coveredBytes(symbols, from, mid);
    const left = cheapest(c.count(symbols, from, mid), split - start).bits, right = cheapest(c.count(symbols, mid, to), end - split).bits;
    if (left + right < bits) {
      writeRange(w, data, symbols, from, mid, start, split, false, c, left);
      writeRange(w, data, symbols, mid, to, split, end, last, c, right);
      return;
    }
  }
  writeBlock(w, data, symbols, from, to, start, end, last, c);
}

/** Writes the buffered `symbols[0 .. count)`, which cover `data[start .. end)`, as blocks (writeRange). */
function flushSymbols(w: BitWriter, data: Uint8Array, symbols: Uint32Array, count: number, start: number, end: number, last: boolean, c: Counts): void {
  writeRange(w, data, symbols, 0, count, start, end, last, c, cheapest(c.count(symbols, 0, count), end - start).bits);
}

/** The multiplier of the hash of three bytes (2^32 divided by the golden ratio, odd). */
const HASH_MULTIPLIER = 0x9e3779b1;

/**
 * Raw DEFLATE (RFC 1951) of `bytes`: `settings.level` 0 to 9 and `settings.memLevel` 1 to 9 as described at the top
 * of this file. Deterministic: the same bytes and settings give the same output.
 *
 * The match finder runs inline, its state in locals, because it is where the time goes. A symbol is a literal byte
 * (its value) or a match (length << 16 | distance).
 */
export function deflateRaw(bytes: Uint8Array, settings: DeflateSettings): Uint8Array {
  const { level, memLevel } = settings;
  if (!Number.isInteger(level) || level < 0 || level > 9) fail(`level ${level} is not an integer from 0 to 9`);
  if (!Number.isInteger(memLevel) || memLevel < 1 || memLevel > 9) fail(`memLevel ${memLevel} is not an integer from 1 to 9`);
  const n = bytes.length;
  const w = new BitWriter(Math.max(64, n + (n >> 3) + 64));
  if (level === 0) {
    writeStored(w, bytes, 0, n, true);
    return w.finish();
  }
  if (n === 0) {
    // One final block of fixed codes that holds only its end code.
    w.reserve(4);
    w.put(3, 3);
    w.put(FIXED_LITERAL_CODES[END_OF_BLOCK], FIXED.literals[END_OF_BLOCK]);
    return w.finish();
  }

  const { greedy, chain: maxChain, nice, lazy, good } = EFFORT[level];
  const shift = 32 - (memLevel + 7), mask = WINDOW - 1;
  const head = new Int32Array(1 << (memLevel + 7)).fill(-1), prev = new Int32Array(WINDOW);
  const limit = 1 << (memLevel + 6), symbols = new Uint32Array(limit), c = new Counts();
  let count = 0, start = 0, covered = 0;
  // The match at i − 1 (lazy levels), decided once position i has been searched.
  let pending = false, pendingLength = 0, pendingDistance = 0;
  for (let i = 0; i < n;) {
    let length = 0, distance = 0;
    if (i + MIN_MATCH <= n) {
      const h = Math.imul((bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2], HASH_MULTIPLIER) >>> shift;
      if (greedy || !pending || pendingLength < lazy) {
        // The longest match within the window longer than `better`, newest candidates first.
        const better = !greedy && pending && pendingLength >= MIN_MATCH ? pendingLength : MIN_MATCH - 1;
        const max = n - i < MAX_MATCH ? n - i : MAX_MATCH, stop = i - WINDOW;
        let best = better, chain = !greedy && pending && pendingLength >= good ? maxChain >> 2 : maxChain, candidate = head[h];
        const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
        while (best < max && candidate >= 0 && candidate >= stop && chain-- > 0) {
          if (bytes[candidate + best] === bytes[i + best] && bytes[candidate] === b0 && bytes[candidate + 1] === b1 && bytes[candidate + 2] === b2) {
            let k = 3;
            while (k < max && bytes[candidate + k] === bytes[i + k]) k++;
            if (k > best) {
              best = k;
              distance = i - candidate;
              if (k >= nice) break;
            }
          }
          const next = prev[candidate & mask];
          if (next >= candidate) break;
          candidate = next;
        }
        if (best > better && !(best === MIN_MATCH && distance > TOO_FAR)) length = best;
      }
      prev[i & mask] = head[h];
      head[h] = i;
    }

    if (greedy) {
      if (count === limit) { flushSymbols(w, bytes, symbols, count, start, covered, false, c); start = covered; count = 0; }
      if (length === 0) {
        symbols[count++] = bytes[i];
        covered++;
        i++;
        continue;
      }
      symbols[count++] = (length << 16) | distance;
      covered += length;
      const end = i + length;
      // Long matches are not entered position by position: it saves time where the data repeats.
      if (length <= lazy) {
        for (let j = i + 1; j < end && j + MIN_MATCH <= n; j++) {
          const hj = Math.imul((bytes[j] << 16) | (bytes[j + 1] << 8) | bytes[j + 2], HASH_MULTIPLIER) >>> shift;
          prev[j & mask] = head[hj];
          head[hj] = j;
        }
      }
      i = end;
      continue;
    }

    if (pending) {
      if (count === limit) { flushSymbols(w, bytes, symbols, count, start, covered, false, c); start = covered; count = 0; }
      if (pendingLength >= MIN_MATCH && length <= pendingLength) {
        symbols[count++] = (pendingLength << 16) | pendingDistance;
        covered += pendingLength;
        // Positions i − 1 and i are entered; the rest of the match is entered here.
        const end = i - 1 + pendingLength;
        for (let j = i + 1; j < end && j + MIN_MATCH <= n; j++) {
          const hj = Math.imul((bytes[j] << 16) | (bytes[j + 1] << 8) | bytes[j + 2], HASH_MULTIPLIER) >>> shift;
          prev[j & mask] = head[hj];
          head[hj] = j;
        }
        i = end;
        pending = false;
        continue;
      }
      symbols[count++] = bytes[i - 1];
      covered++;
    }
    pending = true;
    pendingLength = length;
    pendingDistance = distance;
    i++;
  }
  if (pending) {
    // The last position: too close to the end for a match.
    if (count === limit) { flushSymbols(w, bytes, symbols, count, start, covered, false, c); start = covered; count = 0; }
    symbols[count++] = bytes[n - 1];
    covered++;
  }
  flushSymbols(w, bytes, symbols, count, start, covered, true, c);
  return w.finish();
}
