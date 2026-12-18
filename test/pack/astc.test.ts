// ASTC for the compressed texture variants of a pack (src/pack/astc.ts, astc-decode.ts). The decoder is checked on
// blocks built by hand from the specification, with texels worked out by hand from its formulas, and on blocks the
// reference tool (KTX-Software 4.4.2) made from our own images, whose texels its own decoder gave (test/pack/astc-vectors.ts,
// which a GPU page also uploads: the device is the judge where a decoder and an encoder share one reading). The
// encoder is checked through the decoder: quality bounds on colour, alpha and normal maps, exact one-colour blocks and
// alphas, levels that do not fill their blocks, and determinism.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  ASTC_FOOTPRINTS, astcBlockMode, astcEndpoints, astcFloat16, astcInfill, astcPartition, colourUnquant, decodeAstc, decodeAstcBlock, inspectAstcBlock,
  iseDecode, QUINT_TABLE, TRIT_TABLE, weightUnquant,
} from '../../src/pack/astc-decode.ts';
import { astcTableProbes, encodeAstc, setAstcTableSlots } from '../../src/pack/astc.ts';
import { mipChain } from '../../src/pack/mips.ts';
import { normalMapFromHeight } from '../../src/render/normal-map.ts';
import { ASTC_HAND_BLOCKS, ASTC_VECTORS, astcHexBytes, composeAstcBlock, iseEncodeBits } from './astc-vectors.ts';

const MAGENTA8 = [255, 0, 255, 255], MAGENTA16 = [0xffff, 0, 0xffff, 0xffff];

function hand(name: string): Uint8Array {
  const v = ASTC_HAND_BLOCKS.find((b) => b.name === name);
  if (!v) throw new Error(`no hand-built block ${name}`);
  return v.block;
}

function texel(out: ArrayLike<number>, i: number): number[] {
  return [out[i * 4], out[i * 4 + 1], out[i * 4 + 2], out[i * 4 + 3]];
}

test('unquantisation refuses zero-bit patterns and oversized tables before trying to expand them', () => {
  for (const levels of [1, 0, 0.5, 512, 2 ** 32, Infinity]) {
    assert.throws(() => colourUnquant(levels), /iseRange: expected 2 to 256 values/);
    assert.throws(() => weightUnquant(levels), /iseRange: expected 2 to 256 values/);
  }
});

test('a vector asking for an absent code stops at the end of the trit or quint table', () => {
  assert.throws(() => iseEncodeBits([3], 3), /no trit code/);
  assert.throws(() => iseEncodeBits([5], 5), /no quint code/);
});

test('integer sequence decoding unpacks trits and quints as the specification\'s bit manipulation does', () => {
  // One packed value per branch of the trit procedure: T[4:2] = 111; T[6:5] = 11 with C[1:0] = 11; C[3:2] = 11; neither.
  const trits = (T: number) => [...TRIT_TABLE.subarray(T * 5, T * 5 + 5)];
  assert.deepEqual(trits(0x1c), [0, 0, 0, 2, 2]);
  assert.deepEqual(trits(0xe3), [0, 0, 2, 1, 2]);
  assert.deepEqual(trits(0x0e), [2, 2, 2, 0, 0]);
  assert.deepEqual(trits(0x49), [1, 2, 0, 2, 0]);
  // And for quints: Q[2:1] = 11 with Q[6:5] = 00; Q[2:1] = 11 otherwise; C[2:0] = 101; neither.
  const quints = (Q: number) => [...QUINT_TABLE.subarray(Q * 3, Q * 3 + 3)];
  assert.deepEqual(quints(0x06), [4, 4, 0]);
  assert.deepEqual(quints(0x66), [0, 0, 4]);
  assert.deepEqual(quints(0x2d), [1, 4, 1]);
  assert.deepEqual(quints(0x13), [3, 2, 0]);
  // Every combination of five trits and of three quints has a packed value.
  assert.equal(new Set(Array.from({ length: 256 }, (_, T) => trits(T).join())).size, 243);
  assert.equal(new Set(Array.from({ length: 128 }, (_, Q) => quints(Q).join())).size, 125);

  // Five values of 0..11 (a trit and 2 bits each): 5, 11, 0, 7, 9 are trits 1 2 0 1 2 (T = 0xe9) over 1, 3, 0, 3, 1,
  // laid out m0 T1:0 m1 T3:2 m2 T4 m3 T6:5 m4 T7.
  const tStream = new Uint8Array([1, 0, 1, 0, 1, 1, 0, 1, 0, 0, 0, 1, 1, 1, 1, 1, 0, 1]);
  const out = new Uint8Array(5);
  iseDecode(tStream, 0, 18, 5, 12, out);
  assert.deepEqual([...out], [5, 11, 0, 7, 9]);
  // Two values take 2 · 2 + ⌈2 · 8 / 5⌉ = 8 bits; the bits past them read as 0.
  const two = new Uint8Array(2);
  iseDecode(tStream, 0, 8, 2, 12, two);
  assert.deepEqual([...two], [5, 11]);
  // Three values of 0..9 (a quint and 1 bit each): 9, 4, 7 are quints 4 2 3 (Q = 0x74) over 1, 0, 1, laid out m0 Q2:0 m1 Q4:3 m2 Q6:5.
  const qStream = new Uint8Array([1, 0, 0, 1, 0, 0, 1, 1, 1, 1]);
  const q = new Uint8Array(3);
  iseDecode(qStream, 0, 10, 3, 10, q);
  assert.deepEqual([...q], [9, 4, 7]);
});

test('colour and weight values unquantise by bit replication and by the trit and quint procedures', () => {
  // 0..5: a trit and a bit; C = 204, B = 0: 0, 255, 51, 204, 102, 153 (the multiples of 51, interleaved).
  assert.deepEqual([...colourUnquant(6)], [0, 255, 51, 204, 102, 153]);
  // 0..9, stored 7 (quint 3, bit 1): 3 · 113 = 339, ^ 0x1ff = 172, 0x80 | 172 >> 2 = 171.
  assert.equal(colourUnquant(10)[7], 171);
  // 0..19, stored 6 (quint 1, bits 10): B = b0000bb00 = 268, 54 + 268 = 322 >> 2 = 80; stored 13: 3 · 54 ^ 0x1ff = 349 → 215.
  assert.equal(colourUnquant(20)[6], 80);
  assert.equal(colourUnquant(20)[13], 215);
  // Bits only: 3-bit 101 repeats to 10110110.
  assert.equal(colourUnquant(8)[5], 0b10110110);
  assert.deepEqual([...colourUnquant(256)].slice(0, 4), [0, 1, 2, 3]);
  // Every colour range takes as many distinct values from 0 to 255, each within 1.25 of even steps (the shifts round).
  for (const levels of [6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 160, 192, 256]) {
    const sorted = [...colourUnquant(levels)].sort((a, b) => a - b);
    assert.equal(new Set(sorted).size, levels);
    sorted.forEach((v, k) => assert.ok(Math.abs(v - (k * 255) / (levels - 1)) <= 1.25, `${levels} levels: ${k} → ${v}`));
  }
  // Weights, to 0..64: 0..2 and 0..4 by table; 0..5 by the trit procedure (C = 50): 0, 64, 12, 52, 25, 39.
  assert.deepEqual([...weightUnquant(3)], [0, 32, 64]);
  assert.deepEqual([...weightUnquant(5)], [0, 16, 32, 48, 64]);
  assert.deepEqual([...weightUnquant(6)], [0, 64, 12, 52, 25, 39]);
  // Bits only, repeated to 6 bits and 33..63 moved up by 1: 2-bit 1 is 010101 = 21, 2 is 101010 = 42 → 43.
  assert.deepEqual([...weightUnquant(4)], [0, 21, 43, 64]);
  assert.deepEqual([...weightUnquant(2)], [0, 64]);
  for (const levels of [2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32]) {
    const sorted = [...weightUnquant(levels)].sort((a, b) => a - b);
    assert.equal(new Set(sorted).size, levels);
    sorted.forEach((v, k) => assert.ok(Math.abs(v - (k * 64) / (levels - 1)) <= 1.35, `${levels} weight levels: ${k} → ${v}`));
  }
});

