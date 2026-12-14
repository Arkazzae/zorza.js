// ASTC decoder for the LDR profile, written from the Khronos Data Format Specification (ASTC chapter) and the
// KHR_texture_compression_astc_hdr extension text, so that a test, the packer's encoder (src/pack/astc.ts, which scores
// its candidates with the primitives below) and a GPU check read a block the way a device does. It reads blocks made by
// any encoder, not only by ours: every 2D footprint from 4 × 4 to 12 × 12, void-extent blocks, one to four partitions
// (the partition hash), one or two weight planes, every LDR colour endpoint mode, every legal weight grid with its
// infill, and integer sequence encoding with bits, trits and quints. HDR endpoint modes, HDR void-extent blocks and
// every illegal encoding decode to the error colour, opaque magenta, as the LDR profile requires.
//
// What a texel decodes to. The interpolator works on 16-bit values: each 8-bit endpoint component is widened and
// the two are blended with the texel's weight i (0 to 64), C = (C0 · (64 − i) + C1 · i + 32) >> 6.
//   - sRGB (an _SRGB_BLOCK format): every channel widens as (e << 8) | 0x80 and the result is the top 8 bits of C;
//     the device passes R, G and B through the sRGB EOTF and takes alpha as it is. decodeAstc returns these bytes,
//     before the EOTF. Alpha follows the Data Format Specification here, which widens "each color component" alike;
//     the extension text (revision 6) widens alpha by bit replication instead, which moves an interpolated alpha by
//     one now and then. The reference tool's own decoder agrees with the former on every texel we compared; the GPU
//     check settles what the device does (test/pack/astc-vectors.ts has a block where the two differ).
//   - Linear (an _UNORM_BLOCK format): every channel widens by bit replication and decodeAstc returns C itself, the
//     UNORM16 value. A device samples it as decode_float16 by default: 1.0 when C is 65535, else C / 65536 rounded
//     toward zero to half precision (astcFloat16 below); with decode_unorm8 it returns the top 8 bits, C >> 8, over 255.
// A void-extent block stores its colour as UNORM16 values that take the same path (top 8 bits in sRGB).
// The error colour is (255, 0, 255, 255) in sRGB and (65535, 0, 65535, 65535) linear; a device running a linear
// texture in HDR mode may return NaNs for an illegal block instead.
//
// Reference: Khronos Data Format Specification 1.4, chapter "ASTC Compressed Texture Image Formats";
// KHR_texture_compression_astc_hdr, appendix C (the same text, with the full tables).

import { fail } from '../core/assert.ts';

/** The 2D footprints of the LDR profile, [width, height] in texels. */
export const ASTC_FOOTPRINTS: readonly (readonly [number, number])[] = [
  [4, 4], [5, 4], [5, 5], [6, 5], [6, 6], [8, 5], [8, 6], [8, 8], [10, 5], [10, 6], [10, 8], [10, 10], [12, 10], [12, 12],
];

/** Whether w × h is one of the footprints above. */
export function isAstcFootprint(w: number, h: number): boolean {
  return ASTC_FOOTPRINTS.some(([fw, fh]) => fw === w && fh === h);
}

// ---------------------------------------------------------------------------
// Integer sequence encoding

/** A range of the integer sequence encoding, by its number of values: 2^n, 3 · 2^n or 5 · 2^n. */
export interface IseRange {
  readonly levels: number;
  /** Bits per value below the trit or quint. */
  readonly bits: number;
  readonly trits: boolean;
  readonly quints: boolean;
}

export function iseRange(levels: number): IseRange {
  // One level would give replicate() a zero-bit pattern. No ASTC range has fewer than 2 or more than 256 levels.
  if (!Number.isInteger(levels) || levels < 2 || levels > 256) fail(`iseRange: expected 2 to 256 values, got ${levels}`);
  let bits = 0, m = levels;
  while (m % 2 === 0 && m > 1) { m /= 2; bits++; }
  if (m !== 1 && m !== 3 && m !== 5) fail(`iseRange: ${levels} values is not 2^n, 3 · 2^n or 5 · 2^n`);
  return { levels, bits, trits: m === 3, quints: m === 5 };
}

/** Bits that `count` values of a range take. */
export function iseBits(count: number, levels: number): number {
  const r = iseRange(levels);
  return count * r.bits + (r.trits ? Math.ceil((count * 8) / 5) : 0) + (r.quints ? Math.ceil((count * 7) / 3) : 0);
}

