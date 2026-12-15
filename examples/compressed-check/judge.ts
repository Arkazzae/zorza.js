// How examples/compressed-check holds what a device samples from block-compressed texels to what our decoders say
// (src/pack/etc2-decode.ts, src/pack/astc-decode.ts). Every level is read back through a 32-bit float target, so no
// 8-bit target rounds away a difference, and each value is compared in the unit its format's decoder returns:
//   rgba8    ETC2 RGB8 and RGBA8 (linear): the sample × 255, rounded, is the decoder's byte;
//   srgb8    the -srgb formats: R, G and B through the sRGB OETF × 255, rounded, are the decoder's bytes (the device
//            converts the bytes with the sRGB EOTF; the steps between bytes are far wider than its error), A × 255;
//   rg11     EAC RG11: R and G × 2047, rounded, are the 11-bit values (a device samples v / 2047, or the bit
//            replication of v to 16 bits over 65535, less than 1 / 65535 apart);
//   unorm16  ASTC linear: the decoder's UNORM16 value C turned into a sample by the device's decode mode, which the
//            page finds out (astcLinearMode): decode_float16 (C / 65536 rounded toward zero to half precision, 1.0
//            at 65535; Khronos Data Format Specification, ASTC "Weight Application") or decode_unorm8 (the top 8 bits
//            of C over 255); for a device that follows neither, the top 12 bits of C over 4095, round to nearest in
//            half precision and C / 65535 are tried, so the report can say what it does. The sample must equal the
//            mode's value.

/** The unit a format's decoder returns its texels in. */
export type DecodedUnit = 'rgba8' | 'srgb8' | 'rg11' | 'unorm16';

/** How a device may turn an ASTC linear texel's UNORM16 value into a sample: the specification's two, then three it does not name. */
export type AstcLinearMode = 'float16' | 'unorm8' | 'unorm12' | 'float16-nearest' | 'unorm16';
export const ASTC_LINEAR_MODES: readonly AstcLinearMode[] = ['float16', 'unorm8', 'unorm12', 'float16-nearest', 'unorm16'];

/** The unit of a block format's decoded texels. */
export function unitOf(format: string): DecodedUnit {
  if (format === 'eac-rg11unorm') return 'rg11';
  if (format.endsWith('-srgb')) return 'srgb8';
  return format.startsWith('astc-') ? 'unorm16' : 'rgba8';
}

/** Values per texel in a unit's decoded data (the device's samples are always RGBA). */
export function unitChannels(unit: DecodedUnit): number {
  return unit === 'rg11' ? 2 : 4;
}

/** `x` in [0, 1) in half precision: rounded toward zero, or to nearest with ties to even. */
function half(x: number, nearest: boolean): number {
  if (x === 0) return 0;
  // Normals from 2^-14 have 10 fraction bits; below, the subnormal step is 2^-24.
  let e = -14;
  while (2 ** (e + 1) <= x) e++;
  const step = 2 ** (e - 10), q = x / step;
  let n = Math.floor(q);
  if (nearest) {
    const d = q - n;
    if (d > 0.5 || (d === 0.5 && n % 2 === 1)) n++;
  }
  return n * step;
}

/** The sample an ASTC linear texel's UNORM16 value `c` gives in `mode`. */
export function astcLinearSample(c: number, mode: AstcLinearMode): number {
  switch (mode) {
    case 'float16': return c === 65535 ? 1 : half(c / 65536, false);
    case 'float16-nearest': return c === 65535 ? 1 : half(c / 65536, true);
    case 'unorm8': return Math.fround((c >> 8) / 255);
    case 'unorm12': return Math.fround((c >> 4) / 4095);
    case 'unorm16': return Math.fround(c / 65535);
  }
}

/** Whether a float sample equals a mode's value: exactly for half precision, within a float's rounding for the others. */
function sameSample(got: number, want: number): boolean {
  return Math.abs(got - want) <= 2 ** -24;
}

/** sRGB's OETF, linear [0, 1] to encoded [0, 1]. */
function srgbEncode(l: number): number {
  return l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055;
}