test('the block mode gives the weight grid of each row of the 2D table, and reserves the rest', () => {
  const mode = (m: number) => { const b = astcBlockMode(m); return b && [b.gridWidth, b.gridHeight, b.weightLevels, b.dualPlane]; };
  assert.deepEqual(mode(0x42), [4, 4, 4, false]); // W+4 × H+2, ρ = 100
  assert.deepEqual(mode(22), [8, 2, 5, false]); // W+8 × H+2, ρ = 101
  assert.deepEqual(mode(201), [4, 9, 2, false]); // W+2 × H+8, ρ = 010
  assert.deepEqual(mode(201 | 0x200), [4, 9, 10, false]); // the same with P = 1
  assert.deepEqual(mode(255), [5, 7, 8, false]); // W+2 × H+6 (bit 8 clear), ρ = 111
  assert.deepEqual(mode(255 | 0x400), [5, 7, 8, true]); // dual plane
  assert.deepEqual(mode(398), [3, 2, 4, false]); // W+2 × H+2 (bit 8 set)
  assert.deepEqual(mode(120), [12, 5, 5, false]); // 12 × H+2, ρ in bits 4, 3, 2
  assert.deepEqual(mode(132), [2, 12, 2, false]); // W+2 × 12
  assert.deepEqual(mode(412), [6, 10, 8, false]);
  assert.deepEqual(mode(412 | 0x200), [6, 10, 32, false]);
  assert.deepEqual(mode(420), [10, 6, 2, false]);
  assert.deepEqual(mode(1384), [9, 8, 4, false]); // W+6 × H+6, H in bits 10 and 9: no P, no dual plane
  assert.equal(mode(0x000), null); // bits 3..0 all 0
  assert.equal(mode(0x1c4), null); // bits 8..6 all 1 and bits 1..0 clear, not a void extent
  assert.equal(mode(0x1fc), null); // the void extent's pattern is not a weight grid
});

test('each LDR colour endpoint mode decodes its values as the specification lists, and the HDR modes do not', () => {
  const ends = (cem: number, v: number[]) => { const e = new Int32Array(8); assert.ok(astcEndpoints(cem, v, 0, e)); return [[...e.subarray(0, 4)], [...e.subarray(4)]]; };
  assert.deepEqual(ends(0, [20, 230]), [[20, 20, 20, 255], [230, 230, 230, 255]]);
  // Mode 1: L0 = (v0 >> 2) | (v1 & 0xc0), L1 = L0 + (v1 & 0x3f), at most 255.
  assert.deepEqual(ends(1, [0x80, 0xc5]), [[224, 224, 224, 255], [229, 229, 229, 255]]);
  assert.deepEqual(ends(1, [0xf0, 0xff]), [[252, 252, 252, 255], [255, 255, 255, 255]]);
  assert.deepEqual(ends(4, [10, 240, 255, 30]), [[10, 10, 10, 255], [240, 240, 240, 30]]);
  // Mode 5: bit transfer gives L 8 with offset −32 (clamped to 0), alpha 255 with offset 15 (clamped to 255).
  assert.deepEqual(ends(5, [0x10, 0x40, 0xff, 0x9e]), [[8, 8, 8, 255], [0, 0, 0, 255]]);
  assert.deepEqual(ends(6, [200, 100, 50, 128]), [[100, 50, 25, 255], [200, 100, 50, 255]]);
  assert.deepEqual(ends(8, [10, 250, 200, 20, 60, 70]), [[10, 200, 60, 255], [250, 20, 70, 255]]);
  // s1 < s0: the endpoints swap and blue contracts them, ((r + b) >> 1, (g + b) >> 1, b).
  assert.deepEqual(ends(8, [250, 10, 20, 200, 70, 60]), [[35, 130, 60, 255], [160, 45, 70, 255]]);
  // Mode 9: bases 100, 150, 200 with offsets +20, −10, +5.
  assert.deepEqual(ends(9, [200, 40, 44, 236, 144, 138]), [[100, 150, 200, 255], [120, 140, 205, 255]]);
  // Offsets −30, −30, −20 sum below 0: blue contraction of base + offset and of base, then clamping.
  assert.deepEqual(ends(9, [20, 68, 244, 196, 60, 88]), [[0, 115, 10, 255], [20, 140, 30, 255]]);
  assert.deepEqual(ends(10, [240, 120, 60, 64, 0, 255]), [[60, 30, 15, 0], [240, 120, 60, 255]]);
  assert.deepEqual(ends(12, [5, 250, 100, 120, 200, 30, 255, 0]), [[5, 100, 200, 255], [250, 120, 30, 0]]);
  assert.deepEqual(ends(12, [250, 5, 120, 100, 30, 200, 0, 255]), [[102, 150, 200, 255], [140, 75, 30, 0]]);
  assert.deepEqual(ends(13, [120, 20, 140, 20, 160, 20, 144, 192]), [[60, 70, 80, 200], [70, 80, 90, 168]]);
  assert.deepEqual(ends(13, [200, 120, 100, 120, 60, 100, 255, 100]), [[56, 31, 16, 113], [65, 40, 30, 127]]);
  for (const cem of [2, 3, 7, 11, 14, 15]) assert.equal(astcEndpoints(cem, [1, 2, 3, 4, 5, 6, 7, 8], 0, new Int32Array(8)), false, `mode ${cem}`);
});

test('block mode and endpoint boundaries on asymmetric footprints', () => {
  // A low byte of 0xfc without the ninth bit is not a void extent. A 2 × 8 weight grid cannot fit a 6 × 5 block.
  const cases = [
    ['fcfcffffffffffff853137d9a1da7bcb', 4, 4, MAGENTA16],
    ['19a24aa57f05962fd2705490cb515653', 6, 5, MAGENTA16],
    // Two CEM 12 partitions need at least ceil(13 × 16 / 5) = 42 bits. This block has 41.
    ['34080018000000000000000000000000', 12, 10, MAGENTA16],
    // A CEM 9 delta sum of zero takes the direct branch.
    ['2e27ab4deb9ade1de12249a29873bdfb', 8, 6, [64411, 8224, 65278, 65535]],
    // Two partitions (CEM 8 and 10) put their extra mode bits between the weights and the second plane selector.
    ['ad8fcfa1e0cc3d4e887a75264d698779', 10, 6, [21492, 23387, 39064, 26214]],
  ] as const;
  for (const [hex, w, h, first] of cases) assert.deepEqual(texel(decodeAstc(astcHexBytes(hex), w, h, w, h, false), 0), first, hex);
});

