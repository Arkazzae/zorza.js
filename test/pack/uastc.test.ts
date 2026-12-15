// The UASTC decoder (src/pack/uastc.ts) against the UASTC chapter of the Khronos Data Format Specification and against
// a black-box tool. Blocks of every mode are written here from the chapter's field tables, with random endpoints,
// weights, patterns and hint bits, and their texels are worked out from the chapter's own unquantisation and weight
// tables, its interpolation formula, and the ASTC partition function with the partition indices its transcoding
// section gives for each pattern: none of that is the decoder's code. The tool's files (test/pack/basis-vectors.ts)
// must decode to the tool's texels exactly with bit-replicated endpoints, as the packer decodes them; with the
// chapter's sRGB widening, within one step.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { astcPartition, colourUnquant, weightUnquant } from '../../src/pack/astc-decode.ts';
import { UASTC_SRGB_WIDENING, basisChannels, decodeBasisImage } from '../../src/pack/basis.ts';
import { readBasisKtx2, uastcBlocks } from '../../src/pack/basis-ktx2.ts';
import { resolveCodecs } from '../../src/pack/codecs.ts';
import {
  UASTC_PATTERNS_2, UASTC_PATTERNS_3, UASTC_PATTERNS_7, decodeUastc, decodeUastcBlock, newUastcBlock, parseUastcBlock,
} from '../../src/pack/uastc.ts';
import { BASIS_VECTORS } from './basis-vectors.ts';
import { encodeTestBasisKtx2 } from './basis-encode.ts';
import { mulberry32 } from './fixtures.ts';

// ---------------------------------------------------------------------------
// The chapter's tables

/** Mode index → [mode bits, their count] (table "UASTC Mode Index encoding"). */
const MODE_BITS: Record<number, [number, number]> = {
  11: [0x00, 2], 10: [0x02, 3], 12: [0x06, 3], 0: [0x01, 4], 18: [0x09, 4], 3: [0x03, 5], 7: [0x07, 5], 5: [0x0b, 5], 14: [0x0d, 5],
  9: [0x0f, 5], 4: [0x13, 5], 8: [0x17, 5], 6: [0x1b, 5], 2: [0x1d, 5], 13: [0x1f, 5], 16: [0x15, 6], 17: [0x25, 6], 1: [0x35, 6],
  15: [0x05, 7], 19: [0x45, 7],
};
/** num_ebits and num_wbits by mode. */
const EBITS: Record<number, number> = { 0: 6, 1: 8, 2: 4, 3: 2, 4: 3, 5: 8, 6: 5, 7: 3, 9: 4, 10: 4, 11: 4, 12: 6, 13: 8, 14: 8, 15: 8, 16: 8, 17: 8, 18: 5 };
const WBITS: Record<number, number> = { 0: 4, 1: 2, 2: 3, 3: 2, 4: 2, 5: 3, 6: 2, 7: 2, 9: 2, 10: 4, 11: 2, 12: 3, 13: 1, 14: 2, 15: 4, 16: 2, 17: 2, 18: 5 };
/** Where the weights start in each mode (the chapter's bit-by-bit summary). */
const WEIGHTS_AT: Record<number, number> = { 0: 65, 1: 69, 2: 73, 3: 89, 4: 89, 5: 68, 6: 66, 7: 89, 9: 97, 10: 65, 11: 66, 12: 81, 13: 94, 14: 92, 15: 62, 16: 98, 17: 61, 18: 49 };
/** The unquantised value (of 255) of each (trit or quint << ebits) | bits, by mode (the chapter's unquantisation data). */
const UNQ3 = [0, 255, 69, 186, 23, 232, 92, 163, 46, 209, 116, 139];
const UNQ47 = [0, 255, 32, 223, 65, 190, 97, 158, 6, 249, 39, 216, 71, 184, 104, 151, 13, 242, 45, 210, 78, 177, 110, 145, 19, 236, 52, 203, 84, 171, 117, 138, 26, 229, 58, 197, 91, 164, 123, 132];
const UNQ1011 = [0, 255, 16, 239, 32, 223, 48, 207, 65, 190, 81, 174, 97, 158, 113, 142, 5, 250, 21, 234, 38, 217, 54, 201, 70, 185, 86, 169, 103, 152, 119, 136,
  11, 244, 27, 228, 43, 212, 59, 196, 76, 179, 92, 163, 108, 147, 124, 131];
