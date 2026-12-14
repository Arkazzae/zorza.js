// UASTC LDR 4 × 4 blocks (KHR_DF_MODEL_UASTC), written from the UASTC chapter of the Khronos Data Format
// Specification: the block parser (parseUastcBlock), which gives every field a decode or a transcode to ASTC needs,
// and the texel decode (decodeUastcBlock, decodeUastc), apart from it. UASTC is a subset of ASTC 4 × 4: its endpoints
// unquantise as ASTC's do (colourUnquant and weightUnquant of astc-decode.ts) and its texels come from the ASTC
// interpolator.
//
// The layout of a block follows from the chapter's tables: the mode (2 to 7 bits, a prefix code), then the
// configuration fields each mode has (BC1, ETC and ETC2 hints, which a decode skips; the partition pattern PAT; the
// dual-plane channel CSEL), then the packed trits (ET, 8 bits for five, base 3) or quints (EQ, 7 bits for three,
// base 5), then num_ebits bits of each endpoint, then the weights of the 16 texels in raster order (both planes'
// weights of a texel together), one bit fewer at each subset's anchor texel. The chapter's bit-by-bit summary agrees.
//
// What decodes to the error colour (255, 0, 255, 255), as the chapter says: mode 19 (reserved) and a PAT past its
// mode's pattern table. Every other bit pattern is a block: a decoder reads trits and quints by division, so packed
// values past 242 or 124 are read as the chapter's equations give them.
//
// sRGB. The chapter widens each 8-bit endpoint to 16 bits by bit replication, or, "if sRGB conversion is enabled",
// as (e << 8) | 0x80, before interpolating; the texel is the top 8 bits of the result, and alpha is widened the same
// way. decodeUastc takes which as its `srgb` argument; basis.ts chooses for the images the packer stores.

import { colourUnquant, weightUnquant } from './astc-decode.ts';

/** Modes whose blocks have two (or three, mode 3) subsets. */
const SUBSETS = [1, 1, 2, 3, 2, 1, 1, 2, 1, 2, 1, 1, 1, 1, 1, 1, 2, 1, 1];
/** Endpoint bits below the trit or quint (num_ebits), by mode (8 is the solid colour). */
const EBITS = [6, 8, 4, 2, 3, 8, 5, 3, 0, 4, 4, 4, 6, 8, 8, 8, 8, 8, 5];
/** Weight bits (num_wbits), by mode. */
const WBITS = [4, 2, 3, 2, 2, 3, 2, 2, 0, 2, 4, 2, 3, 1, 2, 4, 2, 2, 5];
/** Values of the endpoint range, by mode: 2^ebits, or 3 or 5 times that with trits or quints. */
const ENDPOINT_LEVELS = [192, 256, 16, 12, 40, 256, 160, 40, 0, 16, 48, 48, 192, 256, 256, 256, 256, 256, 32];
/** Trits (ET) of modes 0, 3, 10, 11 and 12 and quints (EQ) of modes 4, 6 and 7: the bits of each packed field. */
const PACKED: Readonly<Record<number, readonly number[]>> = { 0: [8, 2], 3: [8, 8, 8, 5], 4: [7, 7, 7, 7], 6: [7, 7], 7: [7, 7, 7, 7], 10: [8, 5], 11: [8, 5], 12: [8, 5] };
const QUINTS = new Set([4, 6, 7]);
/** Endpoint components per subset: RGB for modes 0 to 7 and 18, RGBA for 9 to 14, LA (luminance, alpha) for 15 to 17. */
const COMPONENTS = [3, 3, 3, 3, 3, 3, 3, 3, 0, 4, 4, 4, 4, 4, 4, 2, 2, 2, 3];
/** Dual-plane modes. */
const DUAL = new Set([6, 11, 13, 17]);
/** Bits of the PAT field: 4 for mode 3, 5 for modes 2, 4, 7, 9 and 16. */
const PAT_BITS: Readonly<Record<number, number>> = { 2: 5, 3: 4, 4: 5, 7: 5, 9: 5, 16: 5 };