test('a void-extent block decodes to its UNORM16 colour; HDR, reserved bits and an inverted extent to the error colour', () => {
  const lin = decodeAstc(hand('void extent'), 4, 4, 4, 4, false), s = decodeAstc(hand('void extent'), 4, 4, 4, 4, true);
  for (let i = 0; i < 16; i++) {
    assert.deepEqual(texel(lin, i), [0x1234, 0x8000, 0xffff, 0x00ff]);
    // sRGB takes the top 8 bits.
    assert.deepEqual(texel(s, i), [0x12, 0x80, 0xff, 0x00]);
  }
  assert.deepEqual(texel(decodeAstc(hand('void extent with an extent'), 6, 6, 6, 6, false), 35), [0xfedc, 0x0101, 0x7f80, 0xc000]);
  for (const name of ['void extent, HDR flag', 'void extent, reserved bit 10 clear', 'void extent, min s not below max s']) {
    assert.deepEqual(texel(decodeAstc(hand(name), 4, 4, 4, 4, true), 5), MAGENTA8, name);
    assert.deepEqual(texel(decodeAstc(hand(name), 4, 4, 4, 4, false), 5), MAGENTA16, name);
  }
});

test('a block interpolates its endpoints with each texel\'s weight, widened by replication (linear) or 0x80 (sRGB)', () => {
  // Mode 8 from (10, 200, 60) to (250, 20, 70), 2-bit weights 0, 1, 2, 3 repeating: 0, 21, 43, 64.
  const block = hand('mode 8: RGB direct'), lin = decodeAstc(block, 4, 4, 4, 4, false), s = decodeAstc(block, 4, 4, 4, 4, true);
  assert.deepEqual(texel(lin, 0), [10 * 257, 200 * 257, 60 * 257, 0xffff]);
  assert.deepEqual(texel(lin, 3), [250 * 257, 20 * 257, 70 * 257, 0xffff]);
  // Weight 21: R = (2570 · 43 + 64250 · 21 + 32) >> 6 = 22809 linear; (2688 · 43 + 64128 · 21 + 32) >> 6 = 22848 in sRGB, top byte 89.
  assert.equal(lin[4], 22809);
  assert.equal(s[4], 89);
  const c16 = new Uint16Array(64);
  decodeAstcBlock(block, 0, 4, 4, true, c16);
  assert.equal(c16[4], 22848);
  // sRGB widens alpha like colour: alpha 0 to 101 at weight 32 is (128 · 32 + 25984 · 32 + 32) >> 6 = 13056, byte 51
  // (bit replication would give 12979, byte 50).
  const a = decodeAstc(hand('sRGB alpha widening'), 4, 4, 4, 4, true);
  assert.deepEqual([a[3], a[7], a[11]], [0, 51, 101]);
});

/** select_partition written again from the specification, in 32-bit BigInt arithmetic. */
function partitionBig(seedIn: number, xIn: number, yIn: number, count: number, small: boolean): number {
  const M = 0xffffffffn;
  let x = BigInt(xIn), y = BigInt(yIn);
  if (small) { x <<= 1n; y <<= 1n; }
  const seed = BigInt(seedIn + (count - 1) * 1024);
  let p = seed;
  p ^= p >> 15n; p = (p - (p << 17n)) & M; p = (p + (p << 7n)) & M; p = (p + (p << 4n)) & M;
  p ^= p >> 5n; p = (p + (p << 16n)) & M; p ^= p >> 7n; p ^= p >> 3n;
  p = (p ^ (p << 6n)) & M; p ^= p >> 17n;
  const rnum = p;
  const sd = [0n, 4n, 8n, 12n, 16n, 20n, 24n, 28n].map((s) => ((rnum >> s) & 0xfn) ** 2n);
  let sh1: bigint, sh2: bigint;
  if (seed & 1n) { sh1 = seed & 2n ? 4n : 5n; sh2 = count === 3 ? 6n : 5n; } else { sh1 = count === 3 ? 6n : 5n; sh2 = seed & 2n ? 4n : 5n; }
  const s = sd.map((v, i) => v >> (i % 2 === 0 ? sh1 : sh2));
  const a = (s[0] * x + s[1] * y + (rnum >> 14n)) & 0x3fn, b = (s[2] * x + s[3] * y + (rnum >> 10n)) & 0x3fn;
  const c = count < 3 ? 0n : (s[4] * x + s[5] * y + (rnum >> 6n)) & 0x3fn, d = count < 4 ? 0n : (s[6] * x + s[7] * y + (rnum >> 2n)) & 0x3fn;
  if (a >= b && a >= c && a >= d) return 0;
  if (b >= c && b >= d) return 1;
  return c >= d ? 2 : 3;
}

test('the partition hash assigns texels as the specification\'s procedure does, coordinates doubled in small blocks', () => {
  for (const [bw, bh] of [[4, 4], [6, 5], [6, 6], [12, 12]]) {
    for (let seed = 0; seed < 1024; seed += 7) {
      for (const count of [2, 3, 4]) {
        for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
          const small = bw * bh < 31;
          assert.equal(astcPartition(seed, x, y, count, small), partitionBig(seed, x, y, count, small), `${bw} × ${bh} seed ${seed} count ${count} (${x}, ${y})`);
        }
      }
    }
  }
  // Two partitions of mode 8, colour values of 0..63 widened to 8 bits as (v << 2) | (v >> 4): partition 0 stores
  // 8 55 10 50 12 48 → (32, 40, 48) to (223, 203, 195); partition 1 stores 60 5 2 8 50 15 → 243 20 8 32 203 60, whose
  // second sum is the smaller, so blue contracts them to (40, 46, 60) and (223, 105, 203).
  const block = hand('two partitions, shared mode 8'), lin = decodeAstc(block, 4, 4, 4, 4, false);
  const e = [[32, 40, 48], [223, 203, 195], [40, 46, 60], [223, 105, 203]];
  for (let i = 0; i < 16; i++) {
    const p = astcPartition(3, i % 4, i >> 2, 2, true), w = [0, 32, 64][i % 3];
    for (let c = 0; c < 3; c++) {
      const c0 = e[p * 2][c] * 257, c1 = e[p * 2 + 1][c] * 257;
      assert.equal(lin[i * 4 + c], (c0 * (64 - w) + c1 * w + 32) >> 6, `texel ${i} channel ${c}`);
    }
  }
});

test('dual plane: the selected channel takes the second weight, the others the first', () => {
  // Mode 8 (10, 220, 100) → (200, 30, 110) with G on plane 2; stored trit weights 0 2 1 0 2 1 …, a pair per texel
  // (plane 1 then plane 2), unquantised to 0, 32, 64.
  const lin = decodeAstc(hand('dual plane on G, trit weights'), 4, 4, 4, 4, false);
  const w = [0, 32, 64];
  for (let i = 0; i < 16; i++) {
    const w0 = w[(i * 2 * 2) % 3], w1 = w[(i * 2 * 2 + 2) % 3];
    const lerp = (a: number, b: number, k: number) => (a * 257 * (64 - k) + b * 257 * k + 32) >> 6;
    assert.deepEqual(texel(lin, i), [lerp(10, 200, w0), lerp(220, 30, w1), lerp(100, 110, w0), 0xffff], `texel ${i}`);
  }
  assert.deepEqual(inspectAstcBlock(hand('dual plane on A, quint weights'), 0, 5, 5).plane2, 3);
});

