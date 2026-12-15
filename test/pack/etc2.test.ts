// ETC2 and EAC blocks for the compressed texture variants of a pack (src/pack/etc2.ts), read back with the reference
// decoders of src/pack/etc2-decode.ts. The decoders are checked here against blocks built from the specification's bit
// fields and texels worked out by hand from its equations (the worked examples of the specification among them), and
// those blocks are the vectors a GPU check compares the device's own decoding with (test/pack/etc2-vectors.ts).
//
// The encoder's bounds below come from what the format reaches on these images, measured with exhaustive searches
// written apart from the encoder: over the whole parameter space of the individual, differential and planar modes, T
// and H over every pair of 4-bit colours and every distance, and EAC over every base, table and multiplier. On 60
// sampled blocks of the leaf sheet's 128 level the individual, differential and planar searches found nothing better
// than the encoder's block in that mode; over all five modes, 8 of 150 sampled blocks had a better block (T or H),
// together 0.5% of those blocks' error. The encoder's EAC error was 3.4% above the optimum's on the sheet's alpha and
// 1.7% on the bump map's R11. On real textures (base colours and normal maps of glTF sample models) the encoder's RGB
// blocks were at the optimum for all but 1 of 291 sampled blocks (0.3% of the error of its texture's 147), and for all
// but 4 of 150 on the busiest 256 × 256 tile of one (individual and differential, 1.2% of their error); its EAC blocks
// were within 3.6% of the optimum's error for alpha and 1.2% for R11.
//
// The layout was also read back from blocks a black-box transcoder made (KTX-Software 4.4.2's `ktx transcode` from a
// UASTC file of a test image): ETC2 RGB at 35.2 dB, EAC alpha at 47.7 dB and R11 at 50.5 dB from the image, and the
// RGB 4.4 dB worse with the subblocks of each block swapped. That transcoder writes the individual and differential
// modes with flip 0 only; flip 1 and the T, H and planar modes rest on the specification and the GPU check.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalMapFromHeight } from '../../src/render/normal-map.ts';
import { encodeEacRg11, encodeEtc2Rgb, encodeEtc2Rgba } from '../../src/pack/etc2.ts';
import { decodeEacRg11, decodeEtc2Rgb, decodeEtc2Rgba } from '../../src/pack/etc2-decode.ts';
import { mipChain } from '../../src/pack/mips.ts';
import { ETC2_VECTORS, type Etc2Vector } from './etc2-vectors.ts';

// ---------------------------------------------------------------------------
// Blocks from bit fields

type Fields = readonly (readonly [value: number, bits: number])[];

/** A 64-bit block word from fields listed from bit 63 down (negative values as two's complement), in hex. */
function word(fields: Fields): string {
  let w = 0n, used = 0;
  for (const [v, n] of fields) {
    w = (w << BigInt(n)) | (BigInt(v) & ((1n << BigInt(n)) - 1n));
    used += n;
  }
  assert.equal(used, 64, 'a block word takes 64 bits');
  return w.toString(16).padStart(16, '0');
}

function bytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
}

/** Bits 31..0 of an RGB block from 2-bit indices in pixel order: pixel i is texel (i >> 2, i & 3), a to d down column 0. */
function rgbIndices(ids: readonly number[]): [number, number] {
  let msb = 0, lsb = 0;
  for (let i = 15; i >= 0; i--) { msb = msb * 2 + (ids[i] >> 1); lsb = lsb * 2 + (ids[i] & 1); }
  return [msb * 65536 + lsb, 32];
}

const individual = (c1: number[], c2: number[], t1: number, t2: number, flip: number): Fields =>
  [[c1[0], 4], [c2[0], 4], [c1[1], 4], [c2[1], 4], [c1[2], 4], [c2[2], 4], [t1, 3], [t2, 3], [0, 1], [flip, 1]];
const differential = (c: number[], d: number[], t1: number, t2: number, flip: number): Fields =>
  [[c[0], 5], [d[0], 3], [c[1], 5], [d[1], 3], [c[2], 5], [d[2], 3], [t1, 3], [t2, 3], [1, 1], [flip, 1]];
/** T: the three free bits above R and the one inside it select the mode through red's sum. */
const tMode = (free3: number, free1: number, c1: number[], c2: number[], distance: number): Fields =>
  [[free3, 3], [c1[0] >> 2, 2], [free1, 1], [c1[0] & 3, 2], [c1[1], 4], [c1[2], 4], [c2[0], 4], [c2[1], 4], [c2[2], 4], [distance >> 1, 2], [1, 1], [distance & 1, 1]];
const hMode = (f63: number, f55: number, f50: number, c1: number[], c2: number[], da: number, db: number): Fields =>
  [[f63, 1], [c1[0], 4], [c1[1] >> 1, 3], [f55, 3], [c1[1] & 1, 1], [c1[2] >> 3, 1], [f50, 1], [c1[2] & 7, 3], [c2[0], 4], [c2[1], 4], [c2[2], 4], [da, 1], [1, 1], [db, 1]];
const planar = (f63: number, f55: number, f47: number, f42: number, o: number[], h: number[], v: number[]): Fields =>
  [[f63, 1], [o[0], 6], [o[1] >> 6, 1], [f55, 1], [o[1] & 63, 6], [o[2] >> 5, 1], [f47, 3], [(o[2] >> 3) & 3, 2], [f42, 1], [o[2] & 7, 3],
    [h[0] >> 1, 5], [1, 1], [h[0] & 1, 1], [h[1], 7], [h[2], 6], [v[0], 6], [v[1], 7], [v[2], 6]];
const eac = (base: number, multiplier: number, table: number, ids: readonly number[]): Fields =>
  [[base, 8], [multiplier, 4], [table, 4], ...ids.map((k) => [k, 3] as const)];

