// ASTC blocks that exercise every feature of the LDR decoder, with the texels src/pack/astc-decode.ts gives for them,
// for test/pack/astc.test.ts and for a GPU page that uploads the same blocks and compares what the device samples.
// A decoder and an encoder written from one reading of the specification agree with each other even where both are
// wrong; the device is the judge.
//
// Two sources:
//   - Blocks built here from their fields (composeAstcBlock below), one or a few features each: void extent, every
//     LDR colour endpoint mode (blue contraction, bit transfer and clamps included), HDR modes, two to four
//     partitions with shared and mixed modes, dual plane on each channel, weight grids smaller than the block, every
//     weight range and trit and quint colour ranges, and each illegal encoding the specification lists.
//   - Blocks made by the reference tool (KTX-Software 4.4.2) from our own images, picked to cover partitions, dual
//     planes, endpoint modes and weight and colour ranges its encoder chose. The images: 128 × 128 crops (64 × 64 for
//     the exhaustive preset) of the top-left corner of the leaf sheet of bench/gen/compressed-pack.ts
//     (leafSheet(512)), of a mosaic of random flat-shaded cells, and of the luminance of
//     docs/assets/viewer-materials.png under the leaf sheet's alpha; and, whole (512 × 512), normalMapFromHeight of
//     the leaf sheet's luminance (strength 2), X in R and Y in G. Each was encoded with
//       ktx create --format ASTC_<w>x<h>_<SRGB|UNORM>_BLOCK --assign-tf <srgb|linear> --astc-quality <preset> --threads 1 in.png out.ktx2
//     and read back with `ktx extract --raw out.ktx2 out.raw` (the blocks) and `ktx extract out.ktx2 out.png` (the
//     tool's own decode, 8 bits per channel). For every block here the tool's decode equals decodeAstc's: the sRGB
//     bytes, and the top byte of each linear value.
// The region marked <generated> was written by a script kept outside the repository from these runs and from
// decodeAstc: rebuilding it means decoding each block with decodeAstc in both transfer functions and writing the hex.
//
// Each vector holds its footprint, the 16 block bytes, and the texels decodeAstc returns: `srgb`, RGBA8 bytes as a
// _SRGB_BLOCK format decodes them before the EOTF, and `linear`, the UNORM16 interpolator values of an _UNORM_BLOCK
// format (what a device turns into C / 65536 in half precision, or C >> 8 with decode_unorm8). Texels run in rows top
// to bottom, 4 channels each. `kind` says what a device must do with it:
//   - 'ldr': a valid LDR block: every device decodes these texels (linear within its decode mode's rounding).
//   - 'hdr': an HDR endpoint mode or HDR void extent: the error colour in sRGB; a device may run a linear texture in
//     HDR mode and decode these instead (the LDR profile's magenta is guaranteed only in sRGB).
//   - 'illegal': an encoding the specification forbids: magenta, or NaNs where a linear texture runs in HDR mode.

import { astcBlockMode, iseBits, iseRange, QUINT_TABLE, TRIT_TABLE } from '../../src/pack/astc-decode.ts';

export interface AstcVector {
  readonly name: string;
  readonly kind: 'ldr' | 'hdr' | 'illegal';
  readonly footprint: readonly [number, number];
  readonly block: Uint8Array;
  /** RGBA8 texels in sRGB, as hex (2 digits per channel). */
  readonly srgb: string;
  /** UNORM16 texels in linear, as hex (4 digits per channel, most significant first). */
  readonly linear: string;
}

// ---------------------------------------------------------------------------
// Composing a block from its fields

/** The fields of a block that is not a void extent. */
export interface AstcBlockFields {
  readonly grid: readonly [number, number];
  readonly weightLevels: number;
  /** Second weight plane on channel 0 to 3 (R, G, B, A). */
  readonly plane2?: number;
  /** One colour endpoint mode per partition (1 to 4); all equal → the shared encoding. */
  readonly cems: readonly number[];
  readonly partitionIndex?: number;
  /** Stored colour values (before unquantisation), in the range the decoder derives from the free bits. */
  readonly colour: readonly number[];
  /** Stored weights (before unquantisation), grid rows top to bottom, both planes of a texel together. */
  readonly weights: readonly number[];
  /** A block mode to use as it is (for illegal grids); otherwise the lowest that gives grid, range and planes. */
  readonly mode?: number;
}

/** The lowest 11-bit block mode for a grid, weight range and plane count. */
export function astcModeFor(gw: number, gh: number, levels: number, dual: boolean): number {
  for (let m = 0; m < 2048; m++) {
    const b = astcBlockMode(m);
    if (b && (m & 0x1ff) !== 0x1fc && b.gridWidth === gw && b.gridHeight === gh && b.weightLevels === levels && b.dualPlane === dual) return m;
  }
  throw new Error(`no block mode for ${gw} × ${gh}, ${levels} levels, ${dual ? 'dual' : 'single'} plane`);
}

/** Integer sequence encoding of `values` in a range of `levels` values: one bit per entry, first bit first. */
export function iseEncodeBits(values: readonly number[], levels: number): number[] {
  const { bits: n, trits, quints } = iseRange(levels), out: number[] = [];
  const put = (v: number, k: number) => { for (let i = 0; i < k; i++) out.push((v >> i) & 1); };
  if (!trits && !quints) { for (const v of values) put(v, n); return out; }
  const group = trits ? 5 : 3, packed = trits ? [2, 2, 1, 2, 1] : [3, 2, 2], table = trits ? TRIT_TABLE : QUINT_TABLE;
  for (let g = 0; g < values.length; g += group) {
    const vs = Array.from({ length: group }, (_, k) => values[g + k] ?? 0);
    const hi = vs.map((v) => v >> n);
    // The smallest packed value that decodes to these trits or quints (its bits past the last value are then 0).
    let code = 0;
    const limit = table.length / group;
    while (code < limit && hi.some((h, k) => table[code * group + k] !== h)) code++;
    if (code === limit) throw new Error(`no ${trits ? 'trit' : 'quint'} code for [${hi}]`);
    let at = 0;
    for (let k = 0; k < group; k++) { put(vs[k] & ((1 << n) - 1), n); put(code >> at, packed[k]); at += packed[k]; }
  }
  return out.slice(0, iseBits(values.length, levels));
}

/** A 16-byte block from its fields, laid out as the specification's block layout describes. */
export function composeAstcBlock(f: AstcBlockFields): Uint8Array {
  const bits = new Uint8Array(128);
  const put = (at: number, v: number, n: number) => { for (let i = 0; i < n; i++) bits[at + i] = (v >> i) & 1; };
  const dual = f.plane2 !== undefined, parts = f.cems.length;
  put(0, f.mode ?? astcModeFor(f.grid[0], f.grid[1], f.weightLevels, dual), 11);
  put(11, parts - 1, 2);
  const w = iseEncodeBits(f.weights, f.weightLevels);
  for (let i = 0; i < w.length; i++) bits[127 - i] = w[i];
  let below = 128 - w.length;
  if (parts === 1) put(13, f.cems[0], 4);
  else {
    put(13, f.partitionIndex ?? 0, 10);
    if (f.cems.every((c) => c === f.cems[0])) put(23, f.cems[0] << 2, 6);
    else {
      const base = Math.min(...f.cems.map((c) => c >> 2));
      let all = base + 1;
      f.cems.forEach((c, p) => { all |= ((c >> 2) - base) << (2 + p); all |= (c & 3) << (2 + parts + 2 * p); });
      put(23, all & 0x3f, 6);
      const extra = 3 * parts - 4;
      below -= extra;
      put(below, all >> 6, extra);
    }
  }
  if (dual) { below -= 2; put(below, f.plane2 ?? 0, 2); }
  // The colour range is the largest whose values fit in the free bits (the decoder derives it the same way).
  const c = f.colour, start = parts === 1 ? 17 : 29;
  const levels = [256, 192, 160, 128, 96, 80, 64, 48, 40, 32, 24, 20, 16, 12, 10, 8, 6].find((l) => start + iseBits(c.length, l) <= below) ?? 6;
  if (c.some((v) => v >= levels)) throw new Error(`colour values ${c} do not fit ${levels} levels`);
  if (f.weights.some((v) => v >= f.weightLevels)) throw new Error(`weights do not fit ${f.weightLevels} levels`);
  const cb = iseEncodeBits(c, levels);
  for (let i = 0; i < cb.length; i++) bits[start + i] = cb[i];
  const out = new Uint8Array(16);
  for (let i = 0; i < 128; i++) out[i >> 3] |= bits[i] << (i & 7);
  return out;
}

/** A void-extent block: UNORM16 RGBA, an extent (min s, max s, min t, max t; all ones by default) and flag bits. */
export function voidExtentBlock(rgba: readonly number[], extent = [0x1fff, 0x1fff, 0x1fff, 0x1fff], hdr = false, reserved = 3): Uint8Array {
  const out = new Uint8Array(16), bits = new Uint8Array(128);
  const put = (at: number, v: number, n: number) => { for (let i = 0; i < n; i++) bits[at + i] = Math.floor(v / 2 ** i) % 2; };
  put(0, 0x1fc, 9);
  put(9, hdr ? 1 : 0, 1);
  put(10, reserved, 2);
  put(12, extent[0], 13); put(25, extent[1], 13); put(38, extent[2], 13); put(51, extent[3], 13);
  for (let c = 0; c < 4; c++) put(64 + 16 * c, rgba[c], 16);
  for (let i = 0; i < 128; i++) out[i >> 3] |= bits[i] << (i & 7);
  return out;
}

// ---------------------------------------------------------------------------
// Hand-built blocks

/** 16 weights of a 4 × 4 grid cycling through a range's stored values. */
function ramp(levels: number, count = 16, step = 1): number[] {
  return Array.from({ length: count }, (_, i) => (i * step) % levels);
}

interface HandVector {
  readonly name: string;
  readonly kind: AstcVector['kind'];
  readonly footprint: readonly [number, number];
  readonly block: Uint8Array;
}

const F44 = [4, 4] as const;