test('a weight grid smaller than the block is infilled bilinearly with the specification\'s fixed-point steps', () => {
  // 8 × 8 block, 3 × 3 grid of 3-bit weights 0 7 0 / 7 0 7 / 0 7 3 (0, 64, 0 / 64, 0, 64 / 0, 64, 27), black to white.
  const lin = decodeAstc(hand('infill: 3 × 3 grid in 8 × 8'), 8, 8, 8, 8, false);
  // D = ⌊(1024 + 4) / 7⌋ = 146. Texel (3, 0): g = (438 · 2 + 32) >> 6 = 14, between grid 0 and 1 at 14/16: weight 56.
  assert.equal(lin[(0 * 8 + 3) * 4], (65535 * 56 + 32) >> 6);
  // Texel (4, 4): g = 18 in both axes, j = 1, f = 2: (0 · 12 + 64 · 2 + 64 · 2 + 27 · 0 + 8) >> 4 = 16.
  assert.equal(lin[(4 * 8 + 4) * 4], (65535 * 16 + 32) >> 6);
  // The corners take the corner weights.
  assert.equal(lin[0], 0);
  assert.equal(lin[(7 * 8 + 7) * 4], (65535 * 27 + 32) >> 6);
  // A grid as large as the block reads each weight as it is.
  const full = astcInfill(6, 5, 6, 5);
  for (let t = 0; t < 30; t++) {
    assert.equal(full.factor[t * 4], 16);
    assert.equal(full.index[t * 4], t);
  }
});

test('every vector decodes to its stored texels; HDR modes and illegal encodings to the error colour', () => {
  for (const v of ASTC_VECTORS) {
    const [bw, bh] = v.footprint;
    const s = decodeAstc(v.block, bw, bh, bw, bh, true), lin = decodeAstc(v.block, bw, bh, bw, bh, false);
    assert.equal(Buffer.from(s).toString('hex'), v.srgb, `${v.name}: sRGB`);
    assert.equal(Array.from(lin, (x) => x.toString(16).padStart(4, '0')).join(''), v.linear, `${v.name}: linear`);
    if (v.kind === 'illegal') for (let i = 0; i < bw * bh; i++) assert.deepEqual(texel(s, i), MAGENTA8, v.name);
  }
  // In a block with an HDR partition, its texels are magenta and the LDR partition's decode as usual.
  const mixed = decodeAstc(hand('two partitions, modes 8 and 11 (HDR)'), 4, 4, 4, 4, true);
  for (let i = 0; i < 16; i++) {
    const hdr = astcPartition(3, i % 4, i >> 2, 2, true) === 1;
    assert.equal(texel(mixed, i).join() === MAGENTA8.join(), hdr, `texel ${i}`);
  }
  // Every feature appears: 14 footprints, 1 to 4 partitions, dual plane on each channel, every weight range.
  const seen = new Set<string>();
  for (const v of ASTC_VECTORS) {
    seen.add(`${v.footprint[0]}x${v.footprint[1]}`);
    const info = inspectAstcBlock(v.block, 0, v.footprint[0], v.footprint[1]);
    if (info.kind !== 'block') { seen.add(info.kind); continue; }
    seen.add(`p${info.partitions}`).add(`w${info.weightLevels}`).add(`c${info.colourLevels}`);
    for (const c of info.cems ?? []) seen.add(`m${c}`);
    if (info.dualPlane) seen.add(`d${info.plane2}`);
  }
  for (const f of ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12', 'void', 'error',
    'p1', 'p2', 'p3', 'p4', 'd0', 'd1', 'd2', 'd3', 'm0', 'm1', 'm4', 'm5', 'm6', 'm8', 'm9', 'm10', 'm12', 'm13', 'm11',
    'w2', 'w3', 'w4', 'w5', 'w6', 'w8', 'w10', 'w12', 'w16', 'w20', 'w24', 'w32',
    'c6', 'c8', 'c10', 'c12', 'c16', 'c20', 'c24', 'c32', 'c40', 'c48', 'c64', 'c80', 'c96', 'c128', 'c160', 'c192', 'c256']) {
    assert.ok(seen.has(f), `no vector with ${f}`);
  }
});

test('blocks the reference tool made decode to the texels its own decoder gives', () => {
  // The tool's vectors carry the texels `ktx extract` wrote for them (sRGB bytes, or linear values' top bytes, which
  // the tool's 8-bit output matched on every texel of every run): equal to ours, so the test above holds them.
  const tool = ASTC_VECTORS.filter((v) => v.name.startsWith('tool: '));
  assert.ok(tool.length >= 15);
  const parts = new Set(tool.map((v) => inspectAstcBlock(v.block, 0, v.footprint[0], v.footprint[1]).partitions));
  assert.deepEqual([...parts].sort(), [1, 2, 3, 4]);
});

test('decodeAstc returns a level at its own size and rejects footprints and byte counts that do not fit', () => {
  // A 3 × 2 level of one 4 × 4 block: the texels inside the level only.
  const small = decodeAstc(hand('void extent'), 3, 2, 4, 4, false);
  assert.equal(small.length, 3 * 2 * 4);
  // 13 × 9 at 6 × 6 is 3 × 2 blocks.
  const block = astcHexBytes(Buffer.from(hand('mode 0: luminance direct')).toString('hex'));
  assert.equal(decodeAstc(new Uint8Array(96).map((_, i) => block[i % 16]), 13, 9, 6, 6, true).length, 13 * 9 * 4);
  assert.throws(() => decodeAstc(new Uint8Array(16), 4, 4, 7, 7, true), /decodeAstc: 7 × 7 is not an ASTC 2D footprint/);
  assert.throws(() => decodeAstc(new Uint8Array(17), 4, 4, 4, 4, true), /decodeAstc: expected 16 bytes \(1 × 1 blocks of 16\), got 17/);
  assert.throws(() => decodeAstc(new Uint8Array(16), 0, 4, 4, 4, true), /decodeAstc: size 0 × 4 is not a positive whole number of texels/);
  assert.throws(() => composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [8], colour: [300, 0, 0, 0, 0, 0], weights: [] }), /do not fit/);
});

test('a linear texel samples as its UNORM16 value over 65536, cut to half precision, and 1 at 65535', () => {
  assert.equal(astcFloat16(65535), 1);
  assert.equal(astcFloat16(0), 0);
  assert.equal(astcFloat16(1), 2 ** -16);
  assert.equal(astcFloat16(32768), 0.5);
  // Half precision keeps 11 significant bits: 65534 = 1111111111111110 → 1111111111100000.
  assert.equal(astcFloat16(65534), 65504 / 65536);
  assert.equal(astcFloat16(2049), 2048 / 65536);
});

// ---------------------------------------------------------------------------
// Encoder

/** Deterministic pseudo-random numbers in [0, 1). */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 8) / 16777216;
}