const UNQ6 = [0, 255, 8, 247, 16, 239, 24, 231, 32, 223, 40, 215, 48, 207, 56, 199, 64, 191, 72, 183, 80, 175, 88, 167, 96, 159, 104, 151, 112, 143, 120, 135,
  1, 254, 9, 246, 17, 238, 25, 230, 33, 222, 41, 214, 49, 206, 57, 198, 65, 190, 73, 182, 81, 174, 89, 166, 97, 158, 105, 150, 113, 142, 121, 134,
  3, 252, 11, 244, 19, 236, 27, 228, 35, 220, 43, 212, 51, 204, 59, 196, 67, 188, 75, 180, 83, 172, 91, 164, 99, 156, 107, 148, 115, 140, 123, 132,
  4, 251, 12, 243, 20, 235, 28, 227, 36, 219, 44, 211, 52, 203, 60, 195, 68, 187, 76, 179, 84, 171, 92, 163, 100, 155, 108, 147, 116, 139, 124, 131,
  6, 249, 14, 241, 22, 233, 30, 225, 38, 217, 46, 209, 54, 201, 62, 193, 70, 185, 78, 177, 86, 169, 94, 161, 102, 153, 110, 145, 118, 137, 126, 129];
const UNQ012 = [0, 255, 4, 251, 8, 247, 12, 243, 16, 239, 20, 235, 24, 231, 28, 227, 32, 223, 36, 219, 40, 215, 44, 211, 48, 207, 52, 203, 56, 199, 60, 195,
  64, 191, 68, 187, 72, 183, 76, 179, 80, 175, 84, 171, 88, 167, 92, 163, 96, 159, 100, 155, 104, 151, 108, 147, 112, 143, 116, 139, 120, 135, 124, 131,
  1, 254, 5, 250, 9, 246, 13, 242, 17, 238, 21, 234, 25, 230, 29, 226, 33, 222, 37, 218, 41, 214, 45, 210, 49, 206, 53, 202, 57, 198, 61, 194,
  65, 190, 69, 186, 73, 182, 77, 178, 81, 174, 85, 170, 89, 166, 93, 162, 97, 158, 101, 154, 105, 150, 109, 146, 113, 142, 117, 138, 121, 134, 125, 130,
  2, 253, 6, 249, 10, 245, 14, 241, 18, 237, 22, 233, 26, 229, 30, 225, 34, 221, 38, 217, 42, 213, 46, 209, 50, 205, 54, 201, 58, 197, 62, 193,
  66, 189, 70, 185, 74, 181, 78, 177, 82, 173, 86, 169, 90, 165, 94, 161, 98, 157, 102, 153, 106, 149, 110, 145, 114, 141, 118, 137, 122, 133, 126, 129];