/** The mode of each 7-bit prefix, and its length: (mode << 3) | bits. */
const MODE_CODE = new Uint8Array(128);
{
  // Mode bits as the chapter's table lists them, bit 6 down to bit 0, x for bits the mode does not use.
  const codes: [string, number][] = [
    ['xxxxx00', 11], ['xxxx010', 10], ['xxxx110', 12], ['xxx0001', 0], ['xxx1001', 18], ['xx00011', 3], ['xx00111', 7], ['xx01011', 5],
    ['xx01101', 14], ['xx01111', 9], ['xx10011', 4], ['xx10111', 8], ['xx11011', 6], ['xx11101', 2], ['xx11111', 13], ['x010101', 16],
    ['x100101', 17], ['x110101', 1], ['0000101', 15], ['1000101', 19],
  ];
  for (let v = 0; v < 128; v++) {
    for (const [pattern, mode] of codes) {
      let match = true;
      for (let b = 0; b < 7; b++) if (pattern[6 - b] !== 'x' && Number(pattern[6 - b]) !== ((v >> b) & 1)) match = false;
      if (match) MODE_CODE[v] = (mode << 3) | (7 - pattern.lastIndexOf('x') - 1);
    }
  }
}

/** The 4 × 4 partition patterns: texel y · 4 + x's subset, per PAT (mode 7; modes 2, 4, 9 and 16; mode 3). */
export const UASTC_PATTERNS_7: readonly string[] = [
  '0000111100000000', '0010001000100010', '1100110010000000', '0000000100110011', '1111111100001111', '0100010001000100', '0001001111111111',
  '0111001100110011', '1100000000111100', '0111011100000000', '0000000011101110', '1100000000001100', '0111001100000000', '0000000111111111',
  '1111111111110110', '1100110011001000', '1111111110001000', '0011011011001000', '1111011100000000',
];
export const UASTC_PATTERNS_2: readonly string[] = [
  '0011001100110011', '0001000100010001', '1000100010001000', '0001001100110111', '1111111011101100', '0011011101111111', '1110110010000000',
  '1111111011001000', '0000000000010011', '1100100000000000', '0000000101111111', '1111111111101000', '1110100000000000', '1111111100000000',
  '0000111111111111', '1111111111110000', '1000111011111111', '1111111101110001', '0111001100010000', '0011000100000000', '0000100011001110',
  '1111111101110011', '1000110011001110', '0011000100010000', '1111011101110011', '0110011001100110', '1111000000001111', '1010101010101010',
  '1111000011110000', '1001001101101100',
];
export const UASTC_PATTERNS_3: readonly string[] = [
  '0000000011221122', '1111111100002222', '1111000000002222', '1111222200000000', '1120112011201120', '0112011201120112', '0211021102110211',
  '2000200021112111', '2012201220122012', '1111000022221111', '0022001100110022',
];

/** The pattern table of a multi-subset mode. */
export function uastcPatterns(mode: number): readonly string[] {
  return mode === 7 ? UASTC_PATTERNS_7 : mode === 3 ? UASTC_PATTERNS_3 : UASTC_PATTERNS_2;
}

/** A block as parseUastcBlock reads it. */
export interface UastcBlock {
  /** 0 to 19; 8 is the solid colour. */
  mode: number;
  /** Decodes to the error colour: mode 19, or a PAT past its table. */
  error: boolean;
  /** Mode 8: R, G, B, A. */
  readonly solid: Uint8Array;
  /** 1, 2 or 3. */
  subsets: number;
  /** The partition pattern (multi-subset modes), else 0. */
  pat: number;
  /** The channel on the second weight plane: 0 R, 1 G, 2 B, 3 A (CSEL; always 3 for mode 17); −1 with one plane. */
  plane2: number;
  /** Endpoint components per subset: 3 (RGB), 4 (RGBA) or 2 (luminance, alpha). */
  components: number;
  /** Values of the endpoint range (an ASTC colour range): 2^ebits, or 3 or 5 times that. */
  endpointLevels: number;
  /** The endpoints in the block's order (low, high of each component, subset by subset): (trit or quint << ebits) | bits. */
  readonly endpoints: Uint8Array;
  endpointCount: number;
  /** Weight bits (1 to 5): weights take 2^weightBits values. */
  weightBits: number;
  /** Plane 0's weights of the 16 texels (raster order), then plane 1's. */
  readonly weights: Uint8Array;
}

export function newUastcBlock(): UastcBlock {
  return {
    mode: 0, error: false, solid: new Uint8Array(4), subsets: 1, pat: 0, plane2: -1, components: 3, endpointLevels: 0,
    endpoints: new Uint8Array(18), endpointCount: 0, weightBits: 0, weights: new Uint8Array(32),
  };
}