/** The cut-out leaf sheet of test/pack/bc.test.ts: smooth colour with fine noise in sRGB, alpha discs with a soft rim. */
function leafSheet(size: number): Uint8Array {
  const rnd = random(7), discs: number[][] = [];
  for (let i = 0; i < 9; i++) discs.push([rnd() * size, rnd() * size, size * (0.08 + rnd() * 0.12)]);
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4, n = rnd() * 24;
      out[o] = 40 + (x / size) * 90 + n;
      out[o + 1] = 110 + Math.sin(y / 9) * 50 + n;
      out[o + 2] = 30 + (y / size) * 40;
      let inside = 0;
      for (const [cx, cy, r] of discs) inside = Math.max(inside, Math.min(1, Math.max(0, (r - Math.hypot(x + 0.5 - cx, y + 0.5 - cy)) / 1.5 + 0.5)));
      out[o + 3] = Math.round(inside * 255);
    }
  }
  return out;
}

/** PSNR over some channels of RGBA8 source texels against decoded texels (bytes, or UNORM16 when `wide`). */
function psnr(src: Uint8Array, dec: ArrayLike<number>, channels: readonly number[], wide = false): number {
  let se = 0;
  for (let i = 0; i < src.length; i += 4) for (const c of channels) { const d = (wide ? dec[i + c] / 257 : dec[i + c]) - src[i + c]; se += d * d; }
  return se === 0 ? Infinity : 10 * Math.log10((255 * 255) / (se / ((src.length / 4) * channels.length)));
}

/** Kinds of the blocks of an encoded level: no block may decode to the error colour. */
function blockKinds(blocks: Uint8Array, bw: number, bh: number): Map<string, number> {
  const kinds = new Map<string, number>();
  for (let o = 0; o < blocks.length; o += 16) {
    const info = inspectAstcBlock(blocks, o, bw, bh);
    assert.notEqual(info.kind, 'error', `block ${o / 16}`);
    assert.ok((info.cems ?? []).every((c) => [0, 1, 4, 5, 6, 8, 9, 10, 12, 13].includes(c)), `block ${o / 16}: an HDR mode`);
    const k = info.kind === 'void' ? 'void' : `${info.partitions}p ${info.dualPlane ? `dual ${'RGBA'[info.plane2 ?? 0]}` : 'single'}`;
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  return kinds;
}

test('ASTC 4 × 4 keeps smooth colour with noise close to the source, in sRGB and linear, and opaque texels opaque', () => {
  const S = 64, img = new Uint8Array(S * S * 4), rnd = random(5);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const n = rnd() * 12;
    img.set([60 + x * 2 + n, 200 - y * 2 + n, 90 + Math.sin(x / 5) * 40, 255].map(Math.round), (y * S + x) * 4);
  }
  // Measured: 44.5 dB in both encodings.
  for (const srgb of [true, false]) {
    const blocks = encodeAstc(img, S, S, { srgb });
    assert.equal(blocks.length, 16 * 16 * 16);
    blockKinds(blocks, 4, 4);
    const back = decodeAstc(blocks, S, S, 4, 4, srgb);
    assert.ok(psnr(img, back, [0, 1, 2], !srgb) >= 44, `${srgb ? 'sRGB' : 'linear'}: ${psnr(img, back, [0, 1, 2], !srgb).toFixed(2)} dB`);
    for (let i = 3; i < back.length; i += 4) assert.equal(back[i], srgb ? 255 : 65535);
  }
});

test('ASTC encodes every footprint through one weight grid, blocks the level does not fill included', () => {
  // 64 × 64 does not divide into 5, 6, 10 or 12: the right and bottom blocks repeat their texels.
  const S = 64, img = new Uint8Array(S * S * 4), rnd = random(5);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const n = rnd() * 12;
    img.set([60 + x * 2 + n, 200 - y * 2 + n, 90 + Math.sin(x / 5) * 40, 255].map(Math.round), (y * S + x) * 4);
  }
  // Measured: 44.5 dB at 4 × 4, 42.4, 41.0, 40.0, 39.7 (6 × 6), 39.3, 39.3, 39.1 (8 × 8), 38.7, 38.5, 38.4, 38.3, 37.8, 37.7 (12 × 12).
  const measured = [44.5, 42.4, 41.0, 40.0, 39.7, 39.3, 39.3, 39.1, 38.7, 38.5, 38.4, 38.3, 37.8, 37.7];
  ASTC_FOOTPRINTS.forEach(([bw, bh], k) => {
    const blocks = encodeAstc(img, S, S, { block: [bw, bh], srgb: true });
    assert.equal(blocks.length, Math.ceil(S / bw) * Math.ceil(S / bh) * 16);
    const back = decodeAstc(blocks, S, S, bw, bh, true), db = psnr(img, back, [0, 1, 2]);
    assert.ok(db >= measured[k] - 0.5, `${bw} × ${bh}: ${db.toFixed(2)} dB`);
    for (let i = 3; i < back.length; i += 4) assert.equal(back[i], 255);
    // Every block valid, and past 4 × 4 most on a grid smaller than the block.
    blockKinds(blocks, bw, bh);
    let infill = 0;
    for (let o = 0; o < blocks.length; o += 16) {
      const info = inspectAstcBlock(blocks, o, bw, bh);
      if (info.kind === 'block' && ((info.gridWidth ?? 0) < bw || (info.gridHeight ?? 0) < bh)) infill++;
    }
    if (bw * bh >= 36) assert.ok(infill > blocks.length / 32, `${bw} × ${bh}: ${infill} of ${blocks.length / 16} blocks infilled`);
  });
});

test('ASTC 4 × 4 keeps a cut-out colour texture and every level of its mip chain close to the source', () => {
  const levels = mipChain(leafSheet(128), 128, 128, true);
  // Measured: 40.9 / 47.3 dB at 128, 40.1 / 45.0 at 64, 37.7 / 38.4 at 32; below, a level is mostly edges and noise
  // (26.7 / 26.0 dB at 4 × 4, one block, which could also take 24.9 / 29.5 at a weighted error 3% higher). BC7 keeps more colour here (42.5 dB at 128): its mode 4 gives alpha eight index values
  // beside four for colour, where ASTC's two planes share one weight range.
  for (const { width, height, rgba } of levels) {
    const blocks = encodeAstc(rgba, width, height, { srgb: true });
    blockKinds(blocks, 4, 4);
    const back = decodeAstc(blocks, width, height, 4, 4, true);
    const colour = psnr(rgba, back, [0, 1, 2]), alpha = psnr(rgba, back, [3]);
    const [minColour, minAlpha] = width === 128 ? [40.5, 46.5] : width >= 32 ? [37, 36.5] : [24.5, 25.5];
    assert.ok(colour >= minColour, `${width} × ${height}: colour ${colour.toFixed(1)} dB`);
    assert.ok(alpha >= minAlpha, `${width} × ${height}: alpha ${alpha.toFixed(1)} dB`);
  }
});

test('ASTC writes a block of one colour as a void extent, exact in sRGB and linear', () => {
  const rnd = random(9);
  const colours = [[0, 0, 0, 0], [255, 255, 255, 255], [10, 201, 77, 255], [128, 3, 254, 1], [17, 17, 17, 200]];
  for (let i = 0; i < 100; i++) colours.push([rnd() * 256, rnd() * 256, rnd() * 256, rnd() < 0.5 ? 255 : rnd() * 256].map(Math.floor));
  for (const c of colours) {
    const img = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < 64; i++) img.set(c, i * 4);
    for (const srgb of [true, false]) {
      const blocks = encodeAstc(img, 8, 8, { srgb });
      assert.deepEqual([...blockKinds(blocks, 4, 4).keys()], ['void']);
      const back = decodeAstc(blocks, 8, 8, 4, 4, srgb);
      for (let i = 0; i < 64 * 4; i++) assert.equal(srgb ? back[i] : back[i] / 257, img[i], `${c}`);
    }
  }
});