/**
 * How many values each ASTC linear mode misses (ASTC_LINEAR_MODES order): `got` RGBA float samples of `texels` texels,
 * `want` their UNORM16 values, over the texels `pick` accepts. A device's mode misses none.
 */
export function astcLinearMisses(got: Float32Array, want: Uint16Array, texels: number, pick: (texel: number) => boolean = () => true): number[] {
  return ASTC_LINEAR_MODES.map((mode) => {
    let misses = 0;
    for (let t = 0; t < texels; t++) {
      if (!pick(t)) continue;
      for (let c = 0; c < 4; c++) if (!sameSample(got[t * 4 + c], astcLinearSample(want[t * 4 + c], mode))) misses++;
    }
    return misses;
  });
}

/** How far a texture's samples are from the decoder's values. */
export interface Judgement {
  /** Values compared (texels × the unit's channels). */
  values: number;
  /** Values whose sample, in the unit, is not the decoder's. */
  differing: number;
  /** The largest difference in the unit (bytes, 11-bit steps, or UNORM16 steps of 1/65536 from the mode's value), before rounding. */
  worst: number;
  /** The first differing texel: its index, the device's sample in the unit and the decoder's values. */
  first: { texel: number; device: number[]; decoder: number[] } | null;
}

/**
 * Each of `texels` texels of `got` (RGBA float samples) against `want` (the decoder's values in `unit`; for unorm16, in
 * ASTC linear `mode`). `pick` limits the comparison to the texels it accepts (a vector's region of a texture).
 */
export function judge(unit: DecodedUnit, got: Float32Array, want: ArrayLike<number>, texels: number, mode: AstcLinearMode = 'float16',
  pick: (texel: number) => boolean = () => true): Judgement {
  const n = unitChannels(unit);
  const out: Judgement = { values: 0, differing: 0, worst: 0, first: null };
  const inUnit = (v: number, c: number): number => {
    switch (unit) {
      case 'rgba8': return v * 255;
      case 'srgb8': return c < 3 ? srgbEncode(v) * 255 : v * 255;
      case 'rg11': return v * 2047;
      case 'unorm16': return v * 65536;
    }
  };
  for (let t = 0; t < texels; t++) {
    if (!pick(t)) continue;
    let differs = false;
    for (let c = 0; c < n; c++) {
      const g = got[t * 4 + c], w = want[t * n + c];
      out.values++;
      let d: number, bad: boolean;
      if (unit === 'unorm16') {
        const s = astcLinearSample(w, mode);
        d = Number.isNaN(g) ? Infinity : Math.abs(g - s) * 65536;
        bad = !sameSample(g, s);
      } else {
        const v = inUnit(g, c);
        d = Number.isNaN(v) ? Infinity : Math.abs(v - w);
        bad = !(Math.round(v) === w);
      }
      if (d > out.worst) out.worst = d;
      if (bad) { out.differing++; differs = true; }
    }
    if (differs && out.first === null) {
      out.first = {
        texel: t,
        device: Array.from({ length: n }, (_, c) => Math.round(inUnit(got[t * 4 + c], c) * 1000) / 1000),
        decoder: Array.from({ length: n }, (_, c) => want[t * n + c]),
      };
    }
  }
  out.worst = Math.round(out.worst * 1000) / 1000;
  return out;
}

/** What a device gave for a block the decoder need not match (an ASTC HDR or illegal block): the error colours, the decoder's texels, or something else. */
export type BlockOutcome = 'magenta' | 'nan' | 'decoder' | 'other';

/** The outcome of a block's region: every texel magenta (1, 0, 1, 1), every value NaN, or equal to the decoder's. */
export function blockOutcome(got: Float32Array, texels: readonly number[], equalsDecoder: boolean): BlockOutcome {
  const all = (f: (t: number) => boolean): boolean => texels.every(f);
  if (all((t) => got[t * 4] === 1 && got[t * 4 + 1] === 0 && got[t * 4 + 2] === 1 && got[t * 4 + 3] === 1)) return 'magenta';
  if (all((t) => [0, 1, 2, 3].every((c) => Number.isNaN(got[t * 4 + c])))) return 'nan';
  return equalsDecoder ? 'decoder' : 'other';
}