/** The five trits each of the 256 values of a trit block's 8 bits decodes to (5 per entry). */
export const TRIT_TABLE = new Uint8Array(256 * 5);
/** The three quints each of the 128 values of a quint block's 7 bits decodes to (3 per entry). */
export const QUINT_TABLE = new Uint8Array(128 * 3);
for (let T = 0; T < 256; T++) {
  const b = (i: number): number => (T >> i) & 1;
  let C: number, t4: number, t3: number;
  if (((T >> 2) & 7) === 7) {
    C = (((T >> 5) & 7) << 2) | (T & 3);
    t4 = 2; t3 = 2;
  } else {
    C = T & 0x1f;
    if (((T >> 5) & 3) === 3) { t4 = 2; t3 = b(7); } else { t4 = b(7); t3 = (T >> 5) & 3; }
  }
  const c = (i: number): number => (C >> i) & 1;
  let t2: number, t1: number, t0: number;
  if ((C & 3) === 3) { t2 = 2; t1 = c(4); t0 = (c(3) << 1) | (c(2) & (c(3) ^ 1)); }
  else if (((C >> 2) & 3) === 3) { t2 = 2; t1 = 2; t0 = C & 3; }
  else { t2 = c(4); t1 = (C >> 2) & 3; t0 = (c(1) << 1) | (c(0) & (c(1) ^ 1)); }
  TRIT_TABLE.set([t0, t1, t2, t3, t4], T * 5);
}
for (let Q = 0; Q < 128; Q++) {
  const b = (i: number): number => (Q >> i) & 1;
  let q0: number, q1: number, q2: number;
  if (((Q >> 1) & 3) === 3 && ((Q >> 5) & 3) === 0) {
    q2 = (b(0) << 2) | ((b(4) & (b(0) ^ 1)) << 1) | (b(3) & (b(0) ^ 1));
    q1 = 4; q0 = 4;
  } else {
    let C: number;
    if (((Q >> 1) & 3) === 3) { q2 = 4; C = (((Q >> 3) & 3) << 3) | ((~(Q >> 5) & 3) << 1) | b(0); }
    else { q2 = (Q >> 5) & 3; C = Q & 0x1f; }
    if ((C & 7) === 5) { q1 = 4; q0 = (C >> 3) & 3; } else { q1 = (C >> 3) & 3; q0 = C & 7; }
  }
  QUINT_TABLE.set([q0, q1, q2], Q * 3);
}

/** Bit `i` of a bit array, 0 at and past `end` (an integer sequence reads zeros past its last bit). */
function bitAt(bits: Uint8Array, i: number, end: number): number {
  return i < end ? bits[i] : 0;
}

function readBits(bits: Uint8Array, at: number, n: number, end: number): number {
  let v = 0;
  for (let i = 0; i < n; i++) v |= bitAt(bits, at + i, end) << i;
  return v;
}

/**
 * Decodes `count` values of a range from `bits` (one bit per byte, the stream's first bit at index `start`); the
 * stream ends at `end`. Writes the values (0 to levels − 1) into `out`.
 */
export function iseDecode(bits: Uint8Array, start: number, end: number, count: number, levels: number, out: Uint8Array): void {
  const r = iseRange(levels), n = r.bits;
  if (r.trits) {
    for (let g = 0; g * 5 < count; g++) {
      let p = start + g * (8 + 5 * n);
      const m: number[] = [], t = [0, 0, 0, 0, 0];
      let T = 0;
      // m0, T1:0, m1, T3:2, m2, T4, m3, T6:5, m4, T7.
      const tBits = [2, 2, 1, 2, 1];
      let tAt = 0;
      for (let k = 0; k < 5; k++) {
        m.push(readBits(bits, p, n, end)); p += n;
        T |= readBits(bits, p, tBits[k], end) << tAt; p += tBits[k]; tAt += tBits[k];
      }
      for (let k = 0; k < 5; k++) t[k] = TRIT_TABLE[T * 5 + k];
      for (let k = 0; k < 5 && g * 5 + k < count; k++) out[g * 5 + k] = (t[k] << n) | m[k];
    }
  } else if (r.quints) {
    for (let g = 0; g * 3 < count; g++) {
      let p = start + g * (7 + 3 * n);
      const m: number[] = [];
      let Q = 0;
      // m0, Q2:0, m1, Q4:3, m2, Q6:5.
      const qBits = [3, 2, 2];
      let qAt = 0;
      for (let k = 0; k < 3; k++) {
        m.push(readBits(bits, p, n, end)); p += n;
        Q |= readBits(bits, p, qBits[k], end) << qAt; p += qBits[k]; qAt += qBits[k];
      }
      for (let k = 0; k < 3 && g * 3 + k < count; k++) out[g * 3 + k] = (QUINT_TABLE[Q * 3 + k] << n) | m[k];
    }
  } else {
    for (let k = 0; k < count; k++) out[k] = readBits(bits, start + k * n, n, end);
  }
}

// ---------------------------------------------------------------------------
// Unquantisation

/** Colour endpoint ranges by number of values, largest first: the decoder takes the largest whose values fit. */
export const COLOUR_LEVELS: readonly number[] = [256, 192, 160, 128, 96, 80, 64, 48, 40, 32, 24, 20, 16, 12, 10, 8, 6];
/** Weight ranges by number of values, indexed by the block mode's precision bit P and range bits ρ (2 to 7). */
const WEIGHT_LEVELS: readonly (readonly number[])[] = [[0, 0, 2, 3, 4, 5, 6, 8], [0, 0, 10, 12, 16, 20, 24, 32]];

