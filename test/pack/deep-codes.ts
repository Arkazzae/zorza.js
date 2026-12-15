// Inputs that drive the packer's compressor (src/pack/deflate.ts) to its 15-bit code length limit, and a reader of
// what a raw DEFLATE stream declares, for test/pack/deflate.test.ts.
//
// A Huffman code is deepest when symbol counts fall slowly and steadily: with counts c_j falling by a ratio r from one
// symbol to the next, every symbol's count exceeds the sum of all rarer ones when r is above the golden ratio φ, so
// each merge takes the tree built so far and the next symbol, and the code is a chain as deep as the symbols are
// many. A depth of 16 needs counts from about r^16 down to 1, some thousands of symbols, which a block of the
// compressor holds (up to 2^(memLevel + 6) symbols: 32,768 at memLevel 9). Random or merely skewed data never gets
// there: literals spread over many byte values, and matches over many lengths and distances, flatten the tree.
// These inputs place every match themselves, so the counts of one code fall by r = 1.65 or 1.7 in every block:
//   - deepLengthCodes: after 256 distinct bytes, copies of substrings of them, back to back, the length of each
//     chosen so that length codes fall by r. A copy never continues into the next one (no pair of consecutive copies
//     repeats within the window), so each is one match of its length.
//   - deepDistanceCodes: 4-byte tokens, each followed by a breaker byte; a token after its first appearance repeats
//     the token g units back, so its match's distance is 5g, the gaps chosen so that distance codes fall by r.
//     Breakers stop a match at its token and keep one from starting at a breaker.
// The tests do not trust these intentions: they read the counts each block actually codes.

import { mulberry32 } from './fixtures.ts';

/** What one block of a raw DEFLATE stream declares and codes. */
export interface DeflateBlock {
  /** 0 stored, 1 fixed codes, 2 its own codes. */
  type: number;
  /** The code lengths it uses (a dynamic block's as its header declares them). */
  literalLengths: number[];
  distanceLengths: number[];
  /** How many times it codes each literal/length symbol (0 to 287) and each distance symbol (0 to 31). */
  literals: number[];
  distances: number[];
}

const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/**
 * Every block of a raw DEFLATE stream (RFC 1951 § 3.2), read bit by bit and independently of the packer's inflate: the
 * code lengths it declares and how often it codes each symbol. Codes are decoded canonically up to 15 bits; a code
 * the lengths do not define throws.
 */
export function readDeflateBlocks(data: Uint8Array): DeflateBlock[] {
  let pos = 0;
  const bit = (): number => {
    if (pos >> 3 >= data.length) throw new Error('the stream ends inside a block');
    const b = (data[pos >> 3] >> (pos & 7)) & 1;
    pos++;
    return b;
  };
  const bits = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++) v |= bit() << i;
    return v;
  };
  const decoder = (lengths: readonly number[]): (() => number) => {
    const perLength = new Array(16).fill(0), next = new Array(16).fill(0), symbols = new Map<number, number>();
    for (const l of lengths) if (l > 0) perLength[l]++;
    for (let l = 1, code = 0; l < 16; l++) { code = (code + perLength[l - 1]) << 1; next[l] = code; }
    lengths.forEach((l, s) => { if (l > 0) symbols.set(l * 65536 + next[l]++, s); });
    return () => {
      let code = 0;
      for (let l = 1; l <= 15; l++) {
        code = (code << 1) | bit();
        const s = symbols.get(l * 65536 + code);
        if (s !== undefined) return s;
      }
      throw new Error('a code the block does not define');
    };
  };
  const blocks: DeflateBlock[] = [];
  for (let last = 0; !last;) {
    last = bit();
    const block: DeflateBlock = { type: bits(2), literalLengths: [], distanceLengths: [], literals: new Array(288).fill(0), distances: new Array(32).fill(0) };
    blocks.push(block);
    if (block.type === 0) {
      pos = (pos + 7) & ~7;
      const length = bits(16);
      bits(16);
      pos += length * 8;
      continue;
    }
    if (block.type === 1) {
      block.literalLengths = [...new Array(144).fill(8), ...new Array(112).fill(9), ...new Array(24).fill(7), ...new Array(8).fill(8)];
      block.distanceLengths = new Array(32).fill(5);
    } else if (block.type === 2) {
      const nLiterals = bits(5) + 257, nDistances = bits(5) + 1, nCodeLengths = bits(4) + 4;
      const codeLengths = new Array(19).fill(0);
      for (let i = 0; i < nCodeLengths; i++) codeLengths[CODE_LENGTH_ORDER[i]] = bits(3);
      const read = decoder(codeLengths), lengths: number[] = [];
      while (lengths.length < nLiterals + nDistances) {
        const s = read();
        if (s < 16) lengths.push(s);
        else if (s === 16) lengths.push(...new Array(3 + bits(2)).fill(lengths[lengths.length - 1]));
        else lengths.push(...new Array(s === 17 ? 3 + bits(3) : 11 + bits(7)).fill(0));
      }
      block.literalLengths = lengths.slice(0, nLiterals);
      block.distanceLengths = lengths.slice(nLiterals);
    } else {
      throw new Error('block type 3');
    }
    const literal = decoder(block.literalLengths), distance = decoder(block.distanceLengths);
    for (;;) {
      const s = literal();
      block.literals[s]++;
      if (s === 256) break;
      if (s > 256) {
        bits(LENGTH_EXTRA[s - 257]);
        const d = distance();
        block.distances[d]++;
        bits(DISTANCE_EXTRA[d]);
      }
    }
  }
  return blocks;
}