/** The block being parsed as four little-endian 32-bit words (and a zero word after them). */
const words = new Uint32Array(5);

/** Bits at .. at + n − 1 (n ≤ 24) of the block in `words`, least significant first. */
function bitsOf(at: number, n: number): number {
  const i = at >> 5, s = at & 31;
  const v = s === 0 ? words[i] : (words[i] >>> s) | (words[i + 1] << (32 - s));
  return v & ((1 << n) - 1);
}

const trits = new Uint8Array(20), packedBits = new Uint16Array(4);

/** Reads the 16-byte block at bytes[o] into `out`. Every bit pattern is a block (see the top). */
export function parseUastcBlock(bytes: Uint8Array, o: number, out: UastcBlock): void {
  for (let i = 0; i < 4; i++) words[i] = bytes[o + i * 4] | (bytes[o + i * 4 + 1] << 8) | (bytes[o + i * 4 + 2] << 16) | (bytes[o + i * 4 + 3] << 24);
  const code = MODE_CODE[bytes[o] & 127], mode = code >> 3;
  let at = code & 7;
  out.mode = mode;
  out.error = mode === 19;
  if (out.error) return;
  if (mode === 8) {
    for (let c = 0; c < 4; c++) out.solid[c] = bitsOf(5 + c * 8, 8);
    return;
  }
  // Configuration: BC1H0, BC1H1, ETC1F, ETC1D, ETCI0, ETCI1, ETCBI, ETC2T, ETC2M, then PAT and CSEL.
  at += 1 + (mode <= 7 || mode === 9 || mode >= 13 ? 1 : 0) + 8 + (mode <= 9 || mode >= 13 ? 5 : 0) + (mode >= 9 && mode <= 17 ? 8 : 0);
  const subsets = SUBSETS[mode];
  out.subsets = subsets;
  out.pat = 0;
  if (subsets > 1) {
    out.pat = bitsOf(at, PAT_BITS[mode]);
    at += PAT_BITS[mode];
    if (out.pat >= uastcPatterns(mode).length) { out.error = true; return; }
  }
  out.plane2 = -1;
  if (mode === 6 || mode === 11 || mode === 13) { out.plane2 = bitsOf(at, 2); at += 2; }
  else if (mode === 17) out.plane2 = 3;
  // Endpoints: the packed trits or quints, then the low bits of each value.
  const components = COMPONENTS[mode], count = components * 2 * subsets, ebits = EBITS[mode];
  out.components = components;
  out.endpointCount = count;
  out.endpointLevels = ENDPOINT_LEVELS[mode];
  const packed = PACKED[mode];
  if (packed !== undefined) {
    const base = QUINTS.has(mode) ? 5 : 3, per = base === 5 ? 3 : 5;
    for (let k = 0; k < packed.length; k++) { packedBits[k] = bitsOf(at, packed[k]); at += packed[k]; }
    // ET = t4 · 81 + t3 · 27 + t2 · 9 + t1 · 3 + t0, and EQ = q2 · 25 + q1 · 5 + q0: digit i is (v / base^i) mod base.
    for (let i = 0; i < count; i++) {
      let v = packedBits[Math.floor(i / per)];
      for (let d = i % per; d > 0; d--) v = Math.floor(v / base);
      trits[i] = v % base;
    }
  }
  for (let i = 0; i < count; i++) {
    const bits = bitsOf(at, ebits);
    at += ebits;
    out.endpoints[i] = packed !== undefined ? (trits[i] << ebits) | bits : bits;
  }
  // Weights: texel by texel, plane 0 then plane 1; an anchor texel's weight has one bit fewer (its top bit is 0).
  const wbits = WBITS[mode], planes = DUAL.has(mode) ? 2 : 1;
  out.weightBits = wbits;
  const pattern = subsets > 1 ? uastcPatterns(mode)[out.pat] : null;
  for (let t = 0; t < 16; t++) {
    // The anchor of a subset is its first texel in raster order.
    const anchor = pattern === null ? t === 0 : pattern.indexOf(pattern[t]) === t;
    for (let p = 0; p < planes; p++) {
      const n = anchor ? wbits - 1 : wbits;
      out.weights[p * 16 + t] = bitsOf(at, n);
      at += n;
    }
  }
}

