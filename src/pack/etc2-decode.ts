// Reference decoders for the blocks src/pack/etc2.ts writes, written from the ETC2 chapter of the Khronos Data Format
// Specification (RGB ETC2, RGBA ETC2, unsigned R11 and RG11 EAC) rather than from the encoder, so a test or a GPU
// check reads the blocks the way a device does. Every one of the 2^64 bit patterns is a valid block: the decoders
// refuse only a byte count that does not match the level's size.
//
// A block is 4 × 4 texels; a 64-bit word is read big-endian (the block's first byte holds bits 63..56). Texel (x, y)
// of a block is the specification's pixel x · 4 + y (a, b, c, d run down the first column).
//
// Output:
//   decodeEtc2Rgb, decodeEtc2Rgba: RGBA8, 4 bytes per texel, rows top to bottom (alpha 255 for RGB). The sRGB formats
//     decode to the same bytes; the device converts them to linear after.
//   decodeEacRg11: a Uint16Array of two values per texel, R then G, each the 11-bit value the specification defines:
//     0 to 2047, where 2047 is 1.0, so the device samples v / 2047. A device that widens the value to 16 bits by bit
//     replication, ((v << 5) | (v >> 6)) / 65535, differs from v / 2047 by less than 1 / 65535.

import { fail } from '../core/assert.ts';

/** The individual and differential modes' intensity tables: the small and the large modifier of each. */
const INTENSITY = [[2, 8], [5, 17], [9, 29], [13, 42], [18, 60], [24, 80], [33, 106], [47, 183]];
/** The T and H modes' distances. */
const DISTANCE = [3, 6, 11, 16, 23, 32, 41, 64];
/** EAC modifier tables, each read by a texel's 3-bit index from left to right. */
const EAC = [
  [-3, -6, -9, -15, 2, 5, 8, 14], [-3, -7, -10, -13, 2, 6, 9, 12], [-2, -5, -8, -13, 1, 4, 7, 12],
  [-2, -4, -6, -13, 1, 3, 5, 12], [-3, -6, -8, -12, 2, 5, 7, 11], [-3, -7, -9, -11, 2, 6, 8, 10],
  [-4, -7, -8, -11, 3, 6, 7, 10], [-3, -5, -8, -11, 2, 4, 7, 10], [-2, -6, -8, -10, 1, 5, 7, 9],
  [-2, -5, -8, -10, 1, 4, 7, 9], [-2, -4, -8, -10, 1, 3, 7, 9], [-2, -5, -7, -10, 1, 4, 6, 9],
  [-3, -4, -7, -10, 2, 3, 6, 9], [-1, -2, -3, -10, 0, 1, 2, 9], [-4, -6, -8, -9, 3, 5, 7, 8],
  [-3, -5, -7, -9, 2, 4, 6, 8],
];

const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);
/** A 3-bit two's-complement field. */
const signed3 = (v: number): number => (v >= 4 ? v - 8 : v);
const ext4 = (v: number): number => (v << 4) | v;
const ext5 = (v: number): number => (v << 3) | (v >> 2);
const ext6 = (v: number): number => (v << 2) | (v >> 4);
const ext7 = (v: number): number => (v << 1) | (v >> 6);

/** Bits 63..32 and 31..0 of the big-endian word at `o`. */
function word(bytes: Uint8Array, o: number): [number, number] {
  const hi = ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
  const lo = ((bytes[o + 4] << 24) | (bytes[o + 5] << 16) | (bytes[o + 6] << 8) | bytes[o + 7]) >>> 0;
  return [hi, lo];
}