// ---------------------------------------------------------------------------
// The hand-built blocks and what the specification says they decode to

/** Indices in pixel order that give each subblock, side by side or on top, all four. */
const ALL4 = [0, 1, 2, 3, 1, 2, 3, 0, 2, 3, 0, 1, 3, 0, 1, 2];
const grey = (v: number): number[] => [v, v, v];

interface RgbCase {
  readonly name: string;
  readonly fields: Fields;
  /**
   * By hand: individual and differential, subblock 1's four colours for index 0 to 3 (+small, +large, −small, −large)
   * then subblock 2's; T and H, paint colours 0 to 3; planar, the 16 texels row by row.
   */
  readonly expect: readonly (readonly number[])[];
  /** Indices in pixel order (none for planar). */
  readonly indices?: readonly number[];
}

const RGB_CASES: readonly RgbCase[] = [
  // (4, 11, 9) → (68, 187, 153) with table 4 (18, 60); (14, 3, 8) → (238, 51, 136) with table 0 (2, 8). The
  // specification's table prints 58 for 68 − 18.
  { name: 'individual, flip 0: the example of the specification', fields: individual([4, 11, 9], [14, 3, 8], 4, 0, 0), indices: ALL4,
    expect: [[86, 205, 171], [128, 247, 213], [50, 169, 135], [8, 127, 93], [240, 53, 138], [246, 59, 144], [236, 49, 134], [230, 43, 128]] },
  // (15, 0, 8) → (255, 0, 136) with table 7 (47, 183); (1, 14, 6) → (17, 238, 102) with table 5 (24, 80).
  { name: 'individual, flip 1: clamped at 0 and 255', fields: individual([15, 0, 8], [1, 14, 6], 7, 5, 1), indices: ALL4,
    expect: [[255, 47, 183], [255, 183, 255], [208, 0, 89], [72, 0, 0], [41, 255, 126], [97, 255, 182], [0, 214, 78], [0, 158, 22]] },
  // (29, 26, 8) → (239, 214, 66) with table 2 (9, 29); + (−4, −3, +3) = (25, 23, 11) → (206, 189, 90) with table 3 (13, 42).
  { name: 'differential, flip 0: the example of the specification', fields: differential([29, 26, 8], [-4, -3, 3], 2, 3, 0), indices: ALL4,
    expect: [[248, 223, 75], [255, 243, 95], [230, 205, 57], [210, 185, 37], [219, 202, 103], [248, 231, 132], [193, 176, 77], [164, 147, 48]] },
  // (31, 4, 28) → (255, 33, 231) with table 1 (5, 17); + (0, −4, +3) = (31, 0, 31) → (255, 0, 255) with table 6 (33, 106).
  { name: 'differential, flip 1: sums of exactly 31 and 0', fields: differential([31, 4, 28], [0, -4, 3], 1, 6, 1), indices: ALL4,
    expect: [[255, 38, 236], [255, 50, 248], [250, 28, 226], [238, 16, 214], [255, 33, 255], [255, 106, 255], [222, 0, 222], [149, 0, 149]] },
  // (13, 1, 8) → (221, 17, 136); (4, 12, 13) → (68, 204, 221) ± 32 (distance index 5). Red: 11111 + 001 = 32.
  { name: 'T: the example of the specification, red above 31', fields: tMode(7, 0, [13, 1, 8], [4, 12, 13], 5), indices: ALL4,
    expect: [[221, 17, 136], [100, 236, 253], [68, 204, 221], [36, 172, 189]] },
  // (1, 15, 0) → (17, 255, 0); (14, 2, 9) → (238, 34, 153) ± 64 (index 7). Red: 00000 + 101 = −3.
  { name: 'T: red below 0, clamped at 0 and 255', fields: tMode(0, 1, [1, 15, 0], [14, 2, 9], 7), indices: ALL4,
    expect: [[17, 255, 0], [255, 98, 217], [238, 34, 153], [174, 0, 89]] },
  // The same colours ± 32: da 1, db 0, and colour 1 the greater, so index 101 = 5. Red: 01101 + 000 = 13; green: 00011 +
  // 100 = −1.
  { name: 'H: the example of the specification, green below 0, colour 1 the greater', fields: hMode(0, 0, 1, [13, 1, 8], [4, 12, 13], 1, 0), indices: ALL4,
    expect: [[253, 49, 168], [189, 0, 104], [100, 236, 253], [36, 172, 189]] },
  // (2, 7, 14) → (34, 119, 238) is less than (3, 0, 0) → (51, 0, 0): da 1, db 1 give 110 = 6 → 41. Red: 00010 + 011 = 5;
  // green: 11111 + 011 = 34.
  { name: 'H: green above 31, colour 2 the greater', fields: hMode(0, 7, 0, [2, 7, 14], [3, 0, 0], 1, 1), indices: ALL4,
    expect: [[75, 160, 255], [0, 78, 197], [92, 41, 41], [10, 0, 0]] },
  // Equal colours (8, 8, 8) → 136 make the low bit 1: da 0, db 1 give 011 = 3 → 16. Red: 01000 + 100 = 4; green: 00001 +
  // 100 = −3.
  { name: 'H: equal colours', fields: hMode(0, 0, 1, grey(8), grey(8), 0, 1), indices: ALL4,
    expect: [grey(152), grey(120), grey(152), grey(120)] },
  // O (12, 64, 62) → (48, 129, 251), H (50, 5, 37) → (203, 10, 150), V (40, 112, 45) → (162, 225, 182); the table of the
  // specification. Red: 00011 + 001 = 4; green: 00000 + 001 = 1; blue: 11111 + 011 = 34.
  { name: 'planar: the example of the specification', fields: planar(0, 0, 7, 0, [12, 64, 62], [50, 5, 37], [40, 112, 45]),
    expect: [[48, 129, 251], [87, 99, 226], [126, 70, 201], [164, 40, 175], [77, 153, 234], [115, 123, 209], [154, 94, 183], [193, 64, 158],
      [105, 177, 217], [144, 147, 191], [183, 118, 166], [221, 88, 141], [134, 201, 199], [172, 171, 174], [211, 142, 149], [250, 112, 124]] },
  // O (63, 0, 15) → (255, 0, 60), H (0, 127, 16) → (0, 255, 65), V (0, 127, 14) → (0, 255, 56). Red (1022 − 255(x + y)) >> 2
  // goes below 0 (−253 >> 2 = −64 at x + y = 5); green (255(x + y) + 2) >> 2 past 255; blue (5x − 4y + 242) >> 2 rounds the
  // tie 60.5 up to 61 at (2, 2). Red: 01111 + 110 = 13; green: 00000 + 000 = 0; blue: 11101 + 011 = 32.
  { name: 'planar: clamped at 0 and 255, a rounding tie', fields: planar(0, 0, 7, 0, [63, 0, 15], [0, 127, 16], [0, 127, 14]),
    expect: [[255, 0, 60], [191, 64, 61], [128, 128, 63], [64, 191, 64], [191, 64, 59], [128, 128, 60], [64, 191, 62], [0, 255, 63],
      [128, 128, 58], [64, 191, 59], [0, 255, 61], [0, 255, 62], [64, 191, 57], [0, 255, 58], [0, 255, 60], [0, 255, 61]] },
  // Every intensity table on (8, 8, 8) → 136, two per block: table 7 clamps 136 + 183 and 136 − 183.
  ...[[2, 8, 5, 17], [9, 29, 13, 42], [18, 60, 24, 80], [33, 106, 47, 183]].map(([a1, b1, a2, b2], k): RgbCase => ({
    name: `individual: intensity tables ${2 * k} and ${2 * k + 1}`, fields: individual(grey(8), grey(8), 2 * k, 2 * k + 1, 0), indices: ALL4,
    expect: [136 + a1, 136 + b1, 136 - a1, 136 - b1, 136 + a2, 136 + b2, 136 - a2, 136 - b2].map((v) => grey(Math.min(255, Math.max(0, v)))),
  })),
  // Every distance, with T: (15, 0, 0) → (255, 0, 0) and 136 ± d. Red: 11111 + 011 = 34.
  ...[3, 6, 11, 16, 23, 32, 41, 64].map((d, k): RgbCase => ({
    name: `T: distance ${d}`, fields: tMode(7, 0, [15, 0, 0], grey(8), k), indices: ALL4, expect: [[255, 0, 0], grey(136 + d), grey(136), grey(136 - d)],
  })),
];