const UNQ: Record<number, number[]> = { 0: UNQ012, 12: UNQ012, 3: UNQ3, 4: UNQ47, 7: UNQ47, 10: UNQ1011, 11: UNQ1011, 6: UNQ6 };
/** Weight expansion (the chapter's table, by num_wbits). */
const WEIGHT_UNQ: Record<number, number[]> = {
  1: [0, 64], 2: [0, 21, 43, 64], 3: [0, 9, 18, 27, 37, 46, 55, 64], 4: [0, 4, 8, 12, 17, 21, 25, 29, 35, 39, 43, 47, 52, 56, 60, 64],
  5: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 34, 36, 38, 40, 42, 44, 46, 48, 50, 52, 54, 56, 58, 60, 62, 64],
};
/** The ASTC partition index of each pattern (the chapter's section on transcoding to ASTC), by mode group. */
const ASTC_SEEDS = {
  2: [28, 20, 16, 29, 91, 9, 107, 72, 149, 204, 50, 114, 496, 17, 78, 39, 252, 828, 43, 156, 116, 210, 476, 273, 684, 359, 246, 195, 694, 524],
  3: [260, 74, 32, 156, 183, 15, 745, 0, 335, 902, 254],
  7: [36, 48, 61, 137, 161, 183, 226, 281, 302, 307, 479, 495, 593, 594, 605, 799, 812, 988, 993],
};
/** The anchor indices of each pattern (the chapter's anchor tables). */
const ANCHORS = {
  2: '0,2 0,3 1,0 0,3 7,0 0,2 3,0 7,0 0,11 2,0 0,7 11,0 3,0 8,0 0,4 12,0 1,0 8,0 0,1 0,2 0,4 8,0 1,0 0,2 4,0 0,1 4,0 1,0 4,0 1,0',
  3: '0,8,10 8,0,12 4,0,12 8,0,4 3,0,2 0,1,3 0,2,1 1,9,0 1,2,0 4,0,8 0,6,2',
  7: '0,4 0,2 2,0 0,7 8,0 0,1 0,3 0,1 2,0 0,1 0,8 2,0 0,1 0,7 12,0 2,0 9,0 0,2 4,0',
};
const SUBSETS: Record<number, number> = { 2: 2, 3: 3, 4: 2, 7: 2, 9: 2, 16: 2 };
const seedsOf = (mode: number): number[] => (mode === 3 ? ASTC_SEEDS[3] : mode === 7 ? ASTC_SEEDS[7] : ASTC_SEEDS[2]);

// ---------------------------------------------------------------------------
// Writing blocks from the chapter's field tables

class BlockBits {
  readonly bits: number[] = [];
  put(v: number, n: number): this {
    for (let i = 0; i < n; i++) this.bits.push((v >> i) & 1);
    return this;
  }
  bytes(): Uint8Array {
    assert.ok(this.bits.length <= 128, `${this.bits.length} bits`);
    const out = new Uint8Array(16);
    this.bits.forEach((b, i) => (out[i >> 3] |= b << (i & 7)));
    return out;
  }
}

interface BlockFields {
  mode: number;
  pat?: number;
  csel?: number;
  /** (trit or quint, bits) per endpoint, in the block's order. */
  endpoints: [number, number][];
  /** Plane 0's weights, then plane 1's. */
  weights: number[];
  /** A packed ET or EQ value to write in place of the one the endpoints give: [field, value]. */
  packedOverride?: [number, number];
}

const components = (mode: number): number => (mode === 18 ? 3 : mode >= 15 ? 2 : mode >= 9 ? 4 : 3);
const dual = (mode: number): boolean => mode === 6 || mode === 11 || mode === 13 || mode === 17;
const packedBits = (mode: number): { base: number; bits: number[] } | null =>
  mode === 0 ? { base: 3, bits: [8, 2] } : mode === 3 ? { base: 3, bits: [8, 8, 8, 5] } : mode >= 10 && mode <= 12 ? { base: 3, bits: [8, 5] }
    : mode === 6 ? { base: 5, bits: [7, 7] } : mode === 4 || mode === 7 ? { base: 5, bits: [7, 7, 7, 7] } : null;