/** C of the colour unquantisation for trit (T) and quint (Q) ranges, by number of values. */
const COLOUR_C: Record<number, number> = { 6: 204, 10: 113, 12: 93, 20: 54, 24: 44, 40: 26, 48: 22, 80: 13, 96: 11, 160: 6, 192: 5 };
const WEIGHT_C: Record<number, number> = { 6: 50, 10: 28, 12: 23, 20: 13, 24: 11 };

/** The 9-bit B of the colour unquantisation from the bits below the trit or quint (b is bit 1, c bit 2 …). */
function colourB(levels: number, m: number): number {
  const b = (m >> 1) & 1, c = (m >> 2) & 1, d = (m >> 3) & 1, e = (m >> 4) & 1, f = (m >> 5) & 1;
  switch (levels) {
    case 6: case 10: return 0;
    case 12: return (b << 8) | (b << 4) | (b << 2) | (b << 1);
    case 20: return (b << 8) | (b << 3) | (b << 2);
    case 24: return (c << 8) | (b << 7) | (c << 3) | (b << 2) | (c << 1) | b;
    case 40: return (c << 8) | (b << 7) | (c << 2) | (b << 1) | c;
    case 48: return (d << 8) | (c << 7) | (b << 6) | (d << 2) | (c << 1) | b;
    case 80: return (d << 8) | (c << 7) | (b << 6) | (d << 1) | c;
    case 96: return (e << 8) | (d << 7) | (c << 6) | (b << 5) | (e << 1) | d;
    case 160: return (e << 8) | (d << 7) | (c << 6) | (b << 5) | e;
    default: return (f << 8) | (e << 7) | (d << 6) | (c << 5) | (b << 4) | f; // 192
  }
}

function weightB(levels: number, m: number): number {
  const b = (m >> 1) & 1, c = (m >> 2) & 1;
  switch (levels) {
    case 6: case 10: return 0;
    case 12: return (b << 6) | (b << 2) | b;
    case 20: return (b << 6) | (b << 1);
    default: return (c << 6) | (b << 5) | (c << 1) | b; // 24
  }
}

/** A `bits`-bit value widened to `to` bits by repeating it from its most significant bit. */
function replicate(v: number, bits: number, to: number): number {
  let out = 0, have = 0;
  while (have < to) {
    const take = Math.min(bits, to - have);
    out = (out << take) | (v >> (bits - take));
    have += take;
  }
  return out;
}

const colourTables = new Map<number, Uint8Array>(), weightTables = new Map<number, Uint8Array>();

/** For each stored value of a colour range, the endpoint value 0..255 it unquantises to. */
export function colourUnquant(levels: number): Uint8Array {
  let t = colourTables.get(levels);
  if (t) return t;
  const r = iseRange(levels);
  t = new Uint8Array(levels);
  for (let v = 0; v < levels; v++) {
    if (!r.trits && !r.quints) { t[v] = replicate(v, r.bits, 8); continue; }
    const m = v & ((1 << r.bits) - 1), D = v >> r.bits, A = (m & 1) * 0x1ff;
    let unq = D * COLOUR_C[levels] + colourB(levels, m);
    unq ^= A;
    t[v] = (A & 0x80) | (unq >> 2);
  }
  colourTables.set(levels, t);
  return t;
}

/** For each stored value of a weight range, the weight 0..64 it unquantises to. */
export function weightUnquant(levels: number): Uint8Array {
  let t = weightTables.get(levels);
  if (t) return t;
  const r = iseRange(levels);
  t = new Uint8Array(levels);
  for (let v = 0; v < levels; v++) {
    let unq: number;
    if (levels === 3) unq = [0, 32, 63][v];
    else if (levels === 5) unq = [0, 16, 32, 47, 63][v];
    else if (!r.trits && !r.quints) unq = replicate(v, r.bits, 6);
    else {
      const m = v & ((1 << r.bits) - 1), D = v >> r.bits, A = (m & 1) * 0x7f;
      unq = D * WEIGHT_C[levels] + weightB(levels, m);
      unq ^= A;
      unq = (A & 0x20) | (unq >> 2);
    }
    t[v] = unq > 32 ? unq + 1 : unq;
  }
  weightTables.set(levels, t);
  return t;
}

// ---------------------------------------------------------------------------
// Block mode

/** A block mode's weight grid: its size, range and plane count. */
export interface AstcBlockMode {
  readonly gridWidth: number;
  readonly gridHeight: number;
  /** Values of the weight range (2 to 32). */
  readonly weightLevels: number;
  readonly dualPlane: boolean;
}