test('ASTC keeps a block whose texels share one alpha at exactly that alpha: opaque stays opaque', () => {
  // Noise and gradients under alphas the coarser colour ranges cannot all store.
  const size = 64, img = new Uint8Array(size * size * 4), rnd = random(5), alphas = [0, 255, 77, 78, 130, 201, 1, 254];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const block = (y >> 2) * 16 + (x >> 2), a = alphas[block % alphas.length];
      const colour = (block >> 3) % 2 === 0 ? [rnd() * 256, rnd() * 256, rnd() * 256] : [(x & 3) * 60 + (y & 3) * 9, 255 - (x & 3) * 50, (y & 3) * 70];
      img.set([...colour.map(Math.floor), a], (y * size + x) * 4);
    }
  }
  for (const srgb of [true, false]) {
    const back = decodeAstc(encodeAstc(img, size, size, { srgb }), size, size, 4, 4, srgb);
    for (let i = 0; i < size * size; i++) assert.equal(srgb ? back[i * 4 + 3] : back[i * 4 + 3] / 257, img[i * 4 + 3], `texel ${i}`);
  }
});

test('ASTC gives a channel that varies apart from the others a weight plane of its own', () => {
  // Red runs across and green down a 4 × 4 block: one line keeps one of them; two planes keep both (blue is noise that
  // follows neither).
  const sheet = new Uint8Array([
    59, 131, 40, 255, 99, 131, 45, 255, 138, 131, 44, 255, 178, 131, 48, 255, 59, 155, 45, 255, 99, 155, 45, 255, 138, 155, 47, 255, 178, 155, 46, 255,
    59, 179, 44, 255, 99, 179, 47, 255, 138, 179, 44, 255, 178, 179, 46, 255, 59, 203, 48, 255, 99, 203, 46, 255, 138, 203, 46, 255, 178, 203, 43, 255,
  ]);
  const blocks = encodeAstc(sheet, 4, 4, { srgb: true }), back = decodeAstc(blocks, 4, 4, 4, 4, true);
  assert.equal(inspectAstcBlock(blocks, 0, 4, 4).dualPlane, true);
  for (let i = 0; i < 64; i++) assert.ok(Math.abs(back[i] - sheet[i]) <= [2, 2, 5, 0][i % 4], `byte ${i}: ${sheet[i]} → ${back[i]}`);
});

test('ASTC splits a block of several colours into partitions, two to four', () => {
  // Three flat colours in an L that no one line holds: two partitions or more, each colour within 3.
  const three = new Uint8Array(64);
  for (let i = 0; i < 16; i++) {
    const x = i & 3, y = i >> 2;
    three.set(x < 2 && y < 2 ? [250, 20, 30, 255] : x >= 2 ? [12, 90, 240, 255] : [30, 200, 60, 255], i * 4);
  }
  const blocks = encodeAstc(three, 4, 4, { srgb: true }), back = decodeAstc(blocks, 4, 4, 4, 4, true);
  assert.ok((inspectAstcBlock(blocks, 0, 4, 4).partitions ?? 1) >= 2);
  for (let i = 0; i < 64; i++) assert.ok(Math.abs(back[i] - three[i]) <= 3, `byte ${i}: ${three[i]} → ${back[i]}`);
  // A mosaic of flat cells 3 to 5 texels across: measured 36.6 dB at 4 × 4 (63 blocks of one partition, 122 of two,
  // 55 of three) and 23.2 dB at 6 × 6 (20, 49 and 50).
  const S = 64, rnd = random(21), sites: number[][] = [], img = new Uint8Array(S * S * 4);
  for (let i = 0; i < 260; i++) sites.push([rnd() * S, rnd() * S, rnd() * 255, rnd() * 255, rnd() * 255]);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let near = sites[0], d = Infinity;
    for (const site of sites) { const e = (site[0] - x - 0.5) ** 2 + (site[1] - y - 0.5) ** 2; if (e < d) { d = e; near = site; } }
    img.set([near[2], near[3], near[4], 255].map(Math.round), (y * S + x) * 4);
  }
  for (const [bw, bh, min] of [[4, 4, 36], [6, 6, 22.5]]) {
    const enc = encodeAstc(img, S, S, { block: [bw, bh], srgb: true }), db = psnr(img, decodeAstc(enc, S, S, bw, bh, true), [0, 1, 2]);
    assert.ok(db >= min, `${bw} × ${bh}: ${db.toFixed(2)} dB`);
    const kinds = blockKinds(enc, bw, bh);
    assert.ok([...kinds.keys()].some((k) => k.startsWith('3p')), `${bw} × ${bh}: ${[...kinds.keys()]}`);
  }
});

/** The shader's normal from stored X and Y: z reconstructed. */
function normal(r: number, g: number): number[] {
  const x = (r / 255) * 2 - 1, y = (g / 255) * 2 - 1, z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

test('ASTC keeps a normal map\'s X in R and Y in G at every level, B at 0 and A at 255, within 2.2° at 4 × 4', () => {
  // The normal map of test/pack/bc.test.ts. Measured at 4 × 4: 62.5, 55.3, 51.9, 51.6 dB from 64 down to 8 texels, the
  // reconstructed normal at most 0.9°, 1.9°, 2.1°, 1.0° off (BC5: 63.3 dB and 1.5° at most; ASTC spends two of its six
  // colour values on a blue that stays 0). At 8 × 8, 52.0 dB and 2.6° on the 64-texel level.
  const size = 64, heights = new Float32Array(size * size), rnd = random(3), bumps: number[][] = [];
  for (let i = 0; i < 12; i++) bumps.push([rnd() * size, rnd() * size, 2 + rnd() * 6, rnd() - 0.5]);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let h = 0;
      for (const [cx, cy, r, a] of bumps) h += a * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r));
      heights[y * size + x] = 0.5 + h * 0.5;
    }
  }
  const map = normalMapFromHeight({ width: size, height: size, data: heights }, { strength: 0.05 });
  const cases: [number, number, typeof map.data, number, number][] = mipChain(map.data, size, size, false)
    .map(({ width, rgba }) => [4, width, rgba, width >= 16 ? 51.5 : 50, 2.2]);
  cases.push([8, size, map.data, 51.5, 3.5]);
  for (const [b, width, rgba, minDb, maxDeg] of cases) {
    const blocks = encodeAstc(rgba, width, width, { block: [b, b], channels: 'rg' });
    blockKinds(blocks, b, b);
    const back = decodeAstc(blocks, width, width, b, b, false), db = psnr(rgba, back, [0, 1], true);
    assert.ok(db >= minDb, `${b} × ${b}, ${width}: ${db.toFixed(2)} dB`);
    let worst = 0;
    for (let i = 0; i < width * width; i++) {
      assert.equal(back[i * 4 + 2], 0);
      assert.equal(back[i * 4 + 3], 65535);
      const a = normal(rgba[i * 4], rgba[i * 4 + 1]), n = normal(back[i * 4] / 257, back[i * 4 + 1] / 257);
      worst = Math.max(worst, (Math.acos(Math.min(1, a[0] * n[0] + a[1] * n[1] + a[2] * n[2])) * 180) / Math.PI);
    }
    assert.ok(worst <= maxDeg, `${b} × ${b}, ${width}: worst normal ${worst.toFixed(2)}°`);
  }
  // The source's B and A are not read: any values there give the same blocks.
  const noisy = map.data.slice();
  for (let i = 0; i < noisy.length; i += 4) { noisy[i + 2] = i & 255; noisy[i + 3] = (i >> 2) & 255; }
  assert.deepEqual(encodeAstc(noisy, size, size, { channels: 'rg' }), encodeAstc(map.data, size, size, { channels: 'rg' }));
});