/** A block with random hint bits; returns the block and where its weights start. */
function writeBlock(f: BlockFields, rand: () => number): { bytes: Uint8Array; weightsAt: number } {
  const m = f.mode, b = new BlockBits();
  const random = (n: number): number => Math.floor(rand() * (1 << n));
  b.put(...MODE_BITS[m]);
  // Configuration (table "Block configuration bits"); the hints get random values the decoder must skip.
  b.put(random(1), 1);
  if (m <= 7 || m === 9 || (m >= 13 && m <= 18)) b.put(random(1), 1);
  b.put(random(8), 8);
  if (m <= 9 || m >= 13) b.put(random(5), 5);
  if (m >= 9 && m <= 17) b.put(random(8), 8);
  if (m === 3) b.put(f.pat ?? 0, 4);
  if (m === 2 || m === 4 || m === 7 || m === 9 || m === 16) b.put(f.pat ?? 0, 5);
  if (m === 6 || m === 11 || m === 13) b.put(f.csel ?? 0, 2);
  const packed = packedBits(m);
  if (packed) {
    const per = packed.base === 3 ? 5 : 3;
    packed.bits.forEach((n, k) => {
      let v = 0;
      for (let d = per - 1; d >= 0; d--) v = v * packed.base + (f.endpoints[k * per + d]?.[0] ?? 0);
      if (f.packedOverride?.[0] === k) v = f.packedOverride[1];
      b.put(v, n);
    });
  }
  for (const [, bits] of f.endpoints) b.put(bits, EBITS[m]);
  const weightsAt = b.bits.length;
  const subsets = SUBSETS[m] ?? 1, planes = dual(m) ? 2 : 1;
  // A pattern past the table has no anchors (the block decodes to the error colour whatever follows).
  const anchors = subsets > 1 ? (ANCHORS[m === 3 ? 3 : m === 7 ? 7 : 2].split(' ')[f.pat ?? 0] ?? '0').split(',').map(Number) : [0];
  for (let t = 0; t < 16 && f.weights.length > 0; t++) {
    for (let p = 0; p < planes; p++) b.put(f.weights[p * 16 + t], anchors.includes(t) ? WBITS[m] - 1 : WBITS[m]);
  }
  return { bytes: b.bytes(), weightsAt };
}

/** The texels of a block worked out from the chapter: unquantisation and weight tables, the formula, ASTC partitions. */
function expectedTexels(f: BlockFields, srgb: boolean): number[] {
  const m = f.mode, ebits = EBITS[m];
  // Without trits or quints, the bits repeat from their top to fill 8 (5-bit abcde is abcdeabc); ebits is 4, 5 or 8.
  const unq = f.endpoints.map(([t, bits]) => (UNQ[m] ? UNQ[m][(t << ebits) | bits] : ebits === 8 ? bits : (bits << (8 - ebits)) | (bits >> (2 * ebits - 8))));
  const n = components(m), per = n * 2, subsets = SUBSETS[m] ?? 1;
  const widen = (e: number): number => (e << 8) | (srgb ? 0x80 : e);
  const plane2 = m === 17 ? 3 : dual(m) ? f.csel ?? 0 : -1;
  const out: number[] = [];
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const t = y * 4 + x, s = subsets > 1 ? astcPartition(seedsOf(m)[f.pat ?? 0], x, y, subsets, true) : 0;
      for (let c = 0; c < 4; c++) {
        let lo = 255, hi = 255;
        if (n === 2) { const k = c === 3 ? 2 : 0; lo = unq[s * per + k]; hi = unq[s * per + k + 1]; }
        else if (c < n) { lo = unq[s * per + c * 2]; hi = unq[s * per + c * 2 + 1]; }
        const w = WEIGHT_UNQ[WBITS[m]][f.weights[(c === plane2 ? 16 : 0) + t]];
        out.push(((widen(lo) * (64 - w) + widen(hi) * w + 32) >> 6) >> 8);
      }
    }
  }
  return out;
}