/** Whether the 11-bit block mode (with bits 9 to 11 of the block) marks a void-extent block. */
function isVoidExtent(mode: number): boolean {
  return (mode & 0x1ff) === 0x1fc;
}

/** The weight grid of an 11-bit 2D block mode, or null for a reserved mode (void extent is not a mode here). */
export function astcBlockMode(mode: number): AstcBlockMode | null {
  let gw: number, gh: number, rho: number, P = (mode >> 9) & 1, dual = (mode >> 10) & 1;
  const a = (mode >> 5) & 3, b = (mode >> 7) & 3;
  if ((mode & 3) !== 0) {
    rho = ((mode & 3) << 1) | ((mode >> 4) & 1);
    switch ((mode >> 2) & 3) {
      case 0: gw = b + 4; gh = a + 2; break;
      case 1: gw = b + 8; gh = a + 2; break;
      case 2: gw = a + 2; gh = b + 8; break;
      default:
        if (mode & 0x100) { gw = (b & 1) + 2; gh = a + 2; } else { gw = a + 2; gh = (b & 1) + 6; }
    }
  } else {
    if ((mode & 0xc) === 0) return null;
    rho = (((mode >> 2) & 3) << 1) | ((mode >> 4) & 1);
    switch (b) {
      case 0: gw = 12; gh = a + 2; break;
      case 1: gw = a + 2; gh = 12; break;
      case 2: gw = a + 6; gh = ((mode >> 9) & 3) + 6; P = 0; dual = 0; break;
      default:
        if (mode & 0x40) return null;
        if (mode & 0x20) { gw = 10; gh = 6; } else { gw = 6; gh = 10; }
    }
  }
  return { gridWidth: gw, gridHeight: gh, weightLevels: WEIGHT_LEVELS[P][rho], dualPlane: dual === 1 };
}

// ---------------------------------------------------------------------------
// Partitions

/** The partition hash's 32-bit mix of a seed. */
function hash52(p: number): number {
  p >>>= 0;
  p = (p ^ (p >>> 15)) >>> 0;
  p = (p - (p << 17)) >>> 0;
  p = (p + (p << 7)) >>> 0;
  p = (p + (p << 4)) >>> 0;
  p = (p ^ (p >>> 5)) >>> 0;
  p = (p + (p << 16)) >>> 0;
  p = (p ^ (p >>> 7)) >>> 0;
  p = (p ^ (p >>> 3)) >>> 0;
  p = (p ^ (p << 6)) >>> 0;
  p = (p ^ (p >>> 17)) >>> 0;
  return p;
}

/**
 * The partition (0 to count − 1) of texel (x, y) for the 10-bit partition index `seed`; `smallBlock` when the
 * footprint has fewer than 31 texels.
 */
export function astcPartition(seed: number, x: number, y: number, count: number, smallBlock: boolean): number {
  if (smallBlock) { x <<= 1; y <<= 1; }
  seed += (count - 1) * 1024;
  const rnum = hash52(seed);
  let s1 = rnum & 0xf, s2 = (rnum >>> 4) & 0xf, s3 = (rnum >>> 8) & 0xf, s4 = (rnum >>> 12) & 0xf;
  let s5 = (rnum >>> 16) & 0xf, s6 = (rnum >>> 20) & 0xf, s7 = (rnum >>> 24) & 0xf, s8 = (rnum >>> 28) & 0xf;
  s1 *= s1; s2 *= s2; s3 *= s3; s4 *= s4; s5 *= s5; s6 *= s6; s7 *= s7; s8 *= s8;
  let sh1: number, sh2: number;
  if (seed & 1) { sh1 = seed & 2 ? 4 : 5; sh2 = count === 3 ? 6 : 5; }
  else { sh1 = count === 3 ? 6 : 5; sh2 = seed & 2 ? 4 : 5; }
  // Seeds 9 to 12 and shift 3 weigh z, which is 0 in 2D.
  s1 >>= sh1; s2 >>= sh2; s3 >>= sh1; s4 >>= sh2; s5 >>= sh1; s6 >>= sh2; s7 >>= sh1; s8 >>= sh2;
  const a = (s1 * x + s2 * y + (rnum >>> 14)) & 0x3f;
  const b = (s3 * x + s4 * y + (rnum >>> 10)) & 0x3f;
  const c = count < 3 ? 0 : (s5 * x + s6 * y + (rnum >>> 6)) & 0x3f;
  const d = count < 4 ? 0 : (s7 * x + s8 * y + (rnum >>> 2)) & 0x3f;
  if (a >= b && a >= c && a >= d) return 0;
  if (b >= c && b >= d) return 1;
  if (c >= d) return 2;
  return 3;
}

// ---------------------------------------------------------------------------
// Weight infill

/**
 * For a block of bw × bh texels and a grid of gw × gh weights: per texel, the indices of the four grid weights it
 * blends and their factors out of 16 (4 of each per texel). An index past the grid's last row or column carries
 * factor 0 and is clamped into the grid.
 */