test('ASTC repeats a level\'s own texels into the blocks it does not fill, and decodes it back at its own size', () => {
  const w = 6, h = 5, rnd = random(11), img = new Uint8Array(w * h * 4);
  for (let i = 0; i < img.length; i++) img[i] = rnd() * 256;
  assert.equal(encodeAstc(img, w, h).length, 2 * 2 * 16);
  assert.equal(encodeAstc(img.subarray(0, 8), 2, 1).length, 16);
  assert.equal(encodeAstc(img.subarray(0, 4), 1, 1).length, 16);
  // Block (1, 1) holds texels x 4..5, y 4: repeated to fill 4 × 4 they are one colour, kept exactly.
  const flat = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) flat.set(x >= 4 && y >= 4 ? [200, 100, 50, 255] : [0, 0, 0, 255], (y * w + x) * 4);
  const back = decodeAstc(encodeAstc(flat, w, h, { srgb: true }), w, h, 4, 4, true);
  for (const x of [4, 5]) assert.deepEqual([...back.subarray((4 * w + x) * 4, (4 * w + x) * 4 + 4)], [200, 100, 50, 255]);
  // A 2 × 2 level fills its block with four copies of each texel, which count alike.
  const small = new Uint8Array([82, 144, 44, 255, 160, 144, 46, 255, 82, 191, 46, 255, 160, 191, 45, 255]);
  const smallBack = decodeAstc(encodeAstc(small, 2, 2, { srgb: true }), 2, 2, 4, 4, true);
  for (let i = 0; i < 16; i++) assert.ok(Math.abs(smallBack[i] - small[i]) <= 2, `2 × 2 byte ${i}: ${small[i]} → ${smallBack[i]}`);
});

test('ASTC gives the same bytes for the same pixels', () => {
  const img = leafSheet(32);
  assert.deepEqual(encodeAstc(img, 32, 32, { srgb: true }), encodeAstc(img, 32, 32, { srgb: true }));
});

/** The image with its whole blocks (bw × bh) moved: block k of the copy is block order[k] of the source. */
function shuffleBlocks(src: Uint8Array, width: number, height: number, bw: number, bh: number, order: readonly number[]): Uint8Array {
  const nx = width / bw, out = new Uint8Array(src.length);
  for (let k = 0; k < order.length; k++) {
    const sx = (order[k] % nx) * bw, sy = Math.floor(order[k] / nx) * bh, dx = (k % nx) * bw, dy = Math.floor(k / nx) * bh;
    for (let y = 0; y < bh; y++) out.set(src.subarray(((sy + y) * width + sx) * 4, ((sy + y) * width + sx + bw) * 4), ((dy + y) * width + dx) * 4);
  }
  return out;
}

test('ASTC encodes a block from its texels alone: a copy with the blocks shuffled has the same blocks, moved', () => {
  // Noise, a cut-out and a normal map, with repeated blocks in each (tiles of the top-left corner), every block moved.
  const S = 48, rnd = random(11), noise = Uint8Array.from({ length: S * S * 4 }, () => Math.floor(rnd() * 256));
  const tiled = (img: Uint8Array, bw: number, bh: number): Uint8Array => {
    const out = img.slice();
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) if ((Math.floor(x / bw) + Math.floor(y / bh)) % 3 === 0) out.set(img.subarray(((y % bh) * S + (x % bw)) * 4, ((y % bh) * S + (x % bw)) * 4 + 4), (y * S + x) * 4);
    return out;
  };
  for (const [bw, bh] of [[4, 4], [6, 6], [8, 8], [12, 12], [8, 6]] as const) {
    const nx = S / bw, ny = S / bh, rndOrder = random(bw * 31 + bh), order = Array.from({ length: nx * ny }, (_, k) => k);
    for (let k = order.length - 1; k > 0; k--) { const j = Math.floor(rndOrder() * (k + 1)); [order[k], order[j]] = [order[j], order[k]]; }
    for (const [name, img, options] of [
      ['noise', tiled(noise, bw, bh), { srgb: true }], ['leaf', tiled(leafSheet(S), bw, bh), { srgb: false }],
      ['normal', tiled(leafSheet(S), bw, bh), { channels: 'rg' as const }],
    ] as const) {
      const a = encodeAstc(img, S, S, { block: [bw, bh], ...options });
      const b = encodeAstc(shuffleBlocks(img, S, S, bw, bh, order), S, S, { block: [bw, bh], ...options });
      for (let k = 0; k < order.length; k++) {
        assert.deepEqual(b.subarray(k * 16, k * 16 + 16), a.subarray(order[k] * 16, order[k] * 16 + 16), `${bw}x${bh} ${name} block ${k}`);
      }
    }
  }
});

test('ASTC gives a repeated block the bytes of its first encoding, the edge blocks keyed by the texels they repeat', () => {
  // 10 × 6 at 4 × 4: the right column of blocks holds two texel columns repeated, the bottom row two texel rows.
  const w = 10, h = 6, img = new Uint8Array(w * h * 4), rnd = random(3);
  const tile = Array.from({ length: 2 * 2 * 4 }, () => Math.floor(rnd() * 256));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) img[(y * w + x) * 4 + c] = tile[((y & 1) * 2 + (x & 1)) * 4 + c];
  const blocks = encodeAstc(img, w, h, { srgb: true });
  // Every block gathers the same 2 × 2 pattern tiled, edge blocks included.
  for (let k = 1; k < blocks.length / 16; k++) assert.deepEqual(blocks.subarray(k * 16, k * 16 + 16), blocks.subarray(0, 16), `block ${k}`);
  const alone = encodeAstc(img.subarray(0, 4 * w * 4).slice(), w, 4, { srgb: true });
  assert.deepEqual(alone.subarray(0, 16), blocks.subarray(0, 16));
});