/** Random fields for a mode: endpoints within its range, weights with each anchor's top bit clear. */
function randomFields(mode: number, rand: () => number): BlockFields {
  const subsets = SUBSETS[mode] ?? 1, count = components(mode) * 2 * subsets, packed = packedBits(mode);
  const pat = subsets > 1 ? Math.floor(rand() * seedsOf(mode).length) : 0;
  const endpoints = Array.from({ length: count }, (): [number, number] => [packed ? Math.floor(rand() * packed.base) : 0, Math.floor(rand() * (1 << EBITS[mode]))]);
  const anchors = subsets > 1 ? ANCHORS[mode === 3 ? 3 : mode === 7 ? 7 : 2].split(' ')[pat].split(',').map(Number) : [0];
  const weights = Array.from({ length: 32 }, (_, i) => Math.floor(rand() * (1 << (anchors.includes(i % 16) ? WBITS[mode] - 1 : WBITS[mode]))));
  return { mode, pat, csel: Math.floor(rand() * 4), endpoints, weights };
}

const decodeOne = (bytes: Uint8Array, srgb: boolean): number[] => {
  const b = newUastcBlock(), out = new Uint8Array(64);
  parseUastcBlock(bytes, 0, b);
  decodeUastcBlock(b, srgb, out, 0, 16);
  return [...out];
};

// ---------------------------------------------------------------------------

test('the decoder\'s tables are the chapter\'s', () => {
  for (const [levels, table] of [[12, UNQ3], [40, UNQ47], [48, UNQ1011], [160, UNQ6], [192, UNQ012]] as const) assert.deepEqual([...colourUnquant(levels)], table, `${levels} values`);
  for (const [bits, table] of Object.entries(WEIGHT_UNQ)) assert.deepEqual([...weightUnquant(1 << Number(bits))], table, `${bits}-bit weights`);
  // Each pattern is the ASTC partition of its index, and its anchors are the first texel of each subset.
  for (const [group, patterns, subsets] of [[2, UASTC_PATTERNS_2, 2], [3, UASTC_PATTERNS_3, 3], [7, UASTC_PATTERNS_7, 2]] as const) {
    assert.equal(patterns.length, ASTC_SEEDS[group].length);
    patterns.forEach((p, i) => {
      let astc = '';
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) astc += astcPartition(ASTC_SEEDS[group][i], x, y, subsets, true);
      assert.equal(p, astc, `mode group ${group}, pattern ${i}`);
      assert.equal(Array.from({ length: subsets }, (_, s) => p.indexOf(String(s))).join(','), ANCHORS[group].split(' ')[i], `anchors of ${group}/${i}`);
    });
  }
  // Every 7-bit prefix names the mode the chapter's table gives it.
  const b = newUastcBlock(), block = new Uint8Array(16);
  for (let v = 0; v < 128; v++) {
    block[0] = v;
    parseUastcBlock(block, 0, b);
    const [bits, n] = MODE_BITS[b.mode];
    assert.equal(v & ((1 << n) - 1), bits, `prefix ${v.toString(2)} read as mode ${b.mode}`);
  }
});

test('blocks of every mode written from the chapter\'s fields decode to the texels its formulas give', () => {
  const rand = mulberry32(41);
  for (const mode of [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]) {
    for (let trial = 0; trial < 150; trial++) {
      const f = randomFields(mode, rand), { bytes, weightsAt } = writeBlock(f, rand);
      assert.equal(weightsAt, WEIGHTS_AT[mode], `mode ${mode}: the weights start where the chapter's summary puts them`);
      for (const srgb of [false, true]) assert.deepEqual(decodeOne(bytes, srgb), expectedTexels(f, srgb), `mode ${mode}, trial ${trial}, ${srgb ? 'sRGB' : 'linear'}`);
      // The parser keeps the fields a transcode to ASTC repacks.
      const b = newUastcBlock();
      parseUastcBlock(bytes, 0, b);
      assert.deepEqual([b.mode, b.pat, b.subsets, b.weightBits], [mode, f.pat, SUBSETS[mode] ?? 1, WBITS[mode]]);
      assert.deepEqual([...b.endpoints.subarray(0, b.endpointCount)], f.endpoints.map(([t, bits]) => (t << EBITS[mode]) | bits), `mode ${mode} endpoints`);
      assert.deepEqual([...b.weights.subarray(0, dual(mode) ? 32 : 16)], f.weights.slice(0, dual(mode) ? 32 : 16), `mode ${mode} weights`);
    }
  }
});