export const ASTC_HAND_BLOCKS: readonly HandVector[] = [
  // Void extent: a constant colour stored as UNORM16, with or without an extent.
  { name: 'void extent', kind: 'ldr', footprint: F44, block: voidExtentBlock([0x1234, 0x8000, 0xffff, 0x00ff]) },
  { name: 'void extent with an extent', kind: 'ldr', footprint: [6, 6], block: voidExtentBlock([0xfedc, 0x0101, 0x7f80, 0xc000], [0, 100, 5, 6]) },
  { name: 'void extent, HDR flag', kind: 'hdr', footprint: F44, block: voidExtentBlock([0x3c00, 0x3c00, 0x3c00, 0x3c00], undefined, true) },
  { name: 'void extent, reserved bit 10 clear', kind: 'illegal', footprint: F44, block: voidExtentBlock([0x8000, 0x8000, 0x8000, 0xffff], undefined, false, 2) },
  { name: 'void extent, min s not below max s', kind: 'illegal', footprint: F44, block: voidExtentBlock([0x8000, 0x8000, 0x8000, 0xffff], [50, 50, 0, 10]) },
  // Each LDR colour endpoint mode, 8-bit colour values, a 4 × 4 grid of 2-bit weights.
  { name: 'mode 0: luminance direct', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [0], colour: [20, 230], weights: ramp(4) }) },
  { name: 'mode 1: luminance base + offset', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [1], colour: [0x80, 0xc5], weights: ramp(4) }) },
  { name: 'mode 1: offset clamped at 255', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [1], colour: [0xf0, 0xff], weights: ramp(4) }) },
  { name: 'mode 4: luminance and alpha direct', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [4], colour: [10, 240, 255, 30], weights: ramp(4) }) },
  { name: 'mode 5: luminance and alpha base + offset, clamped', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [5], colour: [0x10, 0x40, 0xff, 0x9e], weights: ramp(4) }) },
  { name: 'mode 6: RGB base + scale', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [6], colour: [200, 100, 50, 128], weights: ramp(4) }) },
  { name: 'mode 8: RGB direct', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [8], colour: [10, 250, 200, 20, 60, 70], weights: ramp(4) }) },
  { name: 'mode 8: RGB direct, blue contracted', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [8], colour: [250, 10, 20, 200, 70, 60], weights: ramp(4) }) },
  { name: 'mode 9: RGB base + offset', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [9], colour: [200, 40, 44, 236, 144, 138], weights: ramp(4) }) },
  { name: 'mode 9: negative offsets, blue contracted and clamped', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [9], colour: [20, 68, 244, 196, 60, 88], weights: ramp(4) }) },
  { name: 'mode 10: RGB base + scale and two alphas', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [10], colour: [240, 120, 60, 64, 0, 255], weights: ramp(4) }) },
  { name: 'mode 12: RGBA direct', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [12], colour: [5, 250, 100, 120, 200, 30, 255, 0], weights: ramp(4) }) },
  { name: 'mode 12: RGBA direct, blue contracted', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [12], colour: [250, 5, 120, 100, 30, 200, 0, 255], weights: ramp(4) }) },
  { name: 'mode 13: RGBA base + offset', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [13], colour: [120, 20, 140, 20, 160, 20, 144, 192], weights: ramp(4) }) },
  { name: 'mode 13: negative offsets, blue contracted', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [13], colour: [200, 120, 100, 120, 60, 100, 255, 100], weights: ramp(4) }) },
  // sRGB widens alpha as it widens colour (or by bit replication, by the extension's text): alpha 0 to 101 at weight
  // 32 decodes to 51 the first way and 50 the other.
  { name: 'sRGB alpha widening', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 3, cems: [4], colour: [0, 101, 0, 101], weights: ramp(3) }) },
  // HDR endpoint modes: the error colour in the LDR profile, for the texels of their partition only.
  { name: 'mode 11: HDR RGB', kind: 'hdr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, cems: [11], colour: [10, 250, 200, 20, 60, 70], weights: ramp(4) }) },
  { name: 'two partitions, modes 8 and 11 (HDR)', kind: 'hdr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 3, cems: [8, 11], partitionIndex: 3, colour: [4, 44, 6, 40, 8, 38, 1, 2, 3, 4, 5, 6], weights: ramp(3) }) },
  // Dual plane, the second plane on each channel in turn; trit and quint weights and colour.
  { name: 'dual plane on R, trit colour', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 4, plane2: 0, cems: [12], colour: [3, 36, 30, 8, 12, 25, 39, 1], weights: ramp(4, 32) }) },
  { name: 'dual plane on G, trit weights', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 3, plane2: 1, cems: [8], colour: [10, 200, 220, 30, 100, 110], weights: ramp(3, 32, 2) }) },
  { name: 'dual plane on B, 3 × 3 grid', kind: 'ldr', footprint: [6, 5], block: composeAstcBlock({ grid: [3, 3], weightLevels: 6, plane2: 2, cems: [8], colour: [5, 250, 60, 70, 250, 5], weights: ramp(6, 18) }) },
  { name: 'dual plane on A, quint weights', kind: 'ldr', footprint: [5, 5], block: composeAstcBlock({ grid: [4, 4], weightLevels: 5, plane2: 3, cems: [4], colour: [40, 200, 255, 0], weights: ramp(5, 32, 3) }) },
  // Partitions: shared and mixed modes, small blocks (fewer than 31 texels, coordinates doubled) and larger ones.
  { name: 'two partitions, shared mode 8', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 3, cems: [8, 8], partitionIndex: 3, colour: [8, 55, 10, 50, 12, 48, 60, 5, 2, 8, 50, 15], weights: ramp(3) }) },
  { name: 'two partitions, small 5 × 4 block', kind: 'ldr', footprint: [5, 4], block: composeAstcBlock({ grid: [5, 4], weightLevels: 3, cems: [0, 4], partitionIndex: 3, colour: [0, 255, 200, 40, 255, 128], weights: ramp(3, 20) }) },
  { name: 'three partitions, modes 4, 8 and 9', kind: 'ldr', footprint: [6, 6], block: composeAstcBlock({ grid: [4, 4], weightLevels: 3, cems: [4, 8, 9], partitionIndex: 104, colour: [1, 14, 15, 2, 3, 12, 4, 11, 5, 10, 15, 0, 9, 12, 14, 7], weights: ramp(3) }) },
  { name: 'four partitions, modes 0, 1, 4 and 5', kind: 'ldr', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 3, cems: [0, 1, 4, 5], partitionIndex: 14, colour: [0, 39, 5, 30, 10, 20, 39, 2, 33, 7, 25, 16], weights: ramp(3) }) },
  // Weight grids smaller than the block (infill), every weight range at least once.
  { name: 'infill: 3 × 3 grid in 8 × 8', kind: 'ldr', footprint: [8, 8], block: composeAstcBlock({ grid: [3, 3], weightLevels: 8, cems: [8], colour: [0, 255, 0, 255, 0, 255], weights: [0, 7, 0, 7, 0, 7, 0, 7, 3] }) },
  { name: 'infill: 5 × 4 grid in 12 × 12, 12-level weights', kind: 'ldr', footprint: [12, 12], block: composeAstcBlock({ grid: [5, 4], weightLevels: 12, cems: [12], colour: [0, 23, 23, 0, 4, 18, 23, 12], weights: ramp(12, 20, 5) }) },
  { name: 'infill: 4 × 3 grid in 10 × 6, 10-level weights', kind: 'ldr', footprint: [10, 6], block: composeAstcBlock({ grid: [4, 3], weightLevels: 10, cems: [6], colour: [250, 128, 20, 90], weights: ramp(10, 12, 3) }) },
  { name: 'infill: 6 × 4 grid in 8 × 5, 8-level weights', kind: 'ldr', footprint: [8, 5], block: composeAstcBlock({ grid: [6, 4], weightLevels: 8, cems: [0], colour: [0, 255], weights: ramp(8, 24, 3) }) },
  { name: 'infill: 3 × 5 grid in 6 × 6, 16-level weights', kind: 'ldr', footprint: [6, 6], block: composeAstcBlock({ grid: [3, 5], weightLevels: 16, cems: [8], colour: [250, 0, 0, 250, 128, 128], weights: ramp(16, 15, 7) }) },
  { name: 'infill: 7 × 5 grid in 8 × 6, 2-level weights', kind: 'ldr', footprint: [8, 6], block: composeAstcBlock({ grid: [7, 5], weightLevels: 2, cems: [4], colour: [0, 255, 255, 0], weights: ramp(2, 35, 1) }) },
  { name: 'infill: 4 × 4 grid in 10 × 5, 20-level weights', kind: 'ldr', footprint: [10, 5], block: composeAstcBlock({ grid: [4, 4], weightLevels: 20, cems: [8], colour: [2, 90, 3, 85, 5, 80], weights: ramp(20, 16, 7) }) },
  { name: 'infill: 4 × 3 grid in 10 × 8, 24-level weights', kind: 'ldr', footprint: [10, 8], block: composeAstcBlock({ grid: [4, 3], weightLevels: 24, cems: [0], colour: [10, 245], weights: ramp(24, 12, 5) }) },
  { name: 'infill: 3 × 2 grid in 10 × 10, 32-level weights', kind: 'ldr', footprint: [10, 10], block: composeAstcBlock({ grid: [3, 2], weightLevels: 32, cems: [8], colour: [0, 255, 128, 128, 255, 0], weights: [0, 13, 31, 31, 18, 0] }) },
  { name: 'infill: 8 × 7 grid in 12 × 10, 2-level weights', kind: 'ldr', footprint: [12, 10], block: composeAstcBlock({ grid: [8, 7], weightLevels: 2, cems: [0], colour: [0, 255], weights: ramp(2, 56, 1) }) },
  { name: '5 × 5 grid in 5 × 5, 6-level weights', kind: 'ldr', footprint: [5, 5], block: composeAstcBlock({ grid: [5, 5], weightLevels: 6, cems: [8], colour: [0, 191, 0, 191, 0, 191], weights: ramp(6, 25) }) },
  // Illegal encodings: the error colour throughout.
  { name: 'reserved block mode', kind: 'illegal', footprint: F44, block: composeAstcBlock({ mode: 0x200, grid: [4, 4], weightLevels: 4, cems: [8], colour: [1, 2, 3, 4, 5, 6], weights: ramp(4) }) },
  { name: 'grid larger than the footprint', kind: 'illegal', footprint: F44, block: composeAstcBlock({ grid: [5, 4], weightLevels: 3, cems: [0], colour: [0, 255], weights: ramp(3, 20) }) },
  { name: 'more than 64 weights', kind: 'illegal', footprint: [12, 12], block: composeAstcBlock({ grid: [9, 8], weightLevels: 2, cems: [0], colour: [0, 255], weights: ramp(2, 72) }) },
  { name: 'more than 96 weight bits', kind: 'illegal', footprint: [8, 8], block: composeAstcBlock({ grid: [7, 7], weightLevels: 4, cems: [0], colour: [0, 5], weights: ramp(4, 49) }) },
  { name: 'fewer than 24 weight bits', kind: 'illegal', footprint: F44, block: composeAstcBlock({ grid: [2, 2], weightLevels: 32, cems: [0], colour: [0, 255], weights: [0, 10, 20, 31] }) },
  { name: 'more than 18 colour values', kind: 'illegal', footprint: [6, 6], block: composeAstcBlock({ grid: [3, 3], weightLevels: 8, cems: [12, 12, 12], colour: [], weights: ramp(8, 9) }) },
  { name: 'too few colour bits', kind: 'illegal', footprint: F44, block: composeAstcBlock({ grid: [4, 4], weightLevels: 16, cems: [12, 12], colour: [], weights: ramp(16) }) },
  { name: 'dual plane with four partitions', kind: 'illegal', footprint: F44, block: composeAstcBlock({ grid: [3, 3], weightLevels: 4, plane2: 0, cems: [0, 0, 0, 0], colour: [], weights: ramp(4, 18) }) },
];