export interface Infill {
  readonly index: Uint8Array;
  readonly factor: Uint8Array;
}

const infills = new Map<string, Infill>();

export function astcInfill(bw: number, bh: number, gw: number, gh: number): Infill {
  const key = `${bw}x${bh}:${gw}x${gh}`;
  let t = infills.get(key);
  if (t) return t;
  const index = new Uint8Array(bw * bh * 4), factor = new Uint8Array(bw * bh * 4);
  const ds = Math.floor((1024 + (bw >> 1)) / (bw - 1)), dt = Math.floor((1024 + (bh >> 1)) / (bh - 1));
  for (let t2 = 0; t2 < bh; t2++) {
    for (let s = 0; s < bw; s++) {
      const gs = (ds * s * (gw - 1) + 32) >> 6, gt = (dt * t2 * (gh - 1) + 32) >> 6;
      const js = gs >> 4, fs = gs & 15, jt = gt >> 4, ft = gt & 15;
      const w11 = (fs * ft + 8) >> 4, w10 = ft - w11, w01 = fs - w11, w00 = 16 - fs - ft + w11;
      const js1 = Math.min(js + 1, gw - 1), jt1 = Math.min(jt + 1, gh - 1);
      const o = (t2 * bw + s) * 4;
      index[o] = jt * gw + js; index[o + 1] = jt * gw + js1; index[o + 2] = jt1 * gw + js; index[o + 3] = jt1 * gw + js1;
      factor[o] = w00; factor[o + 1] = w01; factor[o + 2] = w10; factor[o + 3] = w11;
    }
  }
  t = { index, factor };
  infills.set(key, t);
  return t;
}

// ---------------------------------------------------------------------------
// Colour endpoints

/** Colour endpoint values a mode takes: 2, 4, 6 or 8. */
export function cemValues(cem: number): number {
  return ((cem >> 2) + 1) * 2;
}

/** Whether a colour endpoint mode is one of the LDR modes (0, 1, 4, 5, 6, 8, 9, 10, 12, 13). */
export function isLdrCem(cem: number): boolean {
  return cem === 0 || cem === 1 || cem === 4 || cem === 5 || cem === 6 || cem === 8 || cem === 9 || cem === 10 || cem === 12 || cem === 13;
}

/** bit_transfer_signed(a, b) on v[ia], v[ib]. */
function bitTransfer(v: Int32Array, ia: number, ib: number): void {
  let a = v[ia], b = v[ib];
  b >>= 1; b |= a & 0x80; a >>= 1; a &= 0x3f;
  if (a & 0x20) a -= 0x40;
  v[ia] = a; v[ib] = b;
}

const clamp8 = (x: number): number => (x < 0 ? 0 : x > 255 ? 255 : x);

function blueContract(e: Int32Array, o: number, r: number, g: number, b: number, a: number): void {
  e[o] = (r + b) >> 1; e[o + 1] = (g + b) >> 1; e[o + 2] = b; e[o + 3] = a;
}

function set4(e: Int32Array, o: number, r: number, g: number, b: number, a: number): void {
  e[o] = r; e[o + 1] = g; e[o + 2] = b; e[o + 3] = a;
}

const tv = new Int32Array(8);

/**
 * The two RGBA8 endpoints of an LDR colour endpoint mode from its unquantised values `v` (from index `at`): e0 into
 * out[0..3], e1 into out[4..7]. False for an HDR mode, whose texels decode to the error colour.
 */