interface EacCase {
  readonly name: string;
  readonly fields: Fields;
  /** By hand: the value of each index 0 to 7. */
  readonly values: readonly number[];
  readonly indices: readonly number[];
}

const RAMP = [0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7];
const DOWN = RAMP.map((k) => 7 - k);
const MIXED = [5, 0, 3, 6, 1, 4, 7, 2, 2, 7, 4, 1, 6, 3, 0, 5];
const eacCase = (name: string, base: number, multiplier: number, table: number, indices: readonly number[], values: readonly number[]): EacCase =>
  ({ name, fields: eac(base, multiplier, table, indices), indices, values });

// Alpha: clamp255(base + modifier · multiplier). Each over the colour block of the RGB case named beside it.
const ALPHA_CASES: readonly (readonly [EacCase, string])[] = [
  // Table 13: −1, −2, −3, −10, 0, 1, 2, 9.
  [eacCase('alpha: the example of the specification', 103, 2, 13, RAMP, [101, 99, 97, 83, 103, 105, 107, 121]), 'individual, flip 0: the example of the specification'],
  [eacCase('alpha: multiplier 0 gives the base', 77, 0, 3, MIXED, [77, 77, 77, 77, 77, 77, 77, 77]), 'T: the example of the specification, red above 31'],
  // Table 0: −3, −6, −9, −15, 2, 5, 8, 14.
  [eacCase('alpha: clamped at 255', 250, 15, 0, MIXED, [205, 160, 115, 25, 255, 255, 255, 255]), 'planar: the example of the specification'],
  [eacCase('alpha: clamped at 0', 5, 15, 0, DOWN, [0, 0, 0, 0, 35, 80, 125, 215]), 'H: the example of the specification, green below 0, colour 1 the greater'],
  [eacCase('alpha: opaque as the encoder writes it', 255, 1, 13, Array(16).fill(4), [254, 253, 252, 245, 255, 255, 255, 255]), 'differential, flip 0: the example of the specification'],
];

const EAC_TABLES = [
  [-3, -6, -9, -15, 2, 5, 8, 14], [-3, -7, -10, -13, 2, 6, 9, 12], [-2, -5, -8, -13, 1, 4, 7, 12], [-2, -4, -6, -13, 1, 3, 5, 12],
  [-3, -6, -8, -12, 2, 5, 7, 11], [-3, -7, -9, -11, 2, 6, 8, 10], [-4, -7, -8, -11, 3, 6, 7, 10], [-3, -5, -8, -11, 2, 4, 7, 10],
  [-2, -6, -8, -10, 1, 5, 7, 9], [-2, -5, -8, -10, 1, 4, 7, 9], [-2, -4, -8, -10, 1, 3, 7, 9], [-2, -5, -7, -10, 1, 4, 6, 9],
  [-3, -4, -7, -10, 2, 3, 6, 9], [-1, -2, -3, -10, 0, 1, 2, 9], [-4, -6, -8, -9, 3, 5, 7, 8], [-3, -5, -7, -9, 2, 4, 6, 8],
];