test('solid colours, the reserved mode and patterns past their table', () => {
  const rand = mulberry32(43);
  // Mode 8: R, G, B, A after the 5 mode bits, then ETC1 hints the decoder skips.
  const solid = new BlockBits().put(0x17, 5).put(12, 8).put(200, 8).put(77, 8).put(130, 8).put(0x1fffff, 21).bytes();
  for (const srgb of [false, true]) assert.deepEqual(decodeOne(solid, srgb), new Array(16).fill([12, 200, 77, 130]).flat());
  const error = new Array(16).fill([255, 0, 255, 255]).flat();
  assert.deepEqual(decodeOne(new BlockBits().put(0x45, 7).put(0x7fffffff, 31).bytes(), false), error, 'mode 19');
  for (const [mode, from, to] of [[3, 11, 15], [7, 19, 31], [2, 30, 31], [4, 30, 31], [9, 30, 31], [16, 30, 31]]) {
    for (let pat = from; pat <= to; pat++) {
      const { bytes } = writeBlock({ ...randomFields(mode, rand), pat, weights: [] }, rand);
      assert.deepEqual(decodeOne(bytes, false), error, `mode ${mode}, PAT ${pat}`);
    }
  }
});

test('packed trits and quints past their range read as the chapter\'s equations give them', () => {
  const rand = mulberry32(47);
  // ET 250: trits 1, 2, 1, 0, 0 by the chapter's modulus equations (250 % 3, (250 % 9) / 3, ...).
  const f0 = randomFields(0, rand), b0 = newUastcBlock();
  parseUastcBlock(writeBlock({ ...f0, packedOverride: [0, 250] }, rand).bytes, 0, b0);
  assert.deepEqual([...b0.endpoints.subarray(0, 5)].map((v) => v >> 6), [250 % 3, Math.floor((250 % 9) / 3), Math.floor((250 % 27) / 9), Math.floor((250 % 81) / 27), Math.floor((250 % 243) / 81)]);
  // EQ 127: quints 2, 0, 0.
  const f6 = randomFields(6, rand), b6 = newUastcBlock();
  parseUastcBlock(writeBlock({ ...f6, packedOverride: [1, 127] }, rand).bytes, 0, b6);
  assert.deepEqual([...b6.endpoints.subarray(3, 6)].map((v) => v >> 5), [127 % 5, Math.floor((127 % 25) / 5), Math.floor((127 % 125) / 25)]);
});

test('the tool\'s files decode to the tool\'s texels: exactly with bit-replicated endpoints, within a step with the sRGB widening', () => {
  const codecs = resolveCodecs();
  let files = 0, levels = 0;
  const modes = new Set<number>(), b = newUastcBlock();
  for (const v of BASIS_VECTORS.filter((x) => x.name.startsWith('uastc'))) {
    const bytes = Uint8Array.from(Buffer.from(v.ktx2, 'hex'));
    const k = readBasisKtx2(bytes, v.name);
    assert.equal(k.levels.length, v.levels.length, v.name);
    k.levels.forEach((l, i) => {
      const expected = Uint8Array.from(Buffer.from(v.levels[i], 'hex')), blocks = uastcBlocks(k, i, codecs, v.name);
      for (let o = 0; o < blocks.length; o += 16) { parseUastcBlock(blocks, o, b); modes.add(b.mode); }
      assert.deepEqual(basisChannels(decodeUastc(blocks, l.width, l.height, false), k), expected, `${v.name}, level ${i}`);
      const widened = basisChannels(decodeUastc(blocks, l.width, l.height, true), k);
      assert.ok(widened.every((x, j) => Math.abs(x - expected[j]) <= 1), `${v.name}, level ${i}: within a step`);
      levels++;
    });
    // The image the packer stores: level 0 with bit-replicated endpoints (UASTC_SRGB_WIDENING), the tool's texels.
    assert.equal(UASTC_SRGB_WIDENING, false);
    assert.deepEqual(decodeBasisImage(bytes, v.name, codecs).rgba, Uint8Array.from(Buffer.from(v.levels[0], 'hex')), v.name);
    files++;
  }
  assert.ok(files >= 13 && levels >= 16, `${files} files, ${levels} levels`);
  // Every mode the tool writes; 19, reserved, only from the specification (above).
  assert.deepEqual([...modes].sort((x, y) => x - y), Array.from({ length: 19 }, (_, m) => m));
});