export function astcEndpoints(cem: number, v: ArrayLike<number>, at: number, out: Int32Array): boolean {
  const n = cemValues(cem);
  for (let i = 0; i < n; i++) tv[i] = v[at + i];
  switch (cem) {
    case 0:
      set4(out, 0, tv[0], tv[0], tv[0], 255); set4(out, 4, tv[1], tv[1], tv[1], 255);
      return true;
    case 1: {
      const l0 = (tv[0] >> 2) | (tv[1] & 0xc0), l1 = Math.min(255, l0 + (tv[1] & 0x3f));
      set4(out, 0, l0, l0, l0, 255); set4(out, 4, l1, l1, l1, 255);
      return true;
    }
    case 4:
      set4(out, 0, tv[0], tv[0], tv[0], tv[2]); set4(out, 4, tv[1], tv[1], tv[1], tv[3]);
      return true;
    case 5: {
      bitTransfer(tv, 1, 0); bitTransfer(tv, 3, 2);
      const l1 = clamp8(tv[0] + tv[1]), a1 = clamp8(tv[2] + tv[3]);
      set4(out, 0, tv[0], tv[0], tv[0], tv[2]); set4(out, 4, l1, l1, l1, a1);
      return true;
    }
    case 6:
      set4(out, 0, (tv[0] * tv[3]) >> 8, (tv[1] * tv[3]) >> 8, (tv[2] * tv[3]) >> 8, 255);
      set4(out, 4, tv[0], tv[1], tv[2], 255);
      return true;
    case 8: case 12: {
      const a0 = cem === 12 ? tv[6] : 255, a1 = cem === 12 ? tv[7] : 255;
      if (tv[1] + tv[3] + tv[5] >= tv[0] + tv[2] + tv[4]) {
        set4(out, 0, tv[0], tv[2], tv[4], a0); set4(out, 4, tv[1], tv[3], tv[5], a1);
      } else {
        blueContract(out, 0, tv[1], tv[3], tv[5], a1); blueContract(out, 4, tv[0], tv[2], tv[4], a0);
      }
      return true;
    }
    case 9: case 13: {
      bitTransfer(tv, 1, 0); bitTransfer(tv, 3, 2); bitTransfer(tv, 5, 4);
      let a0 = 255, a1 = 255;
      if (cem === 13) { bitTransfer(tv, 7, 6); a0 = tv[6]; a1 = tv[6] + tv[7]; }
      if (tv[1] + tv[3] + tv[5] >= 0) {
        set4(out, 0, tv[0], tv[2], tv[4], a0); set4(out, 4, tv[0] + tv[1], tv[2] + tv[3], tv[4] + tv[5], a1);
      } else {
        blueContract(out, 0, tv[0] + tv[1], tv[2] + tv[3], tv[4] + tv[5], a1); blueContract(out, 4, tv[0], tv[2], tv[4], a0);
      }
      for (let i = 0; i < 8; i++) out[i] = clamp8(out[i]);
      return true;
    }
    case 10:
      set4(out, 0, (tv[0] * tv[3]) >> 8, (tv[1] * tv[3]) >> 8, (tv[2] * tv[3]) >> 8, tv[4]);
      set4(out, 4, tv[0], tv[1], tv[2], tv[5]);
      return true;
    default:
      return false;
  }
}

/** The interpolator: endpoint components e0, e1 (0..255) and weight i (0..64) to the 16-bit C. */
export function astcInterpolate(e0: number, e1: number, i: number, srgb: boolean): number {
  const c0 = srgb ? (e0 << 8) | 0x80 : (e0 << 8) | e0, c1 = srgb ? (e1 << 8) | 0x80 : (e1 << 8) | e1;
  return (c0 * (64 - i) + c1 * i + 32) >> 6;
}

/** What a device samples for a linear texel's UNORM16 value with decode_float16: 1 at 65535, else C / 65536 toward zero in half precision. */
export function astcFloat16(c: number): number {
  if (c >= 65535) return 1;
  if (c === 0) return 0;
  // C / 65536 lies in [2^-16, 1): 11 significant bits, the rest cut off.
  const e = 31 - Math.clz32(c);
  // A half-precision normal has 10 fraction bits; below 2^-14 the subnormal step is 2^-24, finer than 2^-16.
  const keep = Math.max(0, e - 10);
  return ((c >> keep) << keep) / 65536;
}

// ---------------------------------------------------------------------------
// Blocks

/** What one block holds, as the decoder reads it (for tests and measurements). */
export interface AstcBlockInfo {
  /** 'void' for a void-extent block, 'error' for one that decodes to the error colour throughout. */
  readonly kind: 'void' | 'error' | 'block';
  readonly gridWidth?: number;
  readonly gridHeight?: number;
  readonly weightLevels?: number;
  readonly dualPlane?: boolean;
  /** The channel on the second weight plane: 0 R, 1 G, 2 B, 3 A. */
  readonly plane2?: number;
  readonly partitions?: number;
  readonly partitionIndex?: number;
  readonly cems?: readonly number[];
  readonly colourLevels?: number;
}

const blockBits = new Uint8Array(128), weightBits = new Uint8Array(128);
const colourValues = new Uint8Array(18), weightValues = new Uint8Array(64);
const ends = new Int32Array(32), unq = new Int32Array(18);

function field(at: number, n: number): number {
  return readBits(blockBits, at, n, 128);
}

const ERROR_INFO: AstcBlockInfo = { kind: 'error' };

/**
 * Reads the block at bytes[o..o+15] into the scratch state above; returns what it holds. A block that decodes to the
 * error colour throughout returns kind 'error'.
 */