// R11: clamp(base · 8 + 4 + modifier · multiplier · 8, 0, 2047), multiplier 0 counting the modifier once. Red, green.
const RG11_CASES: readonly (readonly [string, EacCase, EacCase])[] = [
  // Every modifier table, two per block, as 128 · 8 + 4 + 8 · modifier.
  ...[0, 1, 2, 3, 4, 5, 6, 7].map((k) => [
    `R11: tables ${2 * k} (red) and ${2 * k + 1} (green), base 128, multiplier 1`,
    eacCase('', 128, 1, 2 * k, RAMP, EAC_TABLES[2 * k].map((m) => 1028 + 8 * m)),
    eacCase('', 128, 1, 2 * k + 1, DOWN, EAC_TABLES[2 * k + 1].map((m) => 1028 + 8 * m)),
  ] as const),
  // The specification's 668 (index 3 at multiplier 2) and 818 (at multiplier 0): 828 + 16m and 828 + m.
  ['R11: the examples of the specification, multiplier 2 and 0',
    eacCase('', 103, 2, 13, MIXED, [812, 796, 780, 668, 828, 844, 860, 972]), eacCase('', 103, 0, 13, RAMP, [827, 826, 825, 818, 828, 829, 830, 837])],
  // 4 + 120m and 2044 + 120m.
  ['R11: clamped at 0 and 2047',
    eacCase('', 0, 15, 0, RAMP, [0, 0, 0, 0, 244, 604, 964, 1684]), eacCase('', 255, 15, 0, MIXED, [1684, 1324, 964, 244, 2047, 2047, 2047, 2047])],
  // 2044 + 8m with table 15 (−3, −5, −7, −9, 2, 4, 6, 8) reaches 2047 though the base alone does not; 4 + m.
  ['R11: base 255 reaching 2047, base 0 with multiplier 0',
    eacCase('', 255, 1, 15, DOWN, [2020, 2004, 1988, 1972, 2047, 2047, 2047, 2047]), eacCase('', 0, 0, 15, RAMP, [1, 0, 0, 0, 6, 8, 10, 12])],
];

/** The RGB case's texels by hand, row by row. */
function rgbExpected(c: RgbCase): number[][] {
  if (c.indices === undefined) return c.expect.map((t) => [...t]);
  const out: number[][] = [];
  const subblocks = c.expect.length === 8, flip = c.fields[9][0];
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      // Flip 0: subblock 1 is the left two columns; flip 1: the top two rows.
      const s = subblocks ? ((flip === 0 ? x : y) >> 1) * 4 : 0;
      out.push([...c.expect[s + c.indices[x * 4 + y]]]);
    }
  }
  return out;
}

function vector(name: string): Etc2Vector {
  const v = ETC2_VECTORS.find((e) => e.name === name);
  assert.ok(v, `no vector named ${name}`);
  return v;
}

test('the decoder reads each RGB mode, table and distance as the specification computes it', () => {
  for (const c of RGB_CASES) {
    const hex = word(c.indices === undefined ? c.fields : [...c.fields, rgbIndices(c.indices)]);
    const v = vector(c.name);
    assert.equal(v.format, 'etc2-rgb8unorm');
    assert.equal(v.hex, hex, `${c.name}: the vector's bytes are the fields'`);
    const out = decodeEtc2Rgb(bytes(hex), 4, 4);
    const want = rgbExpected(c);
    for (let t = 0; t < 16; t++) assert.deepEqual([...out.subarray(t * 4, t * 4 + 4)], [...want[t], 255], `${c.name}: texel (${t & 3}, ${t >> 2})`);
  }
});

test('the decoder reads EAC alpha and R11 as the specification computes them: multiplier 0, every table, clamping', () => {
  for (const [a, colour] of ALPHA_CASES) {
    const rgb = RGB_CASES.find((c) => c.name === colour)!;
    const hex = word(a.fields) + word(rgb.indices === undefined ? rgb.fields : [...rgb.fields, rgbIndices(rgb.indices)]);
    const v = vector(`${a.name}; colour as in ${colour}`);
    assert.equal(v.format, 'etc2-rgba8unorm');
    assert.equal(v.hex, hex, `${a.name}: the vector's bytes are the fields'`);
    const out = decodeEtc2Rgba(bytes(hex), 4, 4), want = rgbExpected(rgb);
    for (let t = 0; t < 16; t++) {
      const x = t & 3, y = t >> 2;
      assert.deepEqual([...out.subarray(t * 4, t * 4 + 4)], [...want[t], a.values[a.indices[x * 4 + y]]], `${a.name}: texel (${x}, ${y})`);
    }
  }
  for (const [name, red, green] of RG11_CASES) {
    const hex = word(red.fields) + word(green.fields);
    const v = vector(name);
    assert.equal(v.format, 'eac-rg11unorm');
    assert.equal(v.hex, hex, `${name}: the vector's bytes are the fields'`);
    const out = decodeEacRg11(bytes(hex), 4, 4);
    for (let t = 0; t < 16; t++) {
      const i = (t & 3) * 4 + (t >> 2);
      assert.deepEqual([out[t * 2], out[t * 2 + 1]], [red.values[red.indices[i]], green.values[green.indices[i]]], `${name}: texel (${t & 3}, ${t >> 2})`);
    }
  }
});