test('ASTC bounds its table walk on distinct blocks built so their texel hashes collide', () => {
  // The table's hash, step by step: h = mix(h ^ texel) over the 16 texels (r | g << 8 | b << 16 | a << 24).
  const K = 0x9e3779b1, mix = (x: number) => { const y = Math.imul(x, K); return (y ^ (y >>> 15)) >>> 0; };
  let invK = K;
  for (let i = 0; i < 5; i++) invK = Math.imul(invK, 2 - Math.imul(K, invK));
  const unmix = (y: number) => Math.imul((y ^ (y >>> 15) ^ (y >>> 30)) >>> 0, invK) >>> 0;
  assert.equal(unmix(mix(0xdeadbeef)), 0xdeadbeef);
  // 64 × 64 at 4 × 4: 256 different blocks, each with its last texel chosen to make the same hash.
  const w = 64, h = 64, img = new Uint8Array(w * h * 4), rnd = random(11), target = 0x2468ace1;
  for (let by = 0; by < 16; by++) for (let bx = 0; bx < 16; bx++) {
    const words: number[] = [];
    let hash = 0x811c9dc5;
    for (let t = 0; t < 15; t++) { words.push(((by * 16 + bx) | (Math.floor(rnd() * 0x10000) << 16)) >>> 0); hash = mix(hash ^ words[t]); }
    words.push((unmix(target) ^ hash) >>> 0);
    assert.equal(mix(hash ^ words[15]), target);
    for (let t = 0; t < 16; t++) {
      const at = ((by * 4 + (t >> 2)) * w + bx * 4 + (t & 3)) * 4;
      for (let c = 0; c < 4; c++) img[at + c] = (words[t] >>> (8 * c)) & 255;
    }
  }
  const blocks = encodeAstc(img, w, h, { srgb: true }), probes = astcTableProbes();
  // Unbounded, block k would compare against all k earlier ones: 256 · 255 / 2 = 32640 slots.
  assert.ok(probes.longest <= 32, `longest walk ${probes.longest}`);
  assert.ok(probes.visited <= 32 * 256, `slots visited ${probes.visited}`);
  // Every block still has the bytes it gets alone.
  for (let k = 0; k < 256; k += 15) {
    const bx = k % 16, by = Math.floor(k / 16), one = new Uint8Array(64);
    for (let y = 0; y < 4; y++) one.set(img.subarray(((by * 4 + y) * w + bx * 4) * 4, ((by * 4 + y) * w + bx * 4 + 4) * 4), y * 16);
    assert.deepEqual(blocks.subarray(k * 16, k * 16 + 16), encodeAstc(one, 4, 4, { srgb: true }), `block ${k}`);
  }
});

test('ASTC fills a table capped below the block count and keeps the bytes, the walk still bounded', () => {
  // 64 × 64 at 4 × 4: 256 blocks drawn from 48 different ones, so lookups find repeats and miss.
  const w = 64, h = 64, img = new Uint8Array(w * h * 4), rnd = random(17);
  const tiles = Array.from({ length: 48 }, () => Array.from({ length: 64 }, () => Math.floor(rnd() * 256)));
  for (let k = 0; k < 256; k++) {
    const tile = tiles[Math.floor(rnd() * 48)], bx = k % 16, by = Math.floor(k / 16);
    for (let y = 0; y < 4; y++) img.set(tile.slice(y * 16, y * 16 + 16), ((by * 4 + y) * w + bx * 4) * 4);
  }
  const wide = encodeAstc(img, w, h, { srgb: true });
  // 16 slots for 256 blocks: the table fills, and later blocks find no free slot.
  const previous = setAstcTableSlots(16);
  try {
    const full = encodeAstc(img, w, h, { srgb: true }), probes = astcTableProbes();
    assert.deepEqual(full, wide);
    // A full ring of 16: a miss walks it twice, to the bound and no further.
    assert.equal(probes.longest, 32, 'longest walk');
    assert.ok(probes.visited <= 32 * 256, `slots visited ${probes.visited}`);
  } finally {
    setAstcTableSlots(previous);
  }
});

test('ASTC keeps the reference blocks when cached footprints and colour layouts are interleaved', () => {
  const width = 19, height = 13, image = new Uint8Array(width * height * 4);
  const colors = [[248, 32, 96, 255], [24, 230, 52, 48], [16, 44, 218, 180], [180, 122, 18, 255]];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = (y * width + x) * 4, color = colors[((x >> 1) + (y >> 1) * 3) & 3];
    for (let c = 0; c < 4; c++) image[at + c] = color[c] - ((x + y * (c + 1)) & 7);
  }
  // Outputs captured at 8881166a. These include mixed-alpha partitions, dual planes and partially filled blocks.
  const cases = [
    [{ block: [4, 4], srgb: true }, 'eea1cd526d3a1bee2a2f9817b3c206559c7180f536d4b3c71e78e8ff2bff3a41'],
    [{ block: [6, 6], srgb: false }, '9cf470ca466863c5cc50ffa632a7b3145ca046aed605f300934bd24349d654fb'],
    [{ block: [5, 4], channels: 'rg' }, 'becc7a9397f902b1f79c6e0060c2a134322a36d8d3ebaad9963fa4ddd6b63107'],
    [{ block: [4, 4], channels: 'rg' }, 'a2cff68a9af98d348123060b80437966a9633885461298c2dc41c077c5c928d1'],
  ] as const;
  for (const [options, expected] of [...cases, ...cases]) {
    const bytes = encodeAstc(image, width, height, options);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, JSON.stringify(options));
  }
});

test('ASTC keeps the reference blocks when partition fits cross footprints and formats', () => {
  const width = 17, height = 13, image = new Uint8Array(width * height * 4);
  const palette = [[28, 28, 28, 255], [229, 229, 229, 255], [38, 250, 222, 44], [240, 33, 54, 255], [53, 65, 226, 218]];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const [r, g, b, a] = palette[(Math.floor(x / 2) + 2 * Math.floor(y / 3)) % palette.length];
    const d = (3 * x + 5 * y) & 7;
    image.set([r + d, g + d, b + d, a === 255 ? a : a + d], (y * width + x) * 4);
  }
  // Captured at d00fb4d7. The sequence includes transparent, partial and multi-partition blocks at different strides.
  const cases = [
    [{ block: [12, 12], srgb: true }, 'bedf7b0014845b5323bcae6a78fe6d85abef5fa1f5141187fecaee6c934feeb0'],
    [{ block: [6, 6], srgb: true }, 'ed08c3945d8de4ee670343c3d8f0ddbb0e4ff9be6e31903d44331d8f347f7d31'],
    [{ block: [6, 6], srgb: false }, '660f437d5de9bcffa720330ff75e020354c6aecf73aeeeba9a295b4def0589ab'],
    [{ block: [5, 4], channels: 'rg' }, '8bb89d39a40581f1f7796be84ba6be9e476e05a20e9b23c07737b7083930ff88'],
  ] as const;
  for (const [options, expected] of [...cases, ...cases]) {
    const bytes = encodeAstc(image, width, height, options);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, JSON.stringify(options));
  }
});

test('encodeAstc rejects sizes, footprints and options that do not fit', () => {
  assert.throws(() => encodeAstc(new Uint8Array(15), 2, 2), /encodeAstc: expected 16 bytes \(4 per texel of 2 × 2\), got 15/);
  assert.throws(() => encodeAstc(new Uint8Array(16), 0, 4), /encodeAstc: size 0 × 4 is not a positive whole number of texels/);
  assert.throws(() => encodeAstc(new Uint8Array(64), 4, 4, { block: [4, 6] }), /encodeAstc: 4 × 6 is not an ASTC 2D footprint/);
  assert.throws(() => encodeAstc(new Uint8Array(64), 4, 4, { channels: 'rgb' as 'rg' }), /encodeAstc: channels must be 'rgba' or 'rg' \(got rgb\)/);
});