// ---------------------------------------------------------------------------
// Expected texels and foreign blocks (written by a script from decodeAstc and the reference tool's output)

// <generated>
const EXPECTED: Record<string, readonly [string, string]> = {
  'void extent': [
    '1280ff001280ff001280ff001280ff001280ff001280ff001280ff001280ff001280ff001280ff001280ff001280ff001280ff001280ff001280ff001280ff00',
    '12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff12348000ffff00ff',
  ],
  'void extent with an extent': [
    'fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0fe017fc0',
    'fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000fedc01017f80c000',
  ],
  'void extent, HDR flag': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'void extent, reserved bit 10 clear': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'void extent, min s not below max s': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'mode 0: luminance direct': [
    '141414ff595959ffa1a1a1ffe6e6e6ff141414ff595959ffa1a1a1ffe6e6e6ff141414ff595959ffa1a1a1ffe6e6e6ff141414ff595959ffa1a1a1ffe6e6e6ff',
    '141414141414ffff594159415941ffffa1b9a1b9a1b9ffffe6e6e6e6e6e6ffff141414141414ffff594159415941ffffa1b9a1b9a1b9ffffe6e6e6e6e6e6ffff141414141414ffff594159415941ffffa1b9a1b9a1b9ffffe6e6e6e6e6e6ffff141414141414ffff594159415941ffffa1b9a1b9a1b9ffffe6e6e6e6e6e6ffff',
  ],
  'mode 1: luminance base + offset': [
    'e0e0e0ffe2e2e2ffe3e3e3ffe5e5e5ffe0e0e0ffe2e2e2ffe3e3e3ffe5e5e5ffe0e0e0ffe2e2e2ffe3e3e3ffe5e5e5ffe0e0e0ffe2e2e2ffe3e3e3ffe5e5e5ff',
    'e0e0e0e0e0e0ffffe286e286e286ffffe43fe43fe43fffffe5e5e5e5e5e5ffffe0e0e0e0e0e0ffffe286e286e286ffffe43fe43fe43fffffe5e5e5e5e5e5ffffe0e0e0e0e0e0ffffe286e286e286ffffe43fe43fe43fffffe5e5e5e5e5e5ffffe0e0e0e0e0e0ffffe286e286e286ffffe43fe43fe43fffffe5e5e5e5e5e5ffff',
  ],
  'mode 1: offset clamped at 255': [
    'fcfcfcfffdfdfdfffefefefffffffffffcfcfcfffdfdfdfffefefefffffffffffcfcfcfffdfdfdfffefefefffffffffffcfcfcfffdfdfdfffefefeffffffffff',
    'fcfcfcfcfcfcfffffdf9fdf9fdf9ffffff02ff02ff02fffffffffffffffffffffcfcfcfcfcfcfffffdf9fdf9fdf9ffffff02ff02ff02fffffffffffffffffffffcfcfcfcfcfcfffffdf9fdf9fdf9ffffff02ff02ff02fffffffffffffffffffffcfcfcfcfcfcfffffdf9fdf9fdf9ffffff02ff02ff02ffffffffffffffffffff',
  ],
  'mode 4: luminance and alpha direct': [
    '0a0a0aff555555b5a5a5a568f0f0f01e0a0a0aff555555b5a5a5a568f0f0f01e0a0a0aff555555b5a5a5a568f0f0f01e0a0a0aff555555b5a5a5a568f0f0f01e',
    '0a0a0a0a0a0affff55cd55cd55cdb5e1a52da52da52d683cf0f0f0f0f0f01e1e0a0a0a0a0a0affff55cd55cd55cdb5e1a52da52da52d683cf0f0f0f0f0f01e1e0a0a0a0a0a0affff55cd55cd55cdb5e1a52da52da52d683cf0f0f0f0f0f01e1e0a0a0a0a0a0affff55cd55cd55cdb5e1a52da52da52d683cf0f0f0f0f0f01e1e',
  ],
  'mode 5: luminance and alpha base + offset, clamped': [
    '080808ff050505ff030303ff000000ff080808ff050505ff030303ff000000ff080808ff050505ff030303ff000000ff080808ff050505ff030303ff000000ff',
    '080808080808ffff056505650565ffff02a302a302a3ffff000000000000ffff080808080808ffff056505650565ffff02a302a302a3ffff000000000000ffff080808080808ffff056505650565ffff02a302a302a3ffff000000000000ffff080808080808ffff056505650565ffff02a302a302a3ffff000000000000ffff',
  ],
  'mode 6: RGB base + scale': [
    '643219ff854221ffa7542affc86432ff643219ff854221ffa7542affc86432ff643219ff854221ffa7542affc86432ff643219ff854221ffa7542affc86432ff',
    '646432321919ffff855542aa2155ffffa7d753ec29f6ffffc8c864643232ffff646432321919ffff855542aa2155ffffa7d753ec29f6ffffc8c864643232ffff646432321919ffff855542aa2155ffffa7d753ec29f6ffffc8c864643232ffff646432321919ffff855542aa2155ffffa7d753ec29f6ffffc8c864643232ffff',
  ],
  'mode 8: RGB direct': [
    '0ac83cff598d3fffab4f43fffa1446ff0ac83cff598d3fffab4f43fffa1446ff0ac83cff598d3fffab4f43fffa1446ff0ac83cff598d3fffab4f43fffa1446ff',
    '0a0ac8c83c3cffff59198d7d3f87ffffabeb4f5f42fbfffffafa14144646ffff0a0ac8c83c3cffff59198d7d3f87ffffabeb4f5f42fbfffffafa14144646ffff0a0ac8c83c3cffff59198d7d3f87ffffabeb4f5f42fbfffffafa14144646ffff0a0ac8c83c3cffff59198d7d3f87ffffabeb4f5f42fbfffffafa14144646ffff',
  ],
  'mode 8: RGB direct, blue contracted': [
    '23823cff4c663fff774943ffa02d46ff23823cff4c663fff774943ffa02d46ff23823cff4c663fff774943ffa02d46ff23823cff4c663fff774943ffa02d46ff',
    '232382823c3cffff4c5066823f87ffff7773492d42fbffffa0a02d2d4646ffff232382823c3cffff4c5066823f87ffff7773492d42fbffffa0a02d2d4646ffff232382823c3cffff4c5066823f87ffff7773492d42fbffffa0a02d2d4646ffff232382823c3cffff4c5066823f87ffff7773492d42fbffffa0a02d2d4646ffff',
  ],
  'mode 9: RGB base + offset': [
    '6496c8ff6b93caff718fcbff788ccdff6496c8ff6b93caff718fcbff788ccdff6496c8ff6b93caff718fcbff788ccdff6496c8ff6b93caff718fcbff788ccdff',
    '64649696c8c8ffff6afb934bca6effff71e18fd7cc27ffff78788c8ccdcdffff64649696c8c8ffff6afb934bca6effff71e18fd7cc27ffff78788c8ccdcdffff64649696c8c8ffff6afb934bca6effff71e18fd7cc27ffff78788c8ccdcdffff64649696c8c8ffff6afb934bca6effff71e18fd7cc27ffff78788c8ccdcdffff',
  ],
  'mode 9: negative offsets, blue contracted and clamped': [
    '00730aff077b11ff0d8417ff148c1eff00730aff077b11ff0d8417ff148c1eff00730aff077b11ff0d8417ff148c1eff00730aff077b11ff0d8417ff148c1eff',
    '000073730a0affff06977baf10a1ffff0d7d84501787ffff14148c8c1e1effff000073730a0affff06977baf10a1ffff0d7d84501787ffff14148c8c1e1effff000073730a0affff06977baf10a1ffff0d7d84501787ffff14148c8c1e1effff000073730a0affff06977baf10a1ffff0d7d84501787ffff14148c8c1e1effff',
  ],
  'mode 10: RGB base + scale and two alphas': [
    '3c1e0f00773c1e54b55a2dabf0783cff3c1e0f00773c1e54b55a2dabf0783cff3c1e0f00773c1e54b55a2dabf0783cff3c1e0f00773c1e54b55a2dabf0783cff',
    '3c3c1e1e0f0f000077873bc41de25400b5a55ad22d69abfff0f078783c3cffff3c3c1e1e0f0f000077873bc41de25400b5a55ad22d69abfff0f078783c3cffff3c3c1e1e0f0f000077873bc41de25400b5a55ad22d69abfff0f078783c3cffff3c3c1e1e0f0f000077873bc41de25400b5a55ad22d69abfff0f078783c3cffff',
  ],
  'mode 12: RGBA direct': [
    '0564c8ff556b90abaa715654fa781e000564c8ff556b90abaa715654fa781e000564c8ff556b90abaa715654fa781e000564c8ff556b90abaa715654fa781e00',
    '05056464c8c8ffff55b96afb90c8abffaa4671e1561e5400fafa78781e1e000005056464c8c8ffff55b96afb90c8abffaa4671e1561e5400fafa78781e1e000005056464c8c8ffff55b96afb90c8abffaa4671e1561e5400fafa78781e1e000005056464c8c8ffff55b96afb90c8abffaa4671e1561e5400fafa78781e1e0000',
  ],
  'mode 12: RGBA direct, blue contracted': [
    '6696c8ff727d90ab806456548c4b1e006696c8ff727d90ab806456548c4b1e006696c8ff727d90ab806456548c4b1e006696c8ff727d90ab806456548c4b1e00',
    '66669696c8c8ffff72ea7de190c8abff80086400561e54008c8c4b4b1e1e000066669696c8c8ffff72ea7de190c8abff80086400561e54008c8c4b4b1e1e000066669696c8c8ffff72ea7de190c8abff80086400561e54008c8c4b4b1e1e000066669696c8c8ffff72ea7de190c8abff80086400561e54008c8c4b4b1e1e0000',
  ],
  'mode 13: RGBA base + offset': [
    '3c4650c83f4953be434d57b346505aa83c4650c83f4953be434d57b346505aa83c4650c83f4953be434d57b346505aa83c4650c83f4953be434d57b346505aa8',
    '3c3c46465050c8c83f874991539bbe3e42fb4d05570fb333464650505a5aa8a83c3c46465050c8c83f874991539bbe3e42fb4d05570fb333464650505a5aa8a83c3c46465050c8c83f874991539bbe3e42fb4d05570fb333464650505a5aa8a83c3c46465050c8c83f874991539bbe3e42fb4d05570fb333464650505a5aa8a8',
  ],
  'mode 13: negative offsets, blue contracted': [
    '381f10713b2215763e25197a41281e7f381f10713b2215763e25197a41281e7f381f10713b2215763e25197a41281e7f381f10713b2215763e25197a41281e7f',
    '38381f1f101071713b2f221614ad760e3e4a253119817ae2414128281e1e7f7f38381f1f101071713b2f221614ad760e3e4a253119817ae2414128281e1e7f7f38381f1f101071713b2f221614ad760e3e4a253119817ae2414128281e1e7f7f38381f1f101071713b2f221614ad760e3e4a253119817ae2414128281e1e7f7f',
  ],
  'sRGB alpha widening': [
    '00000000333333336565656500000000333333336565656500000000333333336565656500000000333333336565656500000000333333336565656500000000',
    '000000000000000032b332b332b332b36565656565656565000000000000000032b332b332b332b36565656565656565000000000000000032b332b332b332b36565656565656565000000000000000032b332b332b332b36565656565656565000000000000000032b332b332b332b365656565656565650000000000000000',
  ],
  'mode 11: HDR RGB': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'two partitions, modes 8 and 11 (HDR)': [
    'ff00ffff463e3effff00ffffff00ffff463e3eff6c4c3bffff00ffffff00ffff6c4c3bffff00ffffff00ffff6c4c3bff203041ffff00ffffff00ffff203041ff',
    'ffff0000ffffffff46463e3e3e3effffffff0000ffffffffffff0000ffffffff46463e3e3e3effff6c6c4c4c3b3bffffffff0000ffffffffffff0000ffffffff6c6c4c4c3b3bffffffff0000ffffffffffff0000ffffffff6c6c4c4c3b3bffff202030304141ffffffff0000ffffffffffff0000ffffffff202030304141ffff',
  ],
  'dual plane on R, trit colour': [
    '847db9ffa8727ed7847db9ffa8727ed7847db9ffa8727ed7847db9ffa8727ed7847db9ffa8727ed7847db9ffa8727ed7847db9ffa8727ed7847db9ffa8727ed7',
    '843c7d7db9b9ffffa8a872067e5ed833843c7d7db9b9ffffa8a872067e5ed833843c7d7db9b9ffffa8a872067e5ed833843c7d7db9b9ffffa8a872067e5ed833843c7d7db9b9ffffa8a872067e5ed833843c7d7db9b9ffffa8a872067e5ed833843c7d7db9b9ffffa8a872067e5ed833843c7d7db9b9ffffa8a872067e5ed833',
  ],
  'dual plane on G, trit weights': [
    '0a1e64ff69dc69ffc87d6eff0a1e64ff69dc69ffc87d6eff0a1e64ff69dc69ffc87d6eff0a1e64ff69dc69ffc87d6eff0a1e64ff69dc69ffc87d6eff0a1e64ff',
    '0a0a1e1e6464ffff6969dcdc6969ffffc8c87d7d6e6effff0a0a1e1e6464ffff6969dcdc6969ffffc8c87d7d6e6effff0a0a1e1e6464ffff6969dcdc6969ffffc8c87d7d6e6effff0a0a1e1e6464ffff6969dcdc6969ffffc8c87d7d6e6effff0a0a1e1e6464ffff6969dcdc6969ffffc8c87d7d6e6effff0a0a1e1e6464ffff',
  ],
  'dual plane on B, 3 × 3 grid': [
    '053c05ff183d14ff2b3e2bff3b3e3bff523f52ff654065ff053c05ff183d14ff2b3e2bff3b3e3bff523f52ff654065ff053c05ff183d14ff2b3e2bff3b3e3bff523f52ff654065ff053c05ff183d14ff2b3e2bff3b3e3bff523f52ff654065ff053c05ff183d14ff2b3e2bff3b3e3bff523f52ff654065ff',
    '05053c3c0505ffff183c3d051464ffff2b733dce2b73ffff3ad33e6e3ad3ffff51e23f5f51e2ffff651940286519ffff05053c3c0505ffff183c3d051464ffff2b733dce2b73ffff3ad33e6e3ad3ffff51e23f5f51e2ffff651940286519ffff05053c3c0505ffff183c3d051464ffff2b733dce2b73ffff3ad33e6e3ad3ffff51e23f5f51e2ffff651940286519ffff05053c3c0505ffff183c3d051464ffff2b733dce2b73ffff3ad33e6e3ad3ffff51e23f5f51e2ffff651940286519ffff05053c3c0505ffff183c3d051464ffff2b733dce2b73ffff3ad33e6e3ad3ffff51e23f5f51e2ffff651940286519ffff',
  ],
  'dual plane on A, quint weights': [
    '282828404646461064646480828282efa0a0a0bfa0a0a0704e4e4e40464646386464646c828282efb4b4b49f878787705a5a5a404646463864646480969696cfb4b4b49f878787704e4e4e4046464610787878ff969696cfb4b4b49fa0a0a07028282840',
    '282828282828400046464646464610006464646464648000828282828282efffa0a0a0a0a0a0bfffa0a0a0a0a0a070004dce4dce4dce400046464646464638006464646464646c00828282828282efffb4b4b4b4b4b49fff87878787878770005a5a5a5a5a5a400046464646464638006464646464648000969696969696cfffb4b4b4b4b4b49fff87878787878770004dce4dce4dce40004646464646461000787878787878ffff969696969696cfffb4b4b4b4b4b49fffa0a0a0a0a0a070002828282828284000',
  ],
  'two partitions, shared mode 8': [
    '282e3cff807a7affdf69cbff282e3cff807a7affdfcbc3ff282e3cff844c84ffdfcbc3ff282e3cff844c84ffdfcbc3ff202830ff844c84ffdf69cbff202830ff',
    '28282e2e3c3cffff800079fa79faffffdfdf6969cbcbffff28282e2e3c3cffff800079fa79faffffdfdfcbcbc3c3ffff28282e2e3c3cffff84044bcc8404ffffdfdfcbcbc3c3ffff28282e2e3c3cffff84044bcc8404ffffdfdfcbcbc3c3ffff202028283030ffff84044bcc8404ffffdfdf6969cbcbffff202028283030ffff',
  ],
  'two partitions, small 5 × 4 block': [
    'c8c8c8ff808080ff28282880c8c8c8ff808080ffffffffff000000ff787878c028282880c8c8c8ff808080ff28282880c8c8c8ff808080ffffffffff000000ff787878c028282880000000ff808080ff',
    'c8c8c8c8c8c8ffff800080008000ffff2828282828288080c8c8c8c8c8c8ffff800080008000ffffffffffffffffffff000000000000ffff787878787878c0402828282828288080c8c8c8c8c8c8ffff800080008000ffff2828282828288080c8c8c8c8c8c8ffff800080008000ffffffffffffffffffff000000000000ffff787878787878c0402828282828288080000000000000ffff800080008000ffff',
  ],
  'three partitions, modes 4, 8 and 9': [
    '789272ff799774ff8e8b87ffbeb0a2ff938e8aff334455ff799774ff938e8affa19a92ff7b7c7dff6c7175ff799774ff7a9b75ffa19a92ffa19a92ff799573ff799673ff7a9b75ffbeb0a2ff799974ff799573ff799874ff7a9b75ff7ba077ff9b9b9b75646464ac4f4f4fc19494947ca9a9a9679b9b9b75111111ff565656ba9494947cd9d9d9379b9b9b75111111ff',
    '787892927272ffff796997477404ffff8e668b3387ffffffbe66b088a2aaffff93338eee8aaaffff333344445555ffff796997477404ffff93338eee8aaaffffa1999a2292aaffff7b337c447d55ffff6ccc71117555ffff796997477404ffff7a429b83756dffffa1999a2292aaffffa1999a2292aaffff790995657363ffff795196ce73dbffff7a429b83756dffffbe66b088a2aaffff79e199a174ccffff790995657363ffff79b198b0747cffff7a429b83756dffff7b33a03876ffffff9bbb9bbb9bbb7555644464446444accc4f774f774f77c19994cc94cc94cc7c44a999a999a99967779bbb9bbb9bbb7555111111111111ffff566656665666baaa94cc94cc94cc7c44da21da21da2136ef9bbb9bbb9bbb7555111111111111ffff',
  ],
  'four partitions, modes 0, 1, 4 and 5': [
    'f2f2f2763b3b3b524e4e4e2027272784f9f9f979848484ff000000ff424242ffffffff7c272727843b3b3b52a4a4a4fff2f2f2763b3b3b52a4a4a4ff6f6f6fff',
    'f2f2f2f2f2f276763abb3abb3abb52524e4e4e4e4e4e20202727272727278484f979f979f9797979848484848484ffff000000000000ffff424242424242ffffffffffffffff7c7c27272727272784843abb3abb3abb5252a4a4a4a4a4a4fffff2f2f2f2f2f276763abb3abb3abb5252a4a4a4a4a4a4ffff6f6f6f6f6f6fffff',
  ],
  'infill: 3 × 3 grid in 8 × 8': [
    '000000ff505050ff8f8f8fffdfdfdfffdfdfdfff8f8f8fff505050ff000000ff505050ff606060ff808080ffafafafffafafafff808080ff606060ff505050ff8f8f8fff808080ff808080ff707070ff707070ff808080ff808080ff8f8f8fffdfdfdfffafafafff707070ff404040ff404040ff707070ffafafafffdfdfdfffdfdfdfffafafafff707070ff404040ff404040ff787878ffb7b7b7ffebebebff8f8f8fff808080ff808080ff707070ff787878ff939393ff9f9f9fffbfbfbfff505050ff606060ff808080ffafafafffb7b7b7ff9f9f9fff979797ff9b9b9bff000000ff505050ff8f8f8fffdfdfdfffebebebffbfbfbfff9b9b9bff6c6c6cff',
    '000000000000ffff500050005000ffff8fff8fff8fffffffdfffdfffdfffffffdfffdfffdfffffff8fff8fff8fffffff500050005000ffff000000000000ffff500050005000ffff600060006000ffff800080008000ffffafffafffafffffffafffafffafffffff800080008000ffff600060006000ffff500050005000ffff8fff8fff8fffffff800080008000ffff800080008000ffff700070007000ffff700070007000ffff800080008000ffff800080008000ffff8fff8fff8fffffffdfffdfffdfffffffafffafffafffffff700070007000ffff400040004000ffff400040004000ffff700070007000ffffafffafffafffffffdfffdfffdfffffffdfffdfffdfffffffafffafffafffffff700070007000ffff400040004000ffff400040004000ffff780078007800ffffb7ffb7ffb7ffffffebffebffebffffff8fff8fff8fffffff800080008000ffff800080008000ffff700070007000ffff780078007800ffff93ff93ff93ffffff9fff9fff9fffffffbfffbfffbfffffff500050005000ffff600060006000ffff800080008000ffffafffafffafffffffb7ffb7ffb7ffffff9fff9fff9fffffff97ff97ff97ffffff9bff9bff9bffffff000000000000ffff500050005000ffff8fff8fff8fffffffdfffdfffdfffffffebffebffebffffffbfffbfffbfffffff9bff9bff9bffffff6c006c006c00ffff',
  ],
  'infill: 5 × 4 grid in 12 × 12, 12-level weights': [
    '5e1b374d49343b61344d3f74285c4180334e3f753e423d6b40403d6a39473e70324f3f763a463e6f46383b63542839574f2d3a5b45393b64364b3e7230523f78364b3e723f413d6a413d3c683e423d6b3d433d6c3f413d6a413d3c6849343b613c443d6d39473e703b453d6e38493e713c443d6d3f413d6a413d3c68433b3c6646383b6346383b6340403d6a3d433d6c2c56407b354c3e733e423d6b403e3c693f413d6a3d433d6c40403d6a48353b61502c3a5a4b323a5f40403d6a334e3f7524614183324f3f763e423d6b46383b63413d3c68403e3c69433b3c6649343b61542639564b323a5f3f413d6a2d55407a324f3f7639473e703c443d6d403e3c6946383b6348353b6149343b6149343b61443a3c65443a3c653c443d6d344d3f743d433d6c3c443d6d3c443d6d40403d6a45393b644d303a5d4c313a5e413d3c683d433d6c3c443d6d39473e703b453d6e4b323a5f423c3c673e423d6b3b453d6e49343b6154263956522a3959413d3c682c56407b30523f78374a3e72413d3c6848353b61433b3c663f413d6a3f413d6a48353b61512b39594e2e3a5c3f413d6a2f533f7931513f773a463e6f413d3c68413d3c68433b3c66423c3c6746383b63433b3c66413d3c683f413d6a3c443d6d38493e71374a3e723d433d6c40403d6a38493e71413d3c6847363b6249343b61413d3c68344d3f7431513f773b453d6e3d433d6c3f413d6a3d433d6c3e423d6b31513f773e423d6b4b323a5f512b39593e423d6b2b59407d295b417f374a3e7245393b6445393b64403e3c693c443d6d',
    '5e5e1b1b37374d4d4951344c3b0360f934444d7d3ecf74a427d45c60410d8044334f4ea23efb75893dd6420a3d156bb33fc03fc03cbd69ea390d47c33df2702c325a4fc73f27766e3a02469e3dc66f47467237bc3b8763a753d827b4391d57234f0f2d6d39fa5b9b457d38e13bb3648c362e4b333e7672da307052123f7f7838362e4b333e7672da3ecb40e53ce96ace41a93d753c6468203dd6420a3d156bb33ce1432f3d416c983ecb40e53ce96ace41a93d753c6468204951344c3b0360f93bec44543d6d6d7d390d47c33df2702c3af745793d996e62381848e93e1e71113bec44543d6d6d7d3ecb40e53ce96ace41a93d753c64682043933b2b3c0c6656467237bc3b8763a7467237bc3b8763a73fc03fc03cbd69ea3ce1432f3d416c982c9c56a640307bcb35394c583ea273bf3dd6420a3d156bb340b43e9a3c9069053ecb40e53ce96ace3ce1432f3d416c983fc03fc03cbd69ea485c35713b2f61dd50042c4839ce5ab64b3b32023aaa5f2f3fc03fc03cbd69ea334f4ea23efb7589240060f541bd83d7325a4fc73f27766e3dd6420a3d156bb3467237bc3b8763a741a93d753c64682040b43e9a3c90690543933b2b3c0c66564951344c3b0360f954cc268e38f1563e4b3b32023aaa5f2f3ecb40e53ce96ace2d91558140047ae6325a4fc73f27766e390d47c33df2702c3bec44543d6d6d7d40b43e9a3c906905467237bc3b8763a7485c35713b2f61dd4951344c3b0360f94951344c3b0360f944883a063be0657144883a063be065713bec44543d6d6d7d34444d7d3ecf74a43ce1432f3d416c983bec44543d6d6d7d3bec44543d6d6d7d3fc03fc03cbd69ea457d38e13bb3648c4d252fb83a525d654c3030dd3a7e5e4a41a93d753c6468203ce1432f3d416c983bec44543d6d6d7d390d47c33df2702c3af745793d996e624b3b32023aaa5f2f429e3c503c38673b3dd6420a3d156bb33af745793d996e624951344c3b0360f954cc268e38f1563e51ee29fe397558ed41a93d753c6468202c9c56a640307bcb307052123f7f783837234a0e3e4a71f641a93d753c646820485c35713b2f61dd43933b2b3c0c66563ecb40e53ce96ace3ecb40e53ce96ace485c35713b2f61dd50f92b2339a159d14e1a2e923a265c803ecb40e53ce96ace2f7b53373fab791d316550ed3f5377533a02469e3dc66f4741a93d753c64682041a93d753c64682043933b2b3c0c6656429e3c503c38673b467237bc3b8763a743933b2b3c0c665641a93d753c6468203ecb40e53ce96ace3bec44543d6d6d7d381848e93e1e711137234a0e3e4a71f63ce1432f3d416c983fc03fc03cbd69ea381848e93e1e711141a93d753c646820476736963b5b62c24951344c3b0360f941a93d753c64682034444d7d3ecf74a4316550ed3f5377533af745793d996e623ce1432f3d416c983ecb40e53ce96ace3ce1432f3d416c983dd6420a3d156bb3316550ed3f5377533dd6420a3d156bb34b3b32023aaa5f2f50f92b2339a159d13dd6420a3d156bb32ab358f140887d9528c95b3b40e17f5f37234a0e3e4a71f6457d38e13bb3648c457d38e13bb3648c40b43e9a3c9069053bec44543d6d6d7d',
  ],
  'infill: 4 × 3 grid in 10 × 6, 10-level weights': [
    '572d07ff85440bffba600fffe87713ffcc6910ffa9570eff8c480bff994f0cffa6550dffb35c0eff5f3108ff87460bffb85e0fffe17312ffca6710ffab580eff944c0cffa6550dffba600fffcf6a11ff663508ff8a470bffb55d0fffd96f11ffc76610ffae590eff9c500cffb55d0fffd46d11ffed7a13ff6b3709ff8c480bffb35c0effd46d11ffbf620fffa6550dff924b0cffb05a0effd66e11fff77f14ff733b09ff8f4a0bffb05a0effcc6910ffb05a0eff8c480bff733b09ff994f0cffc76610fff07b13ff7b3f0aff924b0cffae590effc56510ffa3540dff783e0aff572d07ff85440bffba600fffe87713ff',
    '57572d2d0707ffff855d449c0ab3ffffbb0e5ff40efbffffe914776312a7ffffccf469111068ffffa92956d70d8effff8d0848840b4fffff99d14f070c54ffffa69a55890d59ffffb3635c0c0e5effff5f03311507a4ffff87eb45ea0ae7ffffb8805ea60ec7ffffe169737b120affffca6667c31034ffffabb758240dc2ffff94b44c6c0becffffa69a55890d59ffffbb0e5ff40efbffffcf836a5e109dffff66ae34fd0840ffff8a7a47370b1bffffb5f15d590e93ffffd9bd6f93116dffffc7d766761000ffffae4659710df6ffff9c6050540c88ffffb5f15d590e93ffffd4a06cf91105ffffee3179fe130fffff6bcb379708a9ffff8d0848840b4fffffb3635c0c0e5effffd4a06cf91105ffffc02b628e0f63ffffa69a55890d59ffff92264b1f0bb8ffffb0d45abe0e2affffd72e6e461139fffff86b7f3313e0ffff73773b7f0945ffff8f9749d20b83ffffb0d45abe0e2affffccf469111068ffffb0d45abe0e2affff8d0848840b4fffff73773b7f0945ffff99d14f070c54ffffc7d766761000fffff0c07b4b1343ffff7b233f6709e2ffff92264b1f0bb8ffffae4659710df6ffffc54965290fccffffa40b543c0d25ffff78943e1a09aeffff57572d2d0707ffff855d449c0ab3ffffbb0e5ff40efbffffe914776312a7ffff',
  ],
  'infill: 6 × 4 grid in 8 × 5, 8-level weights': [
    '000000ff4c4c4cff9b9b9bffc3c3c3ff3c3c3cff646464ffafafafffffffffff383838ff838383ff787878ff444444ff606060ff979797ffafafafff5c5c5cff707070ffb7b7b7ff8b8b8bff303030ff838383ff747474ff646464ff484848ffa7a7a7ffb7b7b7ff9b9b9bff686868ffbbbbbbff646464ff2c2c2cff808080ffdbdbdbff5c5c5cff545454ff9f9f9ffff3f3f3ff979797ff646464ffb7b7b7ff',
    '000000000000ffff4c004c004c00ffff9bff9bff9bffffffc3ffc3ffc3ffffff3c003c003c00ffff640064006400ffffafffafffafffffffffffffffffffffff380038003800ffff83ff83ff83ffffff780078007800ffff440044004400ffff600060006000ffff97ff97ff97ffffffafffafffafffffff5c005c005c00ffff700070007000ffffb7ffb7ffb7ffffff8bff8bff8bffffff300030003000ffff83ff83ff83ffffff740074007400ffff640064006400ffff480048004800ffffa7ffa7ffa7ffffffb7ffb7ffb7ffffff9bff9bff9bffffff680068006800ffffbbffbbffbbffffff640064006400ffff2c002c002c00ffff800080008000ffffdbffdbffdbffffff5c005c005c00ffff540054005400ffff9fff9fff9ffffffff3fff3fff3ffffff97ff97ff97ffffff640064006400ffffb7ffb7ffb7ffffff',
  ],
  'infill: 3 × 5 grid in 6 × 6, 16-level weights': [
    'fa0080ffcf2b80ff9c5e80ff718980ff3fbc80ff10ea80ffb84280ff897180ff56a480ff4ab080ff7d7d80ffa85280ff718980ff897180ff986280ffa05a80ff9c5e80ff946680ff33c780ff6d8d80ffb04a80ffb44680ff817980ff52a880ff23d780ff4ab080ff7d7d80ff817980ff5e9c80ff42b880ffb84280ff8d6d80ff5aa080ff5e9c80ffa05a80ffdb1f80ff',
    'fafa00008080ffffcfd72b238080ffff9cdc5e1e8080ffff71b989418080ffff3ebfbc3c8080ffff0fb0eb4a8080ffffb85042aa8080ffff894171b98080ffff5646a4b48080ffff4a82b0788080ffff7d7d7d7d8080ffffa8a0525a8080ffff71b989418080ffff894171b98080ffff98f0620a8080ffffa0c85a328080ffff9cdc5e1e8080ffff950465f68080ffff32fbc7ff8080ffff6dcd8d2d8080ffffb0784a828080ffffb46446968080ffff816979918080ffff525aa8a08080ffff234bd7af8080ffff4a82b0788080ffff7d7d7d7d8080ffff816979918080ffff5e1e9cdc8080ffff42aab8508080ffffb85042aa8080ffff8d2d6dcd8080ffff5a32a0c88080ffff5e1e9cdc8080ffffa0c85a328080ffffdb9b1f5f8080ffff',
  ],
  'infill: 7 × 5 grid in 8 × 6, 2-level weights': [
    '000000ffdfdfdf20505050af8f8f8f708f8f8f70404040bfdfdfdf20000000ffcfcfcf30505050af9f9f9f608080808080808080afafaf50505050afcfcfcf306060609f9f9f9f607070708f8f8f8f708f8f8f70808080809f9f9f606060609f6060609f9f9f9f607070708f8f8f8f708f8f8f706060609f9f9f9f606060609fcfcfcf30505050af9f9f9f608080808080808080afafaf50505050afcfcfcf30000000ffdfdfdf20505050af8f8f8f708f8f8f70404040bfdfdfdf20000000ff',
    '000000000000ffffdfffdfffdfff2000500050005000afff8fff8fff8fff70008fff8fff8fff7000400040004000bfffdfffdfffdfff2000000000000000ffffcfffcfffcfff3000500050005000afff9fff9fff9fff600080008000800080008000800080008000afffafffafff5000500050005000afffcfffcfffcfff30006000600060009fff9fff9fff9fff60007000700070008fff8fff8fff8fff70008fff8fff8fff700080008000800080009fff9fff9fff60006000600060009fff6000600060009fff9fff9fff9fff60007000700070008fff8fff8fff8fff70008fff8fff8fff70006000600060009fff9fff9fff9fff60006000600060009fffcfffcfffcfff3000500050005000afff9fff9fff9fff600080008000800080008000800080008000afffafffafff5000500050005000afffcfffcfffcfff3000000000000000ffffdfffdfffdfff2000500050005000afff8fff8fff8fff70008fff8fff8fff7000400040004000bfffdfffdfffdfff2000000000000000ffff',
  ],
  'infill: 4 × 4 grid in 10 × 5, 20-level weights': [
    '5a7746ff61926bff6ab398ff71cebdff6ec3adff6bb59bff67a98bff6ec1aaff75dccfff7bf3efff5d8153ff62946eff69af93ff6fc5b0ff6bb79dff67a788ff649c78ff6ab398ff72d2c2ff79ebe4ff5f8a60ff649e7bff6bb79dff70cab8ff6dbda5ff68ab8dff649e7bff69b195ff70cab8ff76e2d7ff608c63ff65a280ff6cbba2ff72d0bfff6ec3adff6bb59bff67a788ff6cb9a0ff71cebdff76e0d5ff5c7d4eff62946eff69af93ff6fc6b2ff6dbfa8ff6bb79dff69af93ff6ec3adff74dacdff79ede7ff',
    '5a5a77774646ffff619992b26b63ffff6a66b3c39874ffff71a5cefebd91ffff6e8ac353ada9ffff6aebb5b59b1bffff67cfaa098b33ffff6e06c161ab02ffff7545dc9cd01fffff7b7bf3f3efefffff5cf181315387ffff621e94a46e0affff695dafdf9327ffff6f0fc545b050ffff6b6fb7a79dc1ffff674ba817888cffff64309c6c78a4ffff6a66b3c39874ffff72aed2e2c2deffff7969ec2be554ffff5f878aea60c8ffff64b49e5e7b4bffff6b6fb7a79dc1ffff709ccb1ab844ffff6cfdbd7da5b5ffff6854abfb8dd9ffff64b49e5e7b4bffff69e1b1d195cdffff709ccb1ab844ffff76d2e272d813ffff600c8cdc636fffff65bda2428098ffff6c78bb8ba30effff722ad0f0c037ffff6e8ac353ada9ffff6aebb5b59b1bffff674ba817888cffff6bf4b999a068ffff71a5cefebd91ffff764ee080d56dffff5be87d4d4e3affff621e94a46e0affff695dafdf9327ffff6f93c736b2f6ffff6d81bf6fa85cffff6b6fb7a79dc1ffff695dafdf9327ffff6e8ac353ada9ffff74c0daaacd79ffff79edee1de7fbffff',
  ],
  'infill: 4 × 3 grid in 10 × 8, 24-level weights': [
    '0a0a0aff414141ff838383ffbababaff8e8e8eff5e5e5eff323232ff505050ff747474ff929292ff242424ff575757ff999999ffcdcdcdffa1a1a1ff6d6d6dff414141ff626262ff878787ffa4a4a4ff363636ff696969ffa8a8a8ffdbdbdbffafafafff787878ff4c4c4cff6d6d6dff929292ffb3b3b3ff505050ff838383ffbebebeffeeeeeeffc2c2c2ff8b8b8bff5b5b5bff7c7c7cffa4a4a4ffc5c5c5ff535353ff838383ffbababaffeaeaeaffbebebeff878787ff5b5b5bff7c7c7cffa4a4a4ffc5c5c5ff414141ff6d6d6dffa4a4a4ffd0d0d0ffa8a8a8ff747474ff484848ff696969ff969696ffb7b7b7ff2f2f2fff5e5e5eff929292ffbebebeff969696ff626262ff3a3a3aff5e5e5eff878787ffacacacff1c1c1cff484848ff787878ffa4a4a4ff7c7c7cff505050ff272727ff4c4c4cff787878ff9d9d9dff',
    '0a0a0a0a0a0affff415541554155ffff83af83af83afffffbafabafabafaffff8ebe8ebe8ebeffff5ed25ed25ed2ffff329632963296ffff501450145014ffff74f074f074f0ffff926e926e926effff23d823d823d8ffff577357735773ffff99cd99cd99cdffffcd69cd69cd69ffffa12da12da12dffff6d916d916d91ffff415541554155ffff628262826282ffff875f875f875fffffa4dca4dca4dcffff364636463646ffff69e169e169e1ffffa88ca88ca88cffffdc27dc27dc27ffffafebafebafebffff78a078a078a0ffff4c644c644c64ffff6d916d916d91ffff926e926e926effffb39bb39bb39bffff501450145014ffff83af83af83afffffbeaabeaabeaaffffee96ee96ee96ffffc25ac25ac25affff8b0f8b0f8b0fffff5b235b235b23ffff7c507c507c50ffffa4dca4dca4dcffffc609c609c609ffff53c353c353c3ffff83af83af83afffffbafabafabafaffffeae6eae6eae6ffffbeaabeaabeaaffff875f875f875fffff5b235b235b23ffff7c507c507c50ffffa4dca4dca4dcffffc609c609c609ffff415541554155ffff6d916d916d91ffffa4dca4dca4dcffffd118d118d118ffffa88ca88ca88cffff74f074f074f0ffff48b448b448b4ffff69e169e169e1ffff961e961e961effffb74bb74bb74bffff2ee72ee72ee7ffff5ed25ed25ed2ffff926e926e926effffbeaabeaabeaaffff961e961e961effff628262826282ffff39f639f639f6ffff5ed25ed25ed2ffff875f875f875fffffac3cac3cac3cffff1c781c781c78ffff48b448b448b4ffff78a078a078a0ffffa4dca4dca4dcffff7c507c507c50ffff501450145014ffff278727872787ffff4c644c644c64ffff78a078a078a0ffff9d7d9d7d9d7dffff',
  ],
  'infill: 3 × 2 grid in 10 × 10, 32-level weights': [
    '0080ffff1c80e3ff2c80d3ff4880b7ff5c80a3ff7c8083ff978068ffbb8044ffe3801cffff8000ff2080dfff2c80d3ff4080bfff5c80a3ff60809fff808080ff8b8074ffaf8050ffc3803cffdf8020ff4080bfff4c80b3ff5480abff60809fff688097ff74808bff8f8070ffa3805cffb78048ffbf8040ff5080afff5c80a3ff64809bff70808fff788087ff788087ff808080ff93806cffa78058ffaf8050ff70808fff70808fff788087ff788087ff7c8083ff7c8083ff878078ff878078ff878078ff8f8070ff8f8070ff8f8070ff878078ff878078ff83807cff83807cff788087ff788087ff788087ff70808fffaf8050ffa3805cff9b8064ff8f8070ff878078ff878078ff808080ff6c8093ff5880a7ff5080afffbf8040ffb3804cffab8054ff9f8060ff8b8074ff788087ff70808fff5c80a3ff4880b7ff4080bfffdf8020ffc78038ffbf8040ffa3805cff9f8060ff808080ff74808bff5080afff3c80c3ff2080dfffff8000ffe78018ffd3802cffb78048ffa3805cff83807cff688097ff4480bbff1c80e3ff0080ffff',
    '00008080ffffffff1c008080e3ffffff2c008080d3ffffff48008080b7ffffff5c008080a3ffffff7c00808083ffffff97ff80806800ffffbbff80804400ffffe3ff80801c00ffffffff80800000ffff20008080dfffffff2c008080d3ffffff40008080bfffffff5c008080a3ffffff600080809fffffff800080808000ffff8bff80807400ffffafff80805000ffffc3ff80803c00ffffdfff80802000ffff40008080bfffffff4c008080b3ffffff54008080abffffff600080809fffffff6800808097ffffff740080808bffffff8fff80807000ffffa3ff80805c00ffffb7ff80804800ffffbfff80804000ffff50008080afffffff5c008080a3ffffff640080809bffffff700080808fffffff7800808087ffffff7800808087ffffff800080808000ffff93ff80806c00ffffa7ff80805800ffffafff80805000ffff700080808fffffff700080808fffffff7800808087ffffff7800808087ffffff7c00808083ffffff7c00808083ffffff87ff80807800ffff87ff80807800ffff87ff80807800ffff8fff80807000ffff8fff80807000ffff8fff80807000ffff87ff80807800ffff87ff80807800ffff83ff80807c00ffff83ff80807c00ffff7800808087ffffff7800808087ffffff7800808087ffffff700080808fffffffafff80805000ffffa3ff80805c00ffff9bff80806400ffff8fff80807000ffff87ff80807800ffff87ff80807800ffff800080808000ffff6c00808093ffffff58008080a7ffffff50008080afffffffbfff80804000ffffb3ff80804c00ffffabff80805400ffff9fff80806000ffff8bff80807400ffff7800808087ffffff700080808fffffff5c008080a3ffffff48008080b7ffffff40008080bfffffffdfff80802000ffffc7ff80803800ffffbfff80804000ffffa3ff80805c00ffff9fff80806000ffff800080808000ffff740080808bffffff50008080afffffff3c008080c3ffffff20008080dfffffffffff80800000ffffe7ff80801800ffffd3ff80802c00ffffb7ff80804800ffffa3ff80805c00ffff83ff80807c00ffff6800808097ffffff44008080bbffffff1c008080e3ffffff00008080ffffffff',
  ],
  'infill: 8 × 7 grid in 12 × 10, 2-level weights': [
    '000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff000000ff9f9f9fffbfbfbfff101010ff8f8f8fffcfcfcfff303030ff707070ffefefefff404040ff606060ffffffffff',
    '000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff000000000000ffff9fff9fff9fffffffbfffbfffbfffffff100010001000ffff8fff8fff8fffffffcfffcfffcfffffff300030003000ffff700070007000ffffefffefffefffffff400040004000ffff600060006000ffffffffffffffffffff',
  ],
  '5 × 5 grid in 5 × 5, 6-level weights': [
    '000000ff818181ff181818ff696969ff323232ff4f4f4fff000000ff818181ff181818ff696969ff323232ff4f4f4fff000000ff818181ff181818ff696969ff323232ff4f4f4fff000000ff818181ff181818ff696969ff323232ff4f4f4fff000000ff',
    '000000000000ffff818181818181ffff184818481848ffff693969396939ffff329632963296ffff4eeb4eeb4eebffff000000000000ffff818181818181ffff184818481848ffff693969396939ffff329632963296ffff4eeb4eeb4eebffff000000000000ffff818181818181ffff184818481848ffff693969396939ffff329632963296ffff4eeb4eeb4eebffff000000000000ffff818181818181ffff184818481848ffff693969396939ffff329632963296ffff4eeb4eeb4eebffff000000000000ffff',
  ],
  'reserved block mode': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'grid larger than the footprint': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'more than 64 weights': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'more than 96 weight bits': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'fewer than 24 weight bits': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'more than 18 colour values': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'too few colour bits': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
  'dual plane with four partitions': [
    'ff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffffff00ffff',
    'ffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffffffff0000ffffffff',
  ],
};
const FOREIGN: readonly AstcVector[] = [
  { name: 'tool: mosaic, thorough, linear 4 × 4, block (25, 12): 4 partitions, modes 6 8, 3 × 4 grid of 5, colour 10', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('deb971e9dae52832171965a1b8c10d94'),
    srgb: '2a7163ff2a7163ffd42e5effd42e5eff1c5471ff70e237ffd32e5dfff1356bff54c738ffabc7c7fff2356bffd42e5effabc7c7ff97b0b0ffdd3062fff1356bff',
    linear: '2a2a71316323ffff2a2a71316323ffffd5142e6e5ddeffffd5142e6e5ddeffff1c1c54547171ffff7070e2e23737ffffd42f2e3a5d75fffff1b134f56aebffff5454c7c73838ffffababc7c7c7c7fffff29635296b53ffffd5142e6e5ddeffffababc7c7c7c7ffff977bb07cb07cffffde05307861f2fffff1b134f56aebffff' },
  { name: 'tool: greyalpha, thorough, sRGB 4 × 4, block (14, 17): 3 partitions, modes 0 4, 4 × 4 grid of 3, colour 256', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('51d08dc8e0a0a0a0e0407517404002ca'),
    srgb: '050505aa060606b3070707bb070707bb060606ff060606ff060606ff050505ff070707ff060606ff070707ff060606ff060606ff060606ff060606ff070707ff',
    linear: '050505050505aaaa060606060606b333070707070707bbbb070707070707bbbb060606060606ffff060606060606ffff060606060606ffff050505050505ffff070707070707ffff060606060606ffff070707070707ffff060606060606ffff060606060606ffff060606060606ffff060606060606ffff070707070707ffff' },
  { name: 'tool: greyalpha, medium, sRGB 4 × 4, block (15, 16): 2 partitions, modes 5, 4 × 4 grid of 6, colour 128', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('43e804aa20c0960a0200001fa5a7f572'),
    srgb: '0505050007070700060606000707070006060600060606000606060005050500070707000606060007070700060606000505055805050553060606480707073d',
    linear: '05050505050500000707070707070000063e063e063e00000707070707070000063e063e063e0000063e063e063e0000063e063e063e000005050505050500000707070707070000063e063e063e00000707070707070000063e063e063e000005050505050558580565056505655343063e063e063e47d40707070707073d3d' },
  { name: 'tool: leaf, exhaustive, linear 4 × 4, block (14, 13): 1 partition, mode 9, 2 × 4 grid of 16, dual plane B, colour 160', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('4e27653d9a13b797ff3595e56aca4604'),
    srgb: '1f611bff1f611cff1f621cff1f621cff1f631cff20631cff20641cff20641cff20651dff20651dff20661dff20661dff21681dff21681dff21691eff21691eff',
    linear: '1f1f61611b7bffff1f3761c11bb8ffff1f4f62221c0cffff1f5f62621c48ffff1f7f62e31c18ffff1fa063631c18ffff1fc864041c18ffff1fe864841c18ffff200865051d21ffff202065651d21ffff204065e61d21ffff205866461d21ffff20c167e81d21ffff20e168681d75ffff210168e91dcaffff212169691e1effff' },
  { name: 'tool: leaf, fast, linear 4 × 4, block (16, 10): 3 partitions, modes 10, 4 × 4 grid of 4, colour 12', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('429013948415251180284c2580dad803'),
    srgb: '000000000000000000000000174517171745171715411536143c14551238127417451774164316a2154015d1154015d1154015d1143e14ff143e14ff143e14ff',
    linear: '00000000000000000000000000000000000000000000000017174545171717171717454517171717157140fd157135ba13b83c8013b855d112123838121274741717454517177474161a42f7161aa23e1511408c1511d2351511408c1511d2351511408c1511d23514143e3e1414ffff14143e3e1414ffff14143e3e1414ffff' },
  { name: 'tool: leaf, thorough, linear 5 × 4, block (9, 31): 1 partition, mode 12, 5 × 2 grid of 10, dual plane A, colour 32', kind: 'ldr', footprint: [5, 4],
    block: hexBytes('8186dbd0528c0f984ca3ad3892482203'),
    srgb: '185618383d7310ff3d7310ff3d7310ff3d7310ff205c16283b7111f73c7210ff3c7210ff3c7210ff29641410376e11eb3a7111ff3a7111ff3a7111ff31691300356d12e3397011ff397011ff397011ff',
    linear: '18185656181838003d3d73731010ffff3d3d73731010ffff3d3d73731010ffff3d3d73731010ffff1fa45c40167628003aeb71a11091f7ff3c14728a1050ffff3c14728a1050ffff3c14728a1050ffff298163fc14541000376f6ee61151ebff3a56712d10b1ffff3a56712d10b1ffff3a56712d10b1ffff310d69e512b30000351d6d1511d2e3ff392d704410f1ffff392d704410f1ffff392d704410f1ffff' },
  { name: 'tool: leaf, medium, linear 4 × 4, block (14, 14): 1 partition, mode 9, 3 × 4 grid of 8, dual plane G, colour 64', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('df25a3e73d9e429896735a7e1cc3500c'),
    srgb: '226b1eff226a1eff226a1eff226b1eff226b1eff226c1eff226d1eff226d1eff406728ff3d6427ff3c6227ff3c6127ff406728ff3d6427ff3c6227ff3c5f27ff',
    linear: '22226b731e1effff22226a221e1effff22226a221e1effff22226b731e1effff22226b731e1effff22226cc41e1effff22226d6d1e1effff22226d6d1e1effff4040677f2828ffff3d6d64a42737ffff3c0462aa26bfffff3c04615926bfffff4040677f2828ffff3d6d64a42737ffff3c04620226bfffff3c045f5f26bfffff' },
  { name: 'tool: leaf, thorough, linear 10 × 8, block (8, 6): 2 partitions, modes 10 13, 6 × 6 grid of 2, colour 20', kind: 'ldr', footprint: [10, 8],
    block: hexBytes('0429cd9539766e6fd74543f4ff9f1508'),
    srgb: '20651dfe20651dfe20651dfe20651dfe20651dfe20651dfe21691efe247021ff27681a832565192820651dfe20651dfe20651dfe20651dfe20651dfe20651dfe21671efe21681efe226c1fff27691a9720651dfe21681efe226a1ffe21671efe21671efe226a1ffe226b1ffe226b1ffe226c1fff226c1fff20651dfe226c1fff247021ff226a1ffe21691efe237020ff247221ff247221ff236d20ff21671efe20651dfe226c1fff247221ff247121ff247021ff247221ff247221ff247221ff247121ff247021ff226c1fff237020ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff247221ff',
    linear: '202065651d1dfefe202065651d1dfefe202065651d1dfefe202065651d1dfefe202065651d1dfefe202065651d1dfefe216169791e5eff4e23a470d020a1ffdf26d768c81a3a83132525656519192828202065651d1dfefe202065651d1dfefe202065651d1dfefe202065651d1dfefe202065651d1dfefe202065651d1dfefe20a167071d9eff1e212168a81e1eff3e22226bec1f1fff7f273769891a7a9747202065651d1dfefe212168a81e1eff3e21a26a4a1e9fff5e20a167071d9eff1e20a167071d9eff1e21a26a4a1e9fff5e21e26b1b1edfff6e21e26b1b1edfff6e22226bec1f1fff7f22626cbc1f5fff8f202065651d1dfefe22626cbc1f5fff8f23a470d020a1ffdf21a26a4a1e9fff5e216169791e5eff4e236370002060ffcf242472722121ffff242472722121ffff22a36d8d1fa0ff9f20a167071d9eff1e202065651d1dfefe22626cbc1f5fff8f242472722121ffff23e471a120e1ffef23a470d020a1ffdf242472722121ffff242472722121ffff242472722121ffff23e471a120e1ffef23a470d020a1ffdf22626cbc1f5fff8f236370002060ffcf242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff242472722121ffff' },
  { name: 'tool: greyalpha, fast, linear 4 × 4, block (12, 17): 1 partition, mode 4, 4 × 4 grid of 32, colour 192', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('538204050101ff9f7e46f6c96b262904'),
    srgb: '0606060006060608060606280606064806060630060606580606067806060697060606780606069f060606c7060606e7060606bf060606e7060606ff060606ff',
    linear: '060606060606000006060606060608000606060606062800060606060606480006060606060630000606060606065800060606060606780006060606060697ff06060606060678000606060606069fff060606060606c7ff060606060606e7ff060606060606bfff060606060606e7ff060606060606ffff060606060606ffff' },
  { name: 'tool: leaf, exhaustive, linear 4 × 4, block (14, 12): 1 partition, mode 10, 4 × 4 grid of 20, colour 96', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('52428d5673c8064044880819e1164c2a'),
    srgb: '1b5818331c5b198f1d5d1aec1d5e1aff1c5a197c1d5d1ae21d5e1aff1d5e1aff1d5d1acc1d5e1aff1d5e1aff1d5e1aff1d5e1aff1d5e1aff1d5e1aff1d5e1aff',
    linear: '1b1b5858181833331c045b1319018fff1ced5dcd19eaeccc1d1d5e5e1a1affff1bd45a8218d17ccc1cd55d8519d2e3321d1d5e5e1a1affff1d1d5e5e1a1affff1c9d5cdd199acccc1d1d5e5e1a1affff1d1d5e5e1a1affff1d1d5e5e1a1affff1d1d5e5e1a1affff1d1d5e5e1a1affff1d1d5e5e1a1affff1d1d5e5e1a1affff' },
  { name: 'tool: leaf, exhaustive, linear 4 × 4, block (15, 15): 1 partition, mode 8, 4 × 2 grid of 12, dual plane R, colour 256', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('11066972aab8424880c0d4dd5594de88'),
    srgb: '395c24ff385a23ff365822ff355622ff395c24ff375a23ff365822ff355621ff385c24ff375923ff365722ff355521ff385b24ff375923ff365722ff345521ff',
    linear: '39395c5c2424ffff37e45a7e2357ffff366658682272ffff3589568a21a6ffff38fd5c24240cffff37a75a2a2333ffff363e5814224effff353956362181ffff38985c082400ffff3743599d22f7ffff362a57872212ffff34e955a92145ffff385c5bcf23e8ffff3707594922d3ffff3602573321eeffff349855552121ffff' },
  { name: 'tool: leaf, thorough, linear 4 × 4, block (29, 16): 1 partition, mode 10, 2 × 4 grid of 24, dual plane A, colour 48', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('4f47118e022030c48930228449110000'),
    srgb: '00000000000000000000000000000000416726bf3f64258b3e6224483c5f2314416726ff3f6425ff3e6224ff3c5f23ff416726ff3f6425ff3e6224ff3c5f23ff',
    linear: '0000000000000000000000000000000000000000000000000000000000000000414167672626bfff3f37642c24f58bff3e32628e245c48003c285f53232b1400414167672626ffff3f37642c24f5ffff3e32628e245cffff3c285f53232bffff414167672626ffff3f37642c24f5ffff3e32628e245cffff3c285f53232bffff' },
  { name: 'tool: greyalpha, medium, linear 4 × 4, block (21, 19): 2 partitions, modes 4, 4 × 4 grid of 8, colour 80', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('5388130804064d107c0200000030705f'),
    srgb: '060606e0060606920606064b06060600060606ff060606ff060606d106060682060606ff060606ff060606ff060606ff060606ff060606ff060606ff060606ff',
    linear: '060606060606e13806060606060692920606060606064b730606060606060000060606060606ffff060606060606ffff060606060606d1d50606060606068282060606060606ffff060606060606ffff060606060606ffff060606060606ffff060606060606ffff060606060606ffff060606060606ffff060606060606ffff' },
  { name: 'tool: greyalpha, medium, linear 4 × 4, block (9, 20): 2 partitions, modes 4 5, 4 × 4 grid of 10, colour 40', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('418a08014778840000e1b00d82051881'),
    srgb: '0606060006060600060606000606065206060600060606000606061a0606067a06060600060606000606063f060606a0060606000606060006060665060606c5',
    linear: '060606060606000006060606060600000606060606060000060606060606526e060606060606000006060606060600000606060606061a1a0606060606067aaa060606060606000006060606060600000606060606063fa7060606060606a038060606060606000006060606060600000606060606066535060606060606c5c5' },
  { name: 'tool: leaf, exhaustive, linear 4 × 4, block (12, 14): 3 partitions, modes 10, 4 × 4 grid of 3, colour 16', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('51d00f544c00826efe534c9e08503902'),
    srgb: '000000000000000000000000226622110000000000000000000000002266224444773399447733994477339944773399437632ff437632ff437632ff437632ff',
    linear: '000000000000000000000000000000000000000000000000222266662222111100000000000000000000000000000000000000000000000021a265e621a244444444777733339999444477773333999944447777333399994444777733339999434376763232ffff434376763232ffff434376763232ffff434376763232ffff' },
  { name: 'tool: leaf, exhaustive, linear 4 × 4, block (6, 15): 2 partitions, modes 10 5, 3 × 4 grid of 16, colour 24', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('ce6b1593380d18000040ffff57690400'),
    srgb: '000000000000000000000000416d2b0b416d2b2a416d2b57416d2b7a426e2ca0426e2caf426e2cdd426e2cf4426e2cff426e2cff426e2cff426e2cff426e2cff',
    linear: '00000000000000000000000000000000000000000000000041416d6d2b2b0b0b41616d8d2b4b29aa41916dbd2b7b579741b56de12b9f7a0a41de6e0a2bc8a05041ee6e1a2bd8af9f421e6e4a2c08dd8d42366e622c20f48442426e6e2c2cffff42426e6e2c2cffff42426e6e2c2cffff42426e6e2c2cffff42426e6e2c2cffff' },
  { name: 'tool: mosaic, exhaustive, linear 4 × 4, block (12, 4): 3 partitions, modes 6 8, 4 × 4 grid of 8, colour 8', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('53105fe5b7636cb369881fba1bdf8df3'),
    srgb: 'ffffdbffdfdfc0ffdb6d6dff24006dffc9c985ffdbdb92ffc15e6dffdb6d6dffbbbb7cffc9c985ffdb6d6dffc15e6dffd2d28cffbbbb7cffc15e6dffdb6d6dff',
    linear: 'ffffffffdbdbffffe013e013c040ffffdbdb6d6d6d6dffff242400006d6dffffc949c94985cdffffdbdbdbdb9292ffffc2055e0a6d6dffffdbdb6d6d6d6dffffbbbbbbbb7c7cffffc949c94985cdffffdbdb6d6d6d6dffffc2055e0a6d6dffffd2d2d2d28c5cffffbbbbbbbb7c7cffffc2055e0a6d6dffffdbdb6d6d6d6dffff' },
  { name: 'tool: leafnormal, fast, linear 4 × 4, block (48, 97): 3 partitions, modes 8 6, 4 × 4 grid of 8, colour 6', kind: 'ldr', footprint: [4, 4],
    block: hexBytes('53d00f0707182e2012807ff743207091'),
    srgb: '165800ff165800ff2b4900ff990000ff006600ff006600ff165800fffe6500ff41da00ff33cc00ff66ff00ff66ff00ff5ff800ff58f100ff66ff00ff66ff00ff',
    linear: '159a58000000ffff159a58000000ffff2b3349990000ffff999900000000ffff000066660000ffff000066660000ffff159a58000000fffffefe65650000ffff4199db320000ffff3333cccc0000ffff6666ffff0000ffff6666ffff0000ffff5f33f8cc0000ffff5800f1990000ffff6666ffff0000ffff6666ffff0000ffff' },
];
// </generated>

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Every vector: the hand-built blocks, then the reference tool's. */
export const ASTC_VECTORS: readonly AstcVector[] = [
  ...ASTC_HAND_BLOCKS.map((v) => ({ ...v, srgb: EXPECTED[v.name]?.[0] ?? '', linear: EXPECTED[v.name]?.[1] ?? '' })),
  ...FOREIGN,
];

export { hexBytes as astcHexBytes };