test('the GPU vectors are the hand-built blocks, with the texels the decoder gives', () => {
  assert.equal(ETC2_VECTORS.length, RGB_CASES.length + ALPHA_CASES.length + RG11_CASES.length);
  assert.equal(new Set(ETC2_VECTORS.map((v) => v.name)).size, ETC2_VECTORS.length);
  for (const v of ETC2_VECTORS) {
    const block = bytes(v.hex);
    const out = v.format === 'etc2-rgb8unorm' ? decodeEtc2Rgb(block, 4, 4) : v.format === 'etc2-rgba8unorm' ? decodeEtc2Rgba(block, 4, 4) : decodeEacRg11(block, 4, 4);
    assert.equal(block.length, v.format === 'etc2-rgb8unorm' ? 8 : 16, v.name);
    assert.deepEqual([...out], [...v.texels], v.name);
  }
  // Every RGB mode and both flips are there.
  const modes = new Set(ETC2_VECTORS.filter((v) => v.format === 'etc2-rgb8unorm').map((v) => v.name.split(':')[0]));
  assert.deepEqual([...modes].sort(), ['H', 'T', 'differential, flip 0', 'differential, flip 1', 'individual', 'individual, flip 0', 'individual, flip 1', 'planar']);
});

test('the decoders read a level that does not fill its blocks at its own size, and refuse a wrong byte count', () => {
  // Four blocks of a 6 × 5 level: the planar example in each, so texel (x, y) of the level is texel (x % 4, y % 4) of it.
  const planarCase = RGB_CASES.find((c) => c.name === 'planar: the example of the specification')!;
  const one = bytes(word(planarCase.fields)), four = new Uint8Array(32);
  for (let k = 0; k < 4; k++) four.set(one, k * 8);
  const out = decodeEtc2Rgb(four, 6, 5);
  assert.equal(out.length, 6 * 5 * 4);
  for (let y = 0; y < 5; y++) for (let x = 0; x < 6; x++) assert.deepEqual([...out.subarray((y * 6 + x) * 4, (y * 6 + x) * 4 + 3)], planarCase.expect[(y % 4) * 4 + (x % 4)]);
  // A 1 × 1 level is one block, its texel (0, 0).
  assert.deepEqual([...decodeEtc2Rgb(one, 1, 1)], [48, 129, 251, 255]);
  assert.deepEqual([...decodeEacRg11(bytes(vector('R11: clamped at 0 and 2047').hex), 1, 2)], [0, 2047, 0, 1684]);
  assert.throws(() => decodeEtc2Rgb(new Uint8Array(16), 4, 4), /decodeEtc2Rgb: expected 8 bytes, got 16/);
  assert.throws(() => decodeEtc2Rgba(new Uint8Array(16), 5, 4), /decodeEtc2Rgba: expected 32 bytes, got 16/);
  assert.throws(() => decodeEacRg11(new Uint8Array(16), 0, 4), /decodeEacRg11: size 0 × 4 is not a positive whole number of texels/);
});

// ---------------------------------------------------------------------------
// The encoder

/** Deterministic pseudo-random numbers in [0, 1). */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 8) / 16777216;
}

/**
 * test/pack/bc.test.ts's cut-out leaf sheet: smooth colour with fine noise in sRGB, and an alpha mask of overlapping
 * discs (0 outside, 255 inside, a soft rim) cut at 0.5 by the material.
 */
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

/** PSNR of channels of a (stride aStride) against b (stride bStride), b's values times `scale` (to 0..255). */
function psnr(a: ArrayLike<number>, aStride: number, b: ArrayLike<number>, bStride: number, channels: readonly number[], texels: number, scale = 1): number {
  let se = 0;
  for (let i = 0; i < texels; i++) for (const c of channels) { const d = a[i * aStride + c] - b[i * bStride + c] * scale; se += d * d; }
  return se === 0 ? Infinity : 10 * Math.log10((255 * 255) / (se / (texels * channels.length)));
}

/** The RGB mode of an 8-byte block, from its first four bytes as the specification selects it. */
function modeOf(block: Uint8Array, o = 0): string {
  if ((block[o + 3] & 2) === 0) return 'individual';
  const sum = (c: number): number => { const v = block[o + c] >> 3, d = block[o + c] & 7; return v + (d >= 4 ? d - 8 : d); };
  const r = sum(0), g = sum(1), b = sum(2);
  return r < 0 || r > 31 ? 'T' : g < 0 || g > 31 ? 'H' : b < 0 || b > 31 ? 'planar' : 'differential';
}

test('ETC2 keeps a cut-out colour texture and every level of its mip chain close to the source', () => {
  const levels = mipChain(leafSheet(128), 128, 128, true);
  assert.equal(levels.length, 8);
  // Measured: colour 36.7 / 39.7 / 40.6 dB at 128 / 64 / 32 (BC7, in the same 16 bytes a block: 42.5 at 128), alpha
  // 47.4 / 45.2 / 43.0 (BC7: 44.2 at 128); below 32 texels a level is mostly edges and noise (27.9 dB colour, 30.6
  // alpha at 4 × 4).
  const modes = new Set<string>();
  for (const { width, height, rgba } of levels) {
    const blocks = encodeEtc2Rgba(rgba, width, height);
    assert.equal(blocks.length, Math.ceil(width / 4) * Math.ceil(height / 4) * 16);
    for (let o = 0; o < blocks.length; o += 16) {
      modes.add(modeOf(blocks, o + 8));
      // Never alpha multiplier 0, which the specification forbids an encoder.
      assert.notEqual(blocks[o + 1] >> 4, 0, `${width} × ${height}: block ${o / 16}`);
    }
    const back = decodeEtc2Rgba(blocks, width, height), n = width * height;
    const colour = psnr(rgba, 4, back, 4, [0, 1, 2], n), alpha = psnr(rgba, 4, back, 4, [3], n);
    const [minColour, minAlpha] = width === 128 ? [36.5, 47] : width >= 32 ? [39.5, 42.5] : [27.5, 30];
    assert.ok(colour >= minColour, `${width} × ${height}: colour ${colour.toFixed(2)} dB`);
    assert.ok(alpha >= minAlpha, `${width} × ${height}: alpha ${alpha.toFixed(2)} dB`);
    // The cut-out: no alpha moves by more than 18 / 255 (EAC's eight values per block), and a texel lands on the other
    // side of 0.5 from the source only within 8.5 of it.
    for (let i = 0; i < n; i++) {
      const a = rgba[i * 4 + 3], b = back[i * 4 + 3];
      assert.ok(Math.abs(a - b) <= 18, `${width} × ${height}: texel ${i} alpha ${a} → ${b}`);
      if ((a >= 128) !== (b >= 128)) assert.ok(Math.abs(a - 127.5) <= 8.5, `${width} × ${height}: texel ${i} alpha ${a} → ${b} across the cut`);
    }
  }
  // Every RGB mode is the best somewhere on this sheet.
  assert.deepEqual([...modes].sort(), ['H', 'T', 'differential', 'individual', 'planar']);
  // RGB alone writes the same colour blocks.
  const top = levels[0], rgbBlocks = encodeEtc2Rgb(top.rgba, 128, 128), rgbaBlocks = encodeEtc2Rgba(top.rgba, 128, 128);
  for (let b = 0; b < rgbBlocks.length / 8; b++) assert.deepEqual([...rgbBlocks.subarray(b * 8, b * 8 + 8)], [...rgbaBlocks.subarray(b * 16 + 8, b * 16 + 16)]);
  assert.ok(decodeEtc2Rgb(rgbBlocks, 128, 128).every((v, i) => (i & 3) !== 3 || v === 255));
});