function readBlock(bytes: Uint8Array, o: number, bw: number, bh: number): AstcBlockInfo {
  for (let i = 0; i < 128; i++) blockBits[i] = (bytes[o + (i >> 3)] >> (i & 7)) & 1;
  const mode = field(0, 11);
  if (isVoidExtent(mode)) {
    // Bit 9: HDR (error in the LDR profile); bits 10 and 11 must be set; the extent, unless all ones, must be ordered.
    if (blockBits[9] || !blockBits[10] || !blockBits[11]) return ERROR_INFO;
    const s0 = field(12, 13), s1 = field(25, 13), t0 = field(38, 13), t1 = field(51, 13);
    const allOnes = s0 === 0x1fff && s1 === 0x1fff && t0 === 0x1fff && t1 === 0x1fff;
    if (!allOnes && (s0 >= s1 || t0 >= t1)) return ERROR_INFO;
    return { kind: 'void' };
  }
  const bm = astcBlockMode(mode);
  if (bm === null) return ERROR_INFO;
  const { gridWidth: gw, gridHeight: gh, weightLevels, dualPlane } = bm;
  const planes = dualPlane ? 2 : 1, weights = gw * gh * planes;
  if (gw > bw || gh > bh || weights > 64) return ERROR_INFO;
  const wBits = iseBits(weights, weightLevels);
  if (wBits < 24 || wBits > 96) return ERROR_INFO;
  const partitions = field(11, 2) + 1;
  if (dualPlane && partitions === 4) return ERROR_INFO;
  const cems: number[] = [];
  let partitionIndex = 0, configBits: number, extraBits = 0;
  if (partitions === 1) {
    cems.push(field(13, 4));
    configBits = 17;
  } else {
    partitionIndex = field(13, 10);
    const selector = field(23, 2);
    if (selector === 0) {
      const cem = field(25, 4);
      for (let p = 0; p < partitions; p++) cems.push(cem);
      configBits = 29;
    } else {
      // Class bits and mode bits, continued in the bits just below the weights.
      extraBits = 3 * partitions - 4;
      const all = field(23, 6) | (field(128 - wBits - extraBits, extraBits) << 6);
      for (let p = 0; p < partitions; p++) {
        const cls = selector - 1 + ((all >> (2 + p)) & 1), m = (all >> (2 + partitions + 2 * p)) & 3;
        cems.push((cls << 2) | m);
      }
      configBits = 25 + 3 * partitions;
    }
  }
  const plane2 = dualPlane ? field(128 - wBits - extraBits - 2, 2) : -1;
  if (dualPlane) configBits += 2;
  let values = 0;
  for (const cem of cems) values += cemValues(cem);
  const remaining = 128 - configBits - wBits;
  if (values > 18 || remaining < Math.ceil((13 * values) / 5)) return ERROR_INFO;
  let colourLevels = 0;
  for (const l of COLOUR_LEVELS) if (iseBits(values, l) <= remaining) { colourLevels = l; break; }
  const colourStart = partitions === 1 ? 17 : 29;
  iseDecode(blockBits, colourStart, colourStart + iseBits(values, colourLevels), values, colourLevels, colourValues);
  for (let i = 0; i < 128; i++) weightBits[i] = blockBits[127 - i];
  iseDecode(weightBits, 0, wBits, weights, weightLevels, weightValues);
  return {
    kind: 'block', gridWidth: gw, gridHeight: gh, weightLevels, dualPlane, plane2, partitions, partitionIndex, cems, colourLevels,
  };
}

/** What block `bytes[o..o+15]` of a bw × bh footprint holds. */
export function inspectAstcBlock(bytes: Uint8Array, o: number, bw: number, bh: number): AstcBlockInfo {
  return readBlock(bytes, o, bw, bh);
}

/**
 * What the block at bytes[o..o+15] of a bw × bh footprint is: 'ldr', a valid LDR block; 'hdr', one that needs the HDR
 * profile (an HDR void extent, or an HDR colour endpoint mode in any partition); 'illegal', an encoding the
 * specification forbids. In the LDR profile the last two decode to the error colour; a device that runs a linear
 * texture in HDR mode decodes 'hdr' blocks as HDR and may give NaNs for 'illegal' ones. Reads the block as the decoder
 * does, without its texels.
 */
export function astcBlockClass(bytes: Uint8Array, o: number, bw: number, bh: number): 'ldr' | 'hdr' | 'illegal' {
  const info = readBlock(bytes, o, bw, bh);
  if (info.kind === 'void') return 'ldr';
  if (info.kind === 'block') return info.cems!.every(isLdrCem) ? 'ldr' : 'hdr';
  // An error block: a void extent whose only fault is its HDR flag (bit 9) needs HDR; anything else is illegal.
  if (!isVoidExtent(field(0, 11)) || !blockBits[9] || !blockBits[10] || !blockBits[11]) return 'illegal';
  const s0 = field(12, 13), s1 = field(25, 13), t0 = field(38, 13), t1 = field(51, 13);
  const allOnes = s0 === 0x1fff && s1 === 0x1fff && t0 === 0x1fff && t1 === 0x1fff;
  return allOnes || (s0 < s1 && t0 < t1) ? 'hdr' : 'illegal';
}

/**
 * The bw × bh texels of the block at bytes[o..o+15] into `out` (4 per texel, rows top to bottom) as the 16-bit
 * interpolator values C described at the top: in sRGB, their top 8 bits are the texel's bytes.
 */
