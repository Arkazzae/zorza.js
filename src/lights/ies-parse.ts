// IES photometric files (ANSI/IESNA LM-63, the 1986, 1991, 1995 and 2002 forms): type C photometry with TILT=NONE,
// resampled into the table an IES light reads. Anything else is refused by name rather than read approximately.
//
// A file is an optional format line, keyword lines, the TILT line, and then free-format numbers: lamps, lumens per
// lamp, candela multiplier, the two angle counts, photometric type, units, the opening's width, length and height,
// ballast factor, ballast-lamp photometric factor (2002: 1), input watts, the vertical angles, the horizontal angles,
// and for each horizontal angle one candela value per vertical angle.

import { fail } from '../core/assert.ts';

/** Vertical samples of the table, every half degree from 0 (the light's direction) to 180. */
export const IES_VERTICAL = 361;
/** Horizontal samples of the table, every 2.5 degrees, for a profile that is not the same all round. */
export const IES_HORIZONTAL = 144;

/** A parsed profile, ready for `iesLight`. */
export interface IesProfile {
  /** The largest intensity of the file in candela, its multiplier and ballast factors applied. */
  readonly peak: number;
  /** The angle from the light's direction beyond which the profile is dark, in radians. */
  readonly extent: number;
  /** Horizontal samples in `samples`: 1 for a profile that is the same all round, else IES_HORIZONTAL. */
  readonly horizontal: number;
  /** Intensity over `peak`, IES_VERTICAL values for each horizontal sample, padded to a multiple of four. */
  readonly samples: Float32Array;
}

/** The place of `value` in ascending `angles`: the lower index and the share of the next one. */
function place(angles: readonly number[], value: number): [number, number] {
  let i = 0;
  while (i < angles.length - 2 && angles[i + 1] <= value) i++;
  return [i, angles.length < 2 ? 0 : (value - angles[i]) / (angles[i + 1] - angles[i])];
}

/** Reads the text of an .ies file. Throws EngineError for a file it does not read. */
export function parseIes(text: string): IesProfile {
  if (typeof text !== 'string') fail('parseIes: expected the text of an .ies file');
  // Old files end their lines with a lone carriage return, or close with DOS's end-of-file character.
  const lines = text.replace(/^\uFEFF|\x1a/g, '').split(/\r\n?|\n/);
  const first = lines[0].trim();
  if (/^IES(NA)?[:\d]/.test(first) && !/^(IESNA:LM-63-(1986|1991|1995|2002)|IESNA91)\b/.test(first)) {
    fail(`parseIes: the format '${first}' is not read (LM-63 of 1986, 1991, 1995 and 2002 are)`);
  }
  const tilt = lines.findIndex(l => l.trim().startsWith('TILT='));
  if (tilt < 0) fail('parseIes: no TILT= line, so this is not an LM-63 file');
  const kind = lines[tilt].trim().slice(5).trim();
  if (kind !== 'NONE') fail(`parseIes: TILT=${kind} is not read, only TILT=NONE`);
  const words = lines.slice(tilt + 1).join(' ').split(/[\s,]+/).filter(w => w !== '');
  const numbers = words.map(Number);
  const bad = numbers.findIndex(n => !Number.isFinite(n));
  if (bad >= 0) fail(`parseIes: '${words[bad]}' is not a number`);
  if (numbers.length < 13) fail('parseIes: the file ends in its header numbers');
  const [, , multiplier, nv, nh, type] = numbers;
  const ballast = numbers[10], factor = numbers[11];
  if (type !== 1) fail(`parseIes: photometric type ${type} is not read, only type C (1)`);
  if (!Number.isInteger(nv) || nv < 2 || !Number.isInteger(nh) || nh < 1) fail(`parseIes: ${nv} vertical and ${nh} horizontal angles make no profile`);
  if (numbers.length !== 13 + nv + nh + nv * nh) fail(`parseIes: expected ${13 + nv + nh + nv * nh} numbers after TILT, found ${numbers.length}`);
  const vertical = numbers.slice(13, 13 + nv), horizontal = numbers.slice(13 + nv, 13 + nv + nh);
  const ascending = (a: readonly number[]): boolean => a.every((v, i) => i === 0 || v > a[i - 1]);
  if (!ascending(vertical) || (vertical[0] !== 0 && vertical[0] !== 90) || (vertical[nv - 1] !== 90 && vertical[nv - 1] !== 180)) {
    fail('parseIes: type C vertical angles rise from 0 or 90 to 90 or 180');
  }
  const last = horizontal[nh - 1];
  // 90 to 270 is a luminaire that is symmetric about the plane through those two angles.
  const across = horizontal[0] === 90 && last === 270;
  if (!ascending(horizontal) || !(across || horizontal[0] === 0 && (nh === 1 ? last === 0 : last === 90 || last === 180 || last === 360))) {
    fail(`parseIes: horizontal angles ${horizontal[0]} to ${last} are not read (0 alone, 0 to 90, 180 or 360, or 90 to 270)`);
  }
  const scale = multiplier * ballast * factor;
  if (!(scale > 0)) fail('parseIes: the candela multiplier and the ballast factors must be above 0');
  const candela = numbers.slice(13 + nv + nh).map(v => v * scale);
  if (candela.some(v => v < 0)) fail('parseIes: a candela value is below 0');
  const peak = candela.reduce((a, b) => Math.max(a, b), 0);
  if (!(peak > 0)) fail('parseIes: every candela value is 0');

  // The file's value at vertical angle v and horizontal angle h, in degrees: between its angles, linear; beyond its
  // vertical range, dark; its horizontal symmetry folded out.
  const at = (v: number, h: number): number => {
    if (v < vertical[0] || v > vertical[nv - 1]) return 0;
    let c = h;
    if (last === 90 || last === 180) c = c > 180 ? 360 - c : c;
    if (last === 90) c = c > 90 ? 180 - c : c;
    // Mirrored in the 90-270 plane; the angles stay where the file has them, so `up` means what it does elsewhere.
    if (across) c = c < 90 ? 180 - c : c > 270 ? 540 - c : c;
    const [i, t] = place(vertical, v), [j, s] = nh === 1 ? [0, 0] : place(horizontal, c);
    const row = (k: number): number => candela[k * nv + i] * (1 - t) + candela[k * nv + i + 1] * t;
    return nh === 1 ? row(0) : row(j) * (1 - s) + row(j + 1) * s;
  };
  const count = nh === 1 ? 1 : IES_HORIZONTAL;
  const samples = new Float32Array(Math.ceil(count * IES_VERTICAL / 4) * 4);
  let dark = 0;
  for (let h = 0; h < count; h++) for (let v = 0; v < IES_VERTICAL; v++) {
    const value = at(v / 2, h * 360 / IES_HORIZONTAL) / peak;
    samples[h * IES_VERTICAL + v] = value;
    if (value > 0) dark = Math.max(dark, v + 1);
  }
  return { peak, extent: Math.min(dark, IES_VERTICAL - 1) / 2 * Math.PI / 180, horizontal: count, samples };
}