/** The depth of an optimal Huffman code without a length limit for symbols counted `counts` (zeros left out). */
export function huffmanDepth(counts: readonly number[]): number {
  const weights = counts.filter((c) => c > 0).sort((a, b) => a - b), m = weights.length;
  if (m < 2) return m;
  const parent = new Array<number>(2 * m - 1);
  for (let leaf = 0, inner = m, next = m; next < 2 * m - 1; next++) {
    const take = (): number => (leaf < m && (inner >= next || weights[leaf] <= weights[inner]) ? leaf++ : inner++);
    const a = take(), b = take();
    weights[next] = weights[a] + weights[b];
    parent[a] = parent[b] = next;
  }
  let deepest = 0;
  for (let s = 0; s < m; s++) {
    let depth = 0;
    for (let n = s; n !== 2 * m - 2; n = parent[n]) depth++;
    deepest = Math.max(deepest, depth);
  }
  return deepest;
}

/** Smooth weighted round robin over `n` choices with weights ratio^-j: any run of picks holds each in proportion, within one. */
function fallingPicks(n: number, ratio: number): { owed: () => number[]; took: (j: number) => void } {
  const weights = Array.from({ length: n }, (_, j) => ratio ** -j), credit = new Array<number>(n).fill(0);
  const total = weights.reduce((a, b) => a + b, 0);
  return {
    /** Adds this step's credit; the choices owed a pick, the most owed first. */
    owed: () => {
      for (let j = 0; j < n; j++) credit[j] += weights[j];
      return [...credit.keys()].filter((j) => credit[j] > 0).sort((a, b) => credit[b] - credit[a]);
    },
    took: (j) => { credit[j] -= total; },
  };
}

/**
 * About 283 KB in which the matches' length codes (symbols 258 to 279, lengths 4 to 98) fall by 1.65 from one code to
 * the next in every block: blocks of 8,192 matches and more need a literal/length code deeper than 15 bits.
 */