test('ETC2 RGBA keeps a block whose texels share one alpha at exactly that alpha: opaque stays opaque', () => {
  // bc.test's image: noise and gradients under alphas 0, 255 and six between.
  const size = 64, img = new Uint8Array(size * size * 4), rnd = random(5), alphas = [0, 255, 77, 78, 130, 201, 1, 254];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const block = (y >> 2) * 16 + (x >> 2), a = alphas[block % alphas.length];
      const colour = (block >> 3) % 2 === 0 ? [rnd() * 256, rnd() * 256, rnd() * 256] : [(x & 3) * 60 + (y & 3) * 9, 255 - (x & 3) * 50, (y & 3) * 70];
      img.set([...colour.map(Math.floor), a], (y * size + x) * 4);
    }
  }
  const blocks = encodeEtc2Rgba(img, size, size), back = decodeEtc2Rgba(blocks, size, size);
  for (let i = 0; i < size * size; i++) assert.equal(back[i * 4 + 3], img[i * 4 + 3], `texel ${i}`);
  // Never multiplier 0, which the specification forbids an encoder.
  for (let o = 0; o < blocks.length; o += 16) assert.notEqual(blocks[o + 1] >> 4, 0, `block ${o / 16}`);
});

test('EAC preserves the selected table, base and selectors for ties, refits and clamped palettes', () => {
  // Encoded before the search was fused. Reassociating four errors changes the first block, breaking a
  // neighbour tie downward changes the second, and rounding rather than flooring v / 8 changes the third.
  const cases = [
    [[36, 49, 13, 22, 58, 12, 53, 27, 58, 24, 59, 39, 12, 49, 3, 48], '20319b1a45372025e23c0de5a2c9f902', '20319b1a45372025'],
    [[7, 7, 7, 6, 3, 2, 5, 2, 1, 7, 0, 3, 1, 5, 4, 3], '052da09a6cb10840fe2d424511468300', '051dc52cb4d18a89'],
    [[2, 1, 7, 6, 0, 2, 4, 0, 4, 7, 3, 7, 0, 7, 1, 3], '072d4cb4a484a0e1fc1dbc7d524265d4', '051d4c34b6c0aaf1'],
    [[61, 233, 156, 237, 12, 219, 92, 13, 17, 251, 249, 136, 115, 140, 154, 199], '98b24d8db887ccc572b2dfc49c1585e1', '98b24d8db887ccc5'],
  ] as const;
  const image = new Uint8Array(64);
  for (const [values, rg, alpha] of cases) {
    for (let i = 0; i < 16; i++) image.set([values[i], 255 - values[i], 0, values[i]], i * 4);
    assert.deepEqual(encodeEacRg11(image, 4, 4), bytes(rg));
    assert.deepEqual(encodeEtc2Rgba(image, 4, 4).subarray(0, 8), bytes(alpha));
  }
});

/** The shader's normal from stored X and Y in 0..1: z reconstructed. */
function normal(x01: number, y01: number): number[] {
  const x = x01 * 2 - 1, y = y01 * 2 - 1, z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

test('EAC RG11 keeps the X and Y of a normal map at every level, so the reconstructed normal stays within 1.6°', () => {
  // bc.test's bump map. Measured: 60.9, 57.1, 55.6, 55.4 dB from 64 down to 8 texels, worst normal 1.57° at 32 (BC5:
  // 63.3 dB and 1.5° from the same eight values per block, which BC4 spaces evenly between any two ends and EAC
  // takes from sixteen fixed shapes).
  const size = 64, heights = new Float32Array(size * size), rnd = random(3);
  const bumps: number[][] = [];
  for (let i = 0; i < 12; i++) bumps.push([rnd() * size, rnd() * size, 2 + rnd() * 6, rnd() - 0.5]);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let h = 0;
      for (const [cx, cy, r, a] of bumps) h += a * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r));
      heights[y * size + x] = 0.5 + h * 0.5;
    }
  }
  const map = normalMapFromHeight({ width: size, height: size, data: heights }, { strength: 0.05 });
  for (const { width, height, rgba } of mipChain(map.data, size, size, false)) {
    const blocks = encodeEacRg11(rgba, width, height);
    assert.equal(blocks.length, Math.ceil(width / 4) * Math.ceil(height / 4) * 16);
    const back = decodeEacRg11(blocks, width, height), n = width * height;
    const db = psnr(rgba, 4, back, 2, [0, 1], n, 255 / 2047);
    assert.ok(db >= 55, `${width} × ${height}: ${db.toFixed(2)} dB`);
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const a = normal(rgba[i * 4] / 255, rgba[i * 4 + 1] / 255), b = normal(back[i * 2] / 2047, back[i * 2 + 1] / 2047);
      worst = Math.max(worst, (Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])) * 180) / Math.PI);
    }
    assert.ok(worst <= 1.6, `${width} × ${height}: worst normal ${worst.toFixed(3)}°`);
  }
});