/** The error colour, (255, 0, 255, 255). */
const ERROR_RGBA = [255, 0, 255, 255];

const scratch = newUastcBlock();
/** Per subset and channel, the low and high endpoint widened to 16 bits (subset · 4 + channel). */
const lo16 = new Int32Array(12), hi16 = new Int32Array(12);
/** Each pattern's subsets as numbers, by mode group. */
const subsetsOf = new Map<readonly string[], Uint8Array[]>();
for (const table of [UASTC_PATTERNS_2, UASTC_PATTERNS_3, UASTC_PATTERNS_7]) subsetsOf.set(table, table.map((p) => Uint8Array.from(p, (ch) => Number(ch))));
const NO_PATTERN = new Uint8Array(16);

/**
 * The 16 texels of a parsed block into out[at ..] (RGBA8, 4 × 4 in raster order, `stride` bytes between rows of the
 * output). `srgb` widens the endpoints as an sRGB texture does (see the top). This is astcInterpolate (the ASTC
 * interpolator) with each endpoint widened once per block.
 */
export function decodeUastcBlock(b: UastcBlock, srgb: boolean, out: Uint8Array, at: number, stride: number): void {
  if (b.error || b.mode === 8) {
    const c = b.error ? ERROR_RGBA : b.solid;
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) for (let k = 0; k < 4; k++) out[at + y * stride + x * 4 + k] = c[k];
    return;
  }
  const table = colourUnquant(b.endpointLevels), wq = weightUnquant(1 << b.weightBits), per = b.components * 2;
  const widen = (e: number): number => (e << 8) | (srgb ? 0x80 : e);
  for (let s = 0; s < b.subsets; s++) {
    for (let c = 0; c < 4; c++) {
      // Channel c's endpoints: RGB(A) in order; LA gives R = G = B = L; without alpha, 255.
      const k = b.components === 2 ? (c === 3 ? 2 : 0) : c * 2, has = b.components === 2 || c < b.components;
      lo16[s * 4 + c] = widen(has ? table[b.endpoints[s * per + k]] : 255);
      hi16[s * 4 + c] = widen(has ? table[b.endpoints[s * per + k + 1]] : 255);
    }
  }
  const subsets = b.subsets > 1 ? (subsetsOf.get(uastcPatterns(b.mode)) as Uint8Array[])[b.pat] : NO_PATTERN;
  const plane2 = b.plane2, weights = b.weights;
  for (let t = 0; t < 16; t++) {
    const e = subsets[t] * 4, w0 = wq[weights[t]], w1 = plane2 >= 0 ? wq[weights[16 + t]] : w0;
    const o = at + (t >> 2) * stride + (t & 3) * 4;
    for (let c = 0; c < 4; c++) {
      const w = c === plane2 ? w1 : w0;
      out[o + c] = ((lo16[e + c] * (64 - w) + hi16[e + c] * w + 32) >> 6) >> 8;
    }
  }
}

/**
 * The RGBA8 texels of a w × h level from its UASTC blocks (16 bytes each, rows of blocks top to bottom), 4 bytes per
 * texel, rows top to bottom; `srgb` for an sRGB texture. The caller checks that `blocks` holds ⌈w/4⌉ · ⌈h/4⌉ blocks.
 */
export function decodeUastc(blocks: Uint8Array, width: number, height: number, srgb: boolean): Uint8Array {
  const bw = Math.ceil(width / 4), bh = Math.ceil(height / 4);
  const out = new Uint8Array(width * height * 4);
  // Whole blocks go straight to the output; the right and bottom edges through a 4 × 4 scratch block.
  const edge = new Uint8Array(64);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      parseUastcBlock(blocks, (by * bw + bx) * 16, scratch);
      const x0 = bx * 4, y0 = by * 4;
      if (x0 + 4 <= width && y0 + 4 <= height) { decodeUastcBlock(scratch, srgb, out, (y0 * width + x0) * 4, width * 4); continue; }
      decodeUastcBlock(scratch, srgb, edge, 0, 16);
      for (let y = 0; y < 4 && y0 + y < height; y++) {
        for (let x = 0; x < 4 && x0 + x < width; x++) out.set(edge.subarray(y * 16 + x * 4, y * 16 + x * 4 + 4), ((y0 + y) * width + x0 + x) * 4);
      }
    }
  }
  return out;
}
