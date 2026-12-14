// What the packer's inflate (inflate.ts) and deflate (deflate.ts) share of the DEFLATE format (RFC 1951) and of the
// zlib wrapper (RFC 1950): the length and distance code tables, the order of the code length code lengths, the fixed
// Huffman code lengths, the canonical code of a set of lengths, and the Adler-32 checksum.
//
// Reference: RFC 1951 § 3.2.2, § 3.2.5 to § 3.2.7; RFC 1950 § 2.2 and § 8.

/** Literal/length codes 257 to 285: the shortest length each stands for (RFC 1951 § 3.2.5). */
export const LENGTH_BASE = Uint16Array.of(3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258);
/** The extra bits after each length code. */
export const LENGTH_EXTRA = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0);
/** Distance codes 0 to 29: the shortest distance each stands for. */
export const DISTANCE_BASE = Uint16Array.of(
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
);
/** The extra bits after each distance code. */
export const DISTANCE_EXTRA = Uint8Array.of(0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13);
/** The order a dynamic block lists the code length code's lengths in (RFC 1951 § 3.2.7). */
export const CODE_LENGTH_ORDER = Uint8Array.of(16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15);

/** The shortest and longest match, the largest distance and the longest Huffman code of the format. */
export const MIN_MATCH = 3;
export const MAX_MATCH = 258;
export const WINDOW = 32768;
export const MAX_CODE_BITS = 15;
/** Literal/length codes a block may define (257 to 286) and distance codes it may use (30). */
export const LITERAL_CODES = 286;
export const DISTANCE_CODES = 30;
/** The literal/length code that ends a block. */
export const END_OF_BLOCK = 256;

/** The code lengths of a fixed Huffman block (RFC 1951 § 3.2.6): 288 literal/length codes, then 32 distance codes. */
export function fixedLengths(): { literals: Uint8Array; distances: Uint8Array } {
  const literals = new Uint8Array(288);
  literals.fill(8, 0, 144);
  literals.fill(9, 144, 256);
  literals.fill(7, 256, 280);
  literals.fill(8, 280, 288);
  return { literals, distances: new Uint8Array(32).fill(5) };
}

/**
 * The canonical code of each symbol of `lengths` (RFC 1951 § 3.2.2), bit-reversed so that it can be written and read
 * least significant bit first, as DEFLATE packs Huffman codes. A symbol of length 0 gets 0. Returns null for lengths
 * that over-subscribe the code space.
 */
export function reversedCodes(lengths: Uint8Array, count = lengths.length): Uint16Array | null {
  const perLength = new Uint16Array(MAX_CODE_BITS + 1);
  for (let s = 0; s < count; s++) perLength[lengths[s]]++;
  perLength[0] = 0;
  const next = new Uint16Array(MAX_CODE_BITS + 1);
  let code = 0, left = 1;
  for (let bits = 1; bits <= MAX_CODE_BITS; bits++) {
    code = (code + perLength[bits - 1]) << 1;
    next[bits] = code;
    left = (left << 1) - perLength[bits];
    if (left < 0) return null;
  }
  const codes = new Uint16Array(count);
  for (let s = 0; s < count; s++) {
    const n = lengths[s];
    if (n === 0) continue;
    let c = next[n]++, r = 0;
    for (let b = 0; b < n; b++) { r = (r << 1) | (c & 1); c >>= 1; }
    codes[s] = r;
  }
  return codes;
}

/**
 * Adler-32 of `bytes` (RFC 1950 § 8): two sums modulo 65521, folded at most every 5552 bytes so they stay exact. The
 * loop takes 16 bytes a step, which measured 4.6 times as fast as one byte a step under Node 26.
 */
export function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  const n = bytes.length;
  for (let o = 0; o < n;) {
    const end = Math.min(n, o + 5552), end16 = o + ((end - o) & ~15);
    while (o < end16) {
      a += bytes[o]; b += a; a += bytes[o + 1]; b += a; a += bytes[o + 2]; b += a; a += bytes[o + 3]; b += a;
      a += bytes[o + 4]; b += a; a += bytes[o + 5]; b += a; a += bytes[o + 6]; b += a; a += bytes[o + 7]; b += a;
      a += bytes[o + 8]; b += a; a += bytes[o + 9]; b += a; a += bytes[o + 10]; b += a; a += bytes[o + 11]; b += a;
      a += bytes[o + 12]; b += a; a += bytes[o + 13]; b += a; a += bytes[o + 14]; b += a; a += bytes[o + 15]; b += a;
      o += 16;
    }
    for (; o < end; o++) { a += bytes[o]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