/**
 * The least squared error over 16 texels of one colour that any RGB ETC2 block reaches, by brute force from the
 * specification's equations: one paint colour for every texel (an n-bit code per channel plus one offset for all three,
 * clamped: T's colour 1 with none, T's colour 2 ± a distance, the individual and differential modifiers), or planar,
 * whose rounding can place texels between its codes, per channel over codes around the value.
 */
function flatOptimum(c: readonly number[]): number {
  const ext = (q: number, bits: number): number => (q << (8 - bits)) | (q >> (2 * bits - 8));
  const clamp = (v: number): number => Math.min(255, Math.max(0, v));
  const modifiers = [2, 8, 5, 17, 9, 29, 13, 42, 18, 60, 24, 80, 33, 106, 47, 183].flatMap((m) => [m, -m]);
  const offsets: [number, number][] = [[4, 0], ...[3, 6, 11, 16, 23, 32, 41, 64].flatMap((d): [number, number][] => [[4, d], [4, -d]]),
    ...modifiers.map((m): [number, number] => [4, m]), ...modifiers.map((m): [number, number] => [5, m])];
  let uniform = Infinity;
  for (const [bits, off] of offsets) {
    let e = 0;
    for (const v of c.slice(0, 3)) {
      let best = Infinity;
      for (let q = 0; q < 1 << bits; q++) best = Math.min(best, (clamp(ext(q, bits) + off) - v) ** 2);
      e += best;
    }
    uniform = Math.min(uniform, 16 * e);
  }
  let planar = 0;
  for (let ch = 0; ch < 3; ch++) {
    const bits = ch === 1 ? 7 : 6, max = (1 << bits) - 1, v = c[ch], q = Math.round((v * max) / 255);
    let best = Infinity;
    for (let o = Math.max(0, q - 2); o <= Math.min(max, q + 2); o++) {
      for (let h = Math.max(0, o - 6); h <= Math.min(max, o + 6); h++) {
        for (let w = Math.max(0, o - 6); w <= Math.min(max, o + 6); w++) {
          const O = ext(o, bits), dh = ext(h, bits) - O, dv = ext(w, bits) - O;
          let e = 0;
          for (let t = 0; t < 16; t++) e += (clamp(((t & 3) * dh + (t >> 2) * dv + 4 * O + 2) >> 2) - v) ** 2;
          best = Math.min(best, e);
        }
      }
    }
    planar += best;
  }
  return Math.min(uniform, planar);
}

test('ETC2 and EAC store a block of one colour as near as the format allows, and keep two-tone blocks', () => {
  const rnd = random(9);
  const colours = [[0, 0, 0, 0], [255, 255, 255, 255], [10, 201, 77, 255], [128, 3, 254, 1], [17, 17, 17, 200], [200, 100, 50, 255]];
  for (let i = 0; i < 120; i++) colours.push([rnd() * 256, rnd() * 256, rnd() * 256, rnd() < 0.5 ? 255 : rnd() * 256].map(Math.floor));
  // Every red value, which T's colour 1 splits across the bits that select the mode.
  for (let v = 0; v < 256; v += 5) colours.push([v, 255 - v, (v * 7) & 255, 255]);
  for (const c of colours) {
    const img = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) img.set(c, i * 4);
    const back = decodeEtc2Rgba(encodeEtc2Rgba(img, 4, 4), 4, 4);
    let err = 0;
    for (let i = 0; i < 16; i++) for (let ch = 0; ch < 3; ch++) err += (back[i * 4 + ch] - c[ch]) ** 2;
    assert.equal(err, flatOptimum(c), `${c}`);
    for (let i = 0; i < 16; i++) assert.equal(back[i * 4 + 3], c[3], `${c}: alpha`);
    // R11 reaches every 11-bit value: the nearest to v · 2047 / 255.
    const rg = decodeEacRg11(encodeEacRg11(img, 4, 4), 4, 4);
    for (let i = 0; i < 16; i++) assert.deepEqual([rg[i * 2], rg[i * 2 + 1]], [Math.round((c[0] * 2047) / 255), Math.round((c[1] * 2047) / 255)], `${c}: R11`);
  }
  // Two colours anywhere in a block: T with each at its nearest 4-bit colour (selectors 0 and 2) bounds the error, so
  // the block is no further than that; T and H both appear among them, and decode as those modes.
  const ext4 = (v: number): number => Math.round(v / 17) * 17, modes = new Set<string>();
  for (let k = 0; k < 300; k++) {
    const a = [0, 1, 2].map(() => Math.floor(rnd() * 256)), b = [0, 1, 2].map(() => Math.floor(rnd() * 256));
    const mask = k % 3 === 0 ? 0x3333 : Math.floor(rnd() * 0xffff) | 1;
    const img = new Uint8Array(64);
    let bound = 0;
    for (let i = 0; i < 16; i++) {
      const c = (mask >> i) & 1 ? a : b;
      img.set([...c, 255], i * 4);
      for (const v of c) bound += (ext4(v) - v) ** 2;
    }
    const block = encodeEtc2Rgb(img, 4, 4), back = decodeEtc2Rgb(block, 4, 4);
    modes.add(modeOf(block));
    let err = 0;
    for (let i = 0; i < 64; i++) if ((i & 3) !== 3) err += (back[i] - img[i]) ** 2;
    assert.ok(err <= bound, `${a} / ${b} (mask ${mask.toString(16)}): squared error ${err}, T at the nearest colours ${bound}`);
  }
  assert.ok(modes.has('T') && modes.has('H'), [...modes].join());
  // Smooth gradients whose plane stays inside 0..255 out to x = 4 and y = 4, origins over the range: no further than
  // the planar block with the plane's own three colours at their nearest codes, and planar appears among them.
  const planarModes = new Set<string>();
  const ext = (q: number, bits: number): number => (q << (8 - bits)) | (q >> (2 * bits - 8));
  for (let k = 0; k < 64; k++) {
    const o = [0, 1, 2].map(() => 40 + rnd() * 175), dx = [0, 1, 2].map(() => rnd() * 20 - 10), dy = [0, 1, 2].map(() => rnd() * 20 - 10);
    const img = new Uint8Array(64);
    for (let i = 0; i < 16; i++) img.set([...[0, 1, 2].map((c) => Math.min(255, Math.max(0, Math.round(o[c] + dx[c] * (i & 3) + dy[c] * (i >> 2))))), 255], i * 4);
    let bound = 0;
    for (let c = 0; c < 3; c++) {
      const bits = c === 1 ? 7 : 6, near = (v: number): number => {
        let best = 0;
        for (let q = 0; q < 1 << bits; q++) if (Math.abs(ext(q, bits) - v) < Math.abs(ext(best, bits) - v)) best = q;
        return ext(best, bits);
      };
      const O = near(o[c]), H = near(o[c] + 4 * dx[c]), V = near(o[c] + 4 * dy[c]);
      for (let i = 0; i < 16; i++) bound += (Math.min(255, Math.max(0, ((i & 3) * (H - O) + (i >> 2) * (V - O) + 4 * O + 2) >> 2)) - img[i * 4 + c]) ** 2;
    }
    const block = encodeEtc2Rgb(img, 4, 4), back = decodeEtc2Rgb(block, 4, 4);
    planarModes.add(modeOf(block));
    let err = 0;
    for (let i = 0; i < 64; i++) if ((i & 3) !== 3) err += (back[i] - img[i]) ** 2;
    assert.ok(err <= bound, `gradient ${k}: squared error ${err}, the plane's own colours at their nearest codes ${bound}`);
  }
  assert.ok(planarModes.has('planar'), [...planarModes].join());
});