export function decodeAstcBlock(bytes: Uint8Array, o: number, bw: number, bh: number, srgb: boolean, out: Uint16Array): void {
  const info = readBlock(bytes, o, bw, bh), texels = bw * bh;
  if (info.kind === 'error') {
    for (let i = 0; i < texels; i++) out.set([0xffff, 0, 0xffff, 0xffff], i * 4);
    return;
  }
  if (info.kind === 'void') {
    const r = field(64, 16), g = field(80, 16), b = field(96, 16), a = field(112, 16);
    for (let i = 0; i < texels; i++) { out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b; out[i * 4 + 3] = a; }
    return;
  }
  const { gridWidth: gw = 0, gridHeight: gh = 0, weightLevels = 0, dualPlane = false, plane2 = -1, partitions = 1 } = info;
  const cems = info.cems ?? [], colourLevels = info.colourLevels ?? 0;
  const cq = colourUnquant(colourLevels), wq = weightUnquant(weightLevels);
  let at = 0;
  const ldr: boolean[] = [];
  for (let p = 0; p < partitions; p++) {
    const n = cemValues(cems[p]);
    for (let i = 0; i < n; i++) unq[i] = cq[colourValues[at + i]];
    ldr.push(astcEndpoints(cems[p], unq, 0, ends.subarray(p * 8, p * 8 + 8)));
    at += n;
  }
  const infill = astcInfill(bw, bh, gw, gh), planes = dualPlane ? 2 : 1, small = texels < 31;
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const t = y * bw + x, part = partitions > 1 ? astcPartition(info.partitionIndex ?? 0, x, y, partitions, small) : 0;
      if (!ldr[part]) { out.set([0xffff, 0, 0xffff, 0xffff], t * 4); continue; }
      const w = [0, 0];
      for (let pl = 0; pl < planes; pl++) {
        let s = 8;
        for (let k = 0; k < 4; k++) s += wq[weightValues[infill.index[t * 4 + k] * planes + pl]] * infill.factor[t * 4 + k];
        w[pl] = s >> 4;
      }
      for (let c = 0; c < 4; c++) {
        const i = c === plane2 ? w[1] : w[0];
        out[t * 4 + c] = astcInterpolate(ends[part * 8 + c], ends[part * 8 + 4 + c], i, srgb);
      }
    }
  }
}

/** Checks a level's size, footprint and byte count; returns the blocks across and down. */
export function astcLevelBlocks(width: number, height: number, bw: number, bh: number, name: string): [number, number] {
  if (!isAstcFootprint(bw, bh)) {
    fail(`${name}: ${bw} × ${bh} is not an ASTC 2D footprint (4 × 4, 5 × 4, 5 × 5, 6 × 5, 6 × 6, 8 × 5, 8 × 6, 8 × 8, 10 × 5, 10 × 6, 10 × 8, 10 × 10, 12 × 10 or 12 × 12)`);
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    fail(`${name}: size ${width} × ${height} is not a positive whole number of texels`);
  }
  return [Math.ceil(width / bw), Math.ceil(height / bh)];
}

/**
 * The texels of a w × h level from its ASTC blocks of footprint bw × bh (rows of blocks top to bottom, 16 bytes
 * each), 4 per texel: bytes before the sRGB EOTF when `srgb`, else the UNORM16 interpolator values (see the top).
 */
export function decodeAstc(blocks: Uint8Array, width: number, height: number, bw: number, bh: number, srgb: true): Uint8Array;
export function decodeAstc(blocks: Uint8Array, width: number, height: number, bw: number, bh: number, srgb: false): Uint16Array;
export function decodeAstc(blocks: Uint8Array, width: number, height: number, bw: number, bh: number, srgb: boolean): Uint8Array | Uint16Array;
export function decodeAstc(blocks: Uint8Array, width: number, height: number, bw: number, bh: number, srgb: boolean): Uint8Array | Uint16Array {
  const [nx, ny] = astcLevelBlocks(width, height, bw, bh, 'decodeAstc');
  if (blocks.length !== nx * ny * 16) fail(`decodeAstc: expected ${nx * ny * 16} bytes (${nx} × ${ny} blocks of 16), got ${blocks.length}`);
  const out = srgb ? new Uint8Array(width * height * 4) : new Uint16Array(width * height * 4);
  const texel = new Uint16Array(bw * bh * 4);
  for (let by = 0; by < ny; by++) {
    for (let bx = 0; bx < nx; bx++) {
      decodeAstcBlock(blocks, (by * nx + bx) * 16, bw, bh, srgb, texel);
      for (let y = 0; y < bh; y++) {
        const oy = by * bh + y;
        if (oy >= height) break;
        for (let x = 0; x < bw; x++) {
          const ox = bx * bw + x;
          if (ox >= width) break;
          for (let c = 0; c < 4; c++) {
            const v = texel[(y * bw + x) * 4 + c];
            out[(oy * width + ox) * 4 + c] = srgb ? v >> 8 : v;
          }
        }
      }
    }
  }
  return out;
}