export function deepLengthCodes(copies = 50_000): Uint8Array {
  const rand = mulberry32(1), codes = 22;
  const seed = Uint8Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [seed[i], seed[j]] = [seed[j], seed[i]]; }
  const picks = fallingPicks(codes, 1.65);
  const out: number[] = [...seed];
  // A copy's (end of the last copy, start of this one) in seed positions, by where it was last written.
  const pairs = new Map<number, number>();
  let lastSeed = 0, end = -1;
  for (let n = 0; n < copies; n++) {
    // The seed again before the last one leaves the 32 KiB window: every substring stays within reach whole.
    if (out.length - lastSeed > 30_000) { lastSeed = out.length; out.push(...seed); end = -1; }
    const j = picks.owed()[0];
    picks.took(j);
    const length = LENGTH_BASE[1 + j];
    for (;;) {
      const start = Math.floor(rand() * (257 - length)), key = end * 512 + start, at = pairs.get(key);
      if (start === end || (at !== undefined && out.length - at < 33_000)) continue;
      pairs.set(key, out.length);
      for (let i = 0; i < length; i++) out.push(seed[start + i]);
      end = start + length;
      break;
    }
  }
  return Uint8Array.from(out);
}

/**
 * About 250 KB of 4-byte tokens and breakers in which the matches' distance codes (6 to 29) fall by 1.7 from one code
 * to the next in every block: its full blocks need a distance code deeper than 15 bits.
 */
export function deepDistanceCodes(units = 50_000): Uint8Array {
  const rand = mulberry32(2), first = 6, codes = 24, unit = 5, window = Math.ceil(32_768 / unit) + 2;
  // Every 24th unit is kept for the codes from 12 on: so far back, few units are still unrepeated otherwise.
  const reserve = 24, far = 12;
  const picks = fallingPicks(codes, 1.7);
  const vocabulary: Uint8Array[] = [], tokens: number[] = [], breakers: number[] = [];
  const lastAt = new Map<number, number>(), seen = new Map<number, number[]>();
  const stamp = new Int32Array(256);
  let stamps = 0;
  const fresh = (): number => vocabulary.push(Uint8Array.from({ length: 4 }, () => Math.floor(rand() * 256))) - 1;
  // A breaker after the last token and before `next`: unlike what followed the last token and what preceded `next`
  // anywhere within the window, or -1 when no byte is left.
  const breakerBefore = (next: number): number => {
    const cur = tokens.length - 1;
    let banned = 0;
    stamps++;
    const ban = (b: number): void => { if (stamp[b] !== stamps) { stamp[b] = stamps; banned++; } };
    for (const at of seen.get(tokens[cur]) ?? []) if (at !== cur && cur - at < window) ban(breakers[at]);
    for (const at of seen.get(next) ?? []) if (at > 0 && cur - at < window) ban(breakers[at - 1]);
    if (banned === 256) return -1;
    for (;;) { const b = Math.floor(rand() * 256); if (stamp[b] !== stamps) return b; }
  };
  const push = (token: number): void => {
    tokens.push(token);
    lastAt.set(token, tokens.length - 1);
    let list = seen.get(token);
    if (list === undefined) seen.set(token, (list = []));
    list.push(tokens.length - 1);
    let old = 0;
    while (old < list.length && tokens.length - 1 - list[old] > window) old++;
    list.splice(0, old);
  };
  push(fresh());
  while (tokens.length < units) {
    let next = -1, breaker = -1;
    for (const j of picks.owed()) {
      const code = first + j, lo = Math.ceil(DISTANCE_BASE[code] / unit), hi = Math.floor((DISTANCE_BASE[code] + (1 << DISTANCE_EXTRA[code]) - 1) / unit);
      for (let g = lo; g <= hi && next < 0; g++) {
        const at = tokens.length - g;
        if (at < 0) break;
        if (lastAt.get(tokens[at]) !== at || (at % reserve === 0 && code < far)) continue;
        const b = breakerBefore(tokens[at]);
        if (b >= 0) { next = tokens[at]; breaker = b; picks.took(j); }
      }
      if (next >= 0) break;
    }
    if (next < 0) {
      next = fresh();
      breaker = Math.max(0, breakerBefore(next));
    }
    breakers[tokens.length - 1] = breaker;
    push(next);
  }
  breakers[tokens.length - 1] = 0;
  const out = new Uint8Array(tokens.length * unit);
  tokens.forEach((t, i) => { out.set(vocabulary[t], i * unit); out[i * unit + 4] = breakers[i]; });
  return out;
}