/** The RGB block at `o` into `texel` (16 texels row by row, 4 bytes each; alpha is not written). */
function decodeRgbBlock(bytes: Uint8Array, o: number, texel: Uint8Array): void {
  const [hi, lo] = word(bytes, o);
  // Texel (x, y) is pixel i = 4x + y: the high bit of its index is bit 16 + i, the low bit bit i.
  const index = (x: number, y: number): number => (((lo >>> (16 + x * 4 + y)) & 1) << 1) | ((lo >>> (x * 4 + y)) & 1);
  const put = (x: number, y: number, r: number, g: number, b: number): void => {
    const t = (y * 4 + x) * 4;
    texel[t] = clamp255(r); texel[t + 1] = clamp255(g); texel[t + 2] = clamp255(b);
  };
  const flip = hi & 1;
  if ((hi & 2) === 0 || differential(hi)) {
    const base = [0, 0, 0, 0, 0, 0];
    if ((hi & 2) === 0) {
      // Individual: two 4-bit colours, R G B of subblock 1 at bits 63, 55, 47 and of subblock 2 four bits lower.
      for (let c = 0; c < 3; c++) {
        base[c] = ext4((hi >>> (28 - c * 8)) & 15);
        base[3 + c] = ext4((hi >>> (24 - c * 8)) & 15);
      }
    } else {
      // Differential: a 5-bit colour and a 3-bit signed difference to the second.
      for (let c = 0; c < 3; c++) {
        const v = (hi >>> (27 - c * 8)) & 31;
        base[c] = ext5(v);
        base[3 + c] = ext5(v + signed3((hi >>> (24 - c * 8)) & 7));
      }
    }
    const tables = [(hi >>> 5) & 7, (hi >>> 2) & 7];
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        // Flip 0: subblocks of 2 × 4 side by side (1 on the left); flip 1: of 4 × 2 on top of each other (1 on top).
        const s = (flip === 0 ? x : y) >> 1, [small, large] = INTENSITY[tables[s]];
        // Index 0 and 1 add the small and the large modifier, 2 and 3 subtract them.
        const k = index(x, y), m = k === 0 ? small : k === 1 ? large : k === 2 ? -small : -large;
        put(x, y, base[s * 3] + m, base[s * 3 + 1] + m, base[s * 3 + 2] + m);
      }
    }
    return;
  }
  const r = (hi >>> 27) & 31, dr = signed3((hi >>> 24) & 7);
  const g = (hi >>> 19) & 31, dg = signed3((hi >>> 16) & 7);
  if (r + dr < 0 || r + dr > 31 || g + dg < 0 || g + dg > 31) {
    // T (red overflows) or H (green overflows): four paint colours, each texel's index naming one.
    const paint: number[][] = [];
    if (r + dr < 0 || r + dr > 31) {
      const c1 = [ext4((((hi >>> 27) & 3) << 2) | ((hi >>> 24) & 3)), ext4((hi >>> 20) & 15), ext4((hi >>> 16) & 15)];
      const c2 = [ext4((hi >>> 12) & 15), ext4((hi >>> 8) & 15), ext4((hi >>> 4) & 15)];
      const d = DISTANCE[(((hi >>> 2) & 3) << 1) | (hi & 1)];
      paint.push(c1, c2.map((v) => v + d), c2, c2.map((v) => v - d));
    } else {
      const c1 = [ext4((hi >>> 27) & 15), ext4((((hi >>> 24) & 7) << 1) | ((hi >>> 20) & 1)), ext4((((hi >>> 19) & 1) << 3) | ((hi >>> 15) & 7))];
      const c2 = [ext4((hi >>> 11) & 15), ext4((hi >>> 7) & 15), ext4((hi >>> 3) & 15)];
      // The distance index's low bit is whether colour 1, as (R << 16) + (G << 8) + B, is at least colour 2.
      const v1 = (c1[0] << 16) + (c1[1] << 8) + c1[2], v2 = (c2[0] << 16) + (c2[1] << 8) + c2[2];
      const d = DISTANCE[(((hi >>> 2) & 1) << 2) | ((hi & 1) << 1) | (v1 >= v2 ? 1 : 0)];
      paint.push(c1.map((v) => v + d), c1.map((v) => v - d), c2.map((v) => v + d), c2.map((v) => v - d));
    }
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) { const p = paint[index(x, y)]; put(x, y, p[0], p[1], p[2]); }
    return;
  }
  // Planar (blue overflows): an origin and the colours at x = 4 and y = 4, in R6 G7 B6.
  const o0 = [
    ext6((hi >>> 25) & 63),
    ext7((((hi >>> 24) & 1) << 6) | ((hi >>> 17) & 63)),
    ext6((((hi >>> 16) & 1) << 5) | (((hi >>> 11) & 3) << 3) | ((hi >>> 7) & 7)),
  ];
  const h = [ext6((((hi >>> 2) & 31) << 1) | (hi & 1)), ext7((lo >>> 25) & 127), ext6((lo >>> 19) & 63)];
  const v = [ext6((lo >>> 13) & 63), ext7((lo >>> 6) & 127), ext6(lo & 63)];
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const c = [0, 1, 2].map((k) => (x * (h[k] - o0[k]) + y * (v[k] - o0[k]) + 4 * o0[k] + 2) >> 2);
      put(x, y, c[0], c[1], c[2]);
    }
  }
}

/** Whether a block whose D bit is 1 is in the differential mode: no channel's sum leaves 0..31. */
function differential(hi: number): boolean {
  for (let c = 0; c < 3; c++) {
    const s = ((hi >>> (27 - c * 8)) & 31) + signed3((hi >>> (24 - c * 8)) & 7);
    if (s < 0 || s > 31) return false;
  }
  return true;
}