test('the image follows the channel ids, KTXswizzle and KTXorientation', () => {
  // An 8 × 4 texture of two solid blocks, red-ish on the left and blue-ish on the right.
  const solid = (r: number, g: number, b: number, a: number): number[] => [...new BlockBits().put(0x17, 5).put(r, 8).put(g, 8).put(b, 8).put(a, 8).bytes()];
  const level = Uint8Array.from([...solid(200, 10, 20, 255), ...solid(5, 30, 220, 128)]);
  const image = (kvd: [string, string][]): number[] => [...decodeBasisImage(encodeTestBasisKtx2({ model: 166, channels: [3], width: 8, height: 4, levels: [level], kvd }), 'x', resolveCodecs()).rgba];
  const left = [200, 10, 20, 255], right = [5, 30, 220, 128];
  const rows = (a: number[], b: number[]): number[] => new Array(4).fill([...new Array(4).fill(a).flat(), ...new Array(4).fill(b).flat()]).flat();
  assert.deepEqual(image([]), rows(left, right));
  assert.deepEqual(image([['KTXorientation', 'lu']]), rows(right, left), 'mirrored left to right (rows are all alike)');
  assert.deepEqual(image([['KTXswizzle', 'bgr1']]), rows([20, 10, 200, 255], [220, 30, 5, 255]));
  assert.deepEqual(image([['KTXswizzle', 'a0r1']]), rows([255, 0, 200, 255], [128, 0, 5, 255]));
  // The channel ids: RGB opaque, RRR red alone, RRRG red and alpha as green, RG red and green; absent channels 0, alpha 255.
  const channels = (id: number): number[] => [...decodeBasisImage(encodeTestBasisKtx2({ model: 166, channels: [id], width: 8, height: 4, levels: [level] }), 'x', resolveCodecs()).rgba];
  assert.deepEqual(channels(0), rows([200, 10, 20, 255], [5, 30, 220, 255]), 'RGB');
  assert.deepEqual(channels(4), rows([200, 0, 0, 255], [5, 0, 0, 255]), 'RRR');
  assert.deepEqual(channels(5), rows([200, 255, 0, 255], [5, 128, 0, 255]), 'RRRG');
  assert.deepEqual(channels(6), rows([200, 10, 0, 255], [5, 30, 0, 255]), 'RG');
  // Rows top to bottom from 'ru': a texture whose two block rows differ.
  const tall = Uint8Array.from([...solid(1, 2, 3, 4), ...solid(9, 8, 7, 6)]);
  const flipped = decodeBasisImage(encodeTestBasisKtx2({ model: 166, channels: [3], width: 4, height: 8, levels: [tall], kvd: [['KTXorientation', 'ru']] }), 'x', resolveCodecs()).rgba;
  assert.deepEqual([...flipped.subarray(0, 4)], [9, 8, 7, 6]);
  assert.deepEqual([...flipped.subarray(16 * 4, 16 * 4 + 4)], [1, 2, 3, 4]);
});