test('a level that does not fill its blocks repeats its own texels into them, and decodes back at its own size', () => {
  const w = 6, h = 5, img = new Uint8Array(w * h * 4), rnd = random(11);
  for (let i = 0; i < img.length; i++) img[i] = rnd() * 256;
  assert.equal(encodeEtc2Rgb(img, w, h).length, 2 * 2 * 8);
  assert.equal(encodeEtc2Rgba(img, w, h).length, 2 * 2 * 16);
  assert.equal(encodeEacRg11(img, w, h).length, 2 * 2 * 16);
  assert.equal(decodeEtc2Rgba(encodeEtc2Rgba(img, w, h), w, h).length, w * h * 4);
  // A 2 × 1 level and a 1 × 1 level each take one whole block.
  assert.equal(encodeEtc2Rgb(img.subarray(0, 8), 2, 1).length, 8);
  assert.equal(encodeEacRg11(img.subarray(0, 4), 1, 1).length, 16);
  // Block (1, 1) holds texels x 4..5, y 4: repeated to fill 4 × 4, a flat edge decodes as a flat block of its colour.
  const flat = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) flat.set(x >= 4 && y >= 4 ? [200, 100, 50, 77] : [0, 0, 0, 255], (y * w + x) * 4);
  const back = decodeEtc2Rgba(encodeEtc2Rgba(flat, w, h), w, h);
  const one = decodeEtc2Rgba(encodeEtc2Rgba(new Uint8Array(Array(16).fill([200, 100, 50, 77]).flat()), 4, 4), 4, 4);
  for (const x of [4, 5]) assert.deepEqual([...back.subarray((4 * w + x) * 4, (4 * w + x) * 4 + 4)], [...one.subarray(0, 4)]);
  // A 2 × 2 level fills its block with four copies of each texel, so each counts alike. Four colours on a square in
  // red and green, which no mode stores well: the best block, found offline over each mode's whole parameter space (T
  // and H over every split), is H's at a squared error of 1,777 over the four texels (T 2,043, differential 5,683,
  // individual 5,759, planar 6,671).
  const small = new Uint8Array([82, 144, 44, 255, 160, 144, 46, 255, 82, 191, 46, 255, 160, 191, 45, 255]);
  const smallBlock = encodeEtc2Rgb(small, 2, 2), smallBack = decodeEtc2Rgb(smallBlock, 2, 2);
  let squared = 0;
  for (let i = 0; i < 16; i++) if ((i & 3) !== 3) squared += (smallBack[i] - small[i]) ** 2;
  assert.ok(squared <= 1777, `2 × 2: squared error ${squared}`);
  assert.equal(modeOf(smallBlock), 'H');
});

test('the ETC2 and EAC encoders reject sizes that do not match their bytes', () => {
  assert.throws(() => encodeEtc2Rgb(new Uint8Array(15), 2, 2), /encodeEtc2Rgb: expected 16 bytes \(4 per texel of 2 × 2\), got 15/);
  assert.throws(() => encodeEtc2Rgba(new Uint8Array(16), 0, 4), /encodeEtc2Rgba: size 0 × 4 is not a positive whole number of texels/);
  assert.throws(() => encodeEacRg11(new Uint8Array(16), 2.5, 2), /encodeEacRg11: size 2.5 × 2 is not a positive whole number of texels/);
});