/**
 * One EAC block at `o`: its 16 values row by row into `out` at `first`, `stride` apart. `eleven` reads it as R11 (0 to
 * 2047, multiplier 0 meaning the modifier unscaled), otherwise as the 8-bit alpha of RGBA ETC2 (multiplier 0 meaning 0).
 */
function decodeEacBlock(bytes: Uint8Array, o: number, eleven: boolean, out: Uint8Array | Uint16Array, first: number, stride: number): void {
  const [hi, lo] = word(bytes, o);
  const base = hi >>> 24, multiplier = (hi >>> 20) & 15, table = EAC[(hi >>> 16) & 15];
  for (let i = 0; i < 16; i++) {
    // Pixel i's index is bits 47 − 3i down to 45 − 3i; pixel f's (i = 5) spans the two halves.
    const shift = 45 - 3 * i;
    const k = shift >= 32 ? (hi >>> (shift - 32)) & 7 : shift <= 29 ? (lo >>> shift) & 7 : ((hi << (32 - shift)) | (lo >>> shift)) & 7;
    const value = eleven
      ? Math.min(2047, Math.max(0, base * 8 + 4 + (multiplier === 0 ? table[k] : table[k] * multiplier * 8)))
      : clamp255(base + table[k] * multiplier);
    const x = i >> 2, y = i & 3;
    out[first + (y * 4 + x) * stride] = value;
  }
}

function checkBlocks(blocks: Uint8Array, width: number, height: number, blockBytes: number, name: string): [number, number] {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    fail(`${name}: size ${width} × ${height} is not a positive whole number of texels`);
  }
  const bw = Math.ceil(width / 4), bh = Math.ceil(height / 4);
  if (blocks.length !== bw * bh * blockBytes) fail(`${name}: expected ${bw * bh * blockBytes} bytes, got ${blocks.length}`);
  return [bw, bh];
}

/** Copies the texels of block (bx, by) that lie inside the level from `texel` (16 texels, `n` values each). */
function place<T extends Uint8Array | Uint16Array>(texel: T, out: T, width: number, height: number, bx: number, by: number, n: number): void {
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const ox = bx * 4 + x, oy = by * 4 + y;
      if (ox >= width || oy >= height) continue;
      for (let c = 0; c < n; c++) out[(oy * width + ox) * n + c] = texel[(y * 4 + x) * n + c];
    }
  }
}

/** RGBA8 texels of a w × h level from its RGB ETC2 blocks (8 bytes each), alpha 255. */
export function decodeEtc2Rgb(blocks: Uint8Array, width: number, height: number): Uint8Array {
  const [bw, bh] = checkBlocks(blocks, width, height, 8, 'decodeEtc2Rgb');
  const out = new Uint8Array(width * height * 4), texel = new Uint8Array(64).fill(255);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      decodeRgbBlock(blocks, (by * bw + bx) * 8, texel);
      place(texel, out, width, height, bx, by, 4);
    }
  }
  return out;
}

/** RGBA8 texels of a w × h level from its RGBA ETC2 blocks (16 bytes each: the EAC alpha block, then the RGB block). */
export function decodeEtc2Rgba(blocks: Uint8Array, width: number, height: number): Uint8Array {
  const [bw, bh] = checkBlocks(blocks, width, height, 16, 'decodeEtc2Rgba');
  const out = new Uint8Array(width * height * 4), texel = new Uint8Array(64);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const o = (by * bw + bx) * 16;
      decodeEacBlock(blocks, o, false, texel, 3, 4);
      decodeRgbBlock(blocks, o + 8, texel);
      place(texel, out, width, height, bx, by, 4);
    }
  }
  return out;
}

/**
 * R and G of a w × h level from its RG11 EAC blocks (16 bytes each: the R11 block of red, then that of green), as the
 * 11-bit values the specification defines (0 to 2047 for 0.0 to 1.0), two per texel.
 */
export function decodeEacRg11(blocks: Uint8Array, width: number, height: number): Uint16Array {
  const [bw, bh] = checkBlocks(blocks, width, height, 16, 'decodeEacRg11');
  const out = new Uint16Array(width * height * 2), texel = new Uint16Array(32);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const o = (by * bw + bx) * 16;
      decodeEacBlock(blocks, o, true, texel, 0, 2);
      decodeEacBlock(blocks, o + 8, true, texel, 1, 2);
      place(texel, out, width, height, bx, by, 2);
    }
  }
  return out;
}
