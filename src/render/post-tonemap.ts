// Tone mapping operators: the constants live here once and feed both the CPU
// reference implementations (tests, tools) and the WGSL chunk in
// shaders/post-tonemap.wgsl.ts, so the two cannot drift apart. Inputs are
// linear Rec.709/sRGB-primaries scene values after exposure; outputs are
// linear display values in [0, 1] that the output pass encodes to sRGB.

import { pbrNeutral } from '../core/math/color.ts';

/** Tone mapper ids written to the post uniform. 0 and 1 match TONEMAP_PBR_NEUTRAL / TONEMAP_NONE in frame-uniforms.ts. */
export const TONEMAP_NEUTRAL = 0;
export const TONEMAP_LINEAR = 1;
export const TONEMAP_ACES = 2;
export const TONEMAP_AGX = 3;

// Khronos PBR Neutral (Khronos 3D Commerce, 2024).
export const NEUTRAL_START_COMPRESSION = 0.8 - 0.04;
export const NEUTRAL_DESATURATION = 0.15;

// Linear Rec.709 to ACEScg measured on the RGB basis vectors using OCIO's
// cg-config-v1.0.0_aces-v1.3_ocio-v2.1. The RRT and ODT saturation factors
// operate in AP1, with its own luminance weights.
const REC709_TO_AP1 = [0.61309743, 0.33952314, 0.04737945, 0.07019372, 0.91635388, 0.01345240, 0.02061559, 0.10956977, 0.86981463];
const AP1_LUMA = [0.27222872, 0.67408177, 0.05368951];
function saturation(amount: number): number[] {
  return Array.from({ length: 9 }, (_, i) => (1 - amount) * AP1_LUMA[i % 3] + (i % 4 === 0 ? amount : 0));
}
function product(a: number[], b: number[]): number[] {
  return Array.from({ length: 9 }, (_, i) => {
    const row = i - i % 3, col = i % 3;
    return a[row] * b[col] + a[row + 1] * b[3 + col] + a[row + 2] * b[6 + col];
  });
}
export const ACES_INPUT_ROWS = product(saturation(0.96), REC709_TO_AP1);
export const ACES_OUTPUT_ROWS = product(invert3(REC709_TO_AP1), saturation(0.93));

// Least-squares fit in t = x/(1+x), on 100 neutral patches from −5 to +6.6
// stops around 0.18. Target: 95% of the 0.5.0 display response and 5% of
// the OCIO ACES 1.0 SDR Video response, both in linear display light.
export const ACES_NUMERATOR = [4.24309983, 0.08545270, -0.00001604755];
export const ACES_DENOMINATOR = [3.38027324, -0.12504562];

// Approximate the AgX inset by mixing 20% achromatic light into each
// channel. The inverse restores the gamut after the contrast curve.
const AGX_WEIGHTS = [0.21, 0.392, 0.398];
export const AGX_INSET_COLUMNS = Array.from({ length: 9 }, (_, i) => 0.2 * AGX_WEIGHTS[Math.floor(i / 3)] + (i % 4 === 0 ? 0.8 : 0));
export const AGX_OUTSET_COLUMNS = invert3(AGX_INSET_COLUMNS);
// Two saturating curves meet at middle grey with a common slope. The
// three parameters were fitted to Sobotka's AgX Default Contrast response
// (https://github.com/sobotka/AgX) in stops relative to scene grey 0.18.
export const AGX_SLOPE = 0.12125;
export const AGX_TOE_POWER = 3;
export const AGX_SHOULDER_POWER = 3.25;
export const AGX_SHADOW_STOPS = 10;
export const AGX_LIGHT_STOPS = 6.5;

/** Column-major 3×3 from row-major. */
export function rowsToColumns(m: readonly number[]): number[] {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

function mulColumns(out: Float64Array, m: readonly number[], x: number, y: number, z: number): void {
  out[0] = m[0] * x + m[3] * y + m[6] * z;
  out[1] = m[1] * x + m[4] * y + m[7] * z;
  out[2] = m[2] * x + m[5] * y + m[8] * z;
}

export const ACES_INPUT_COLUMNS = rowsToColumns(ACES_INPUT_ROWS);
export const ACES_OUTPUT_COLUMNS = rowsToColumns(ACES_OUTPUT_ROWS);
const t3 = new Float64Array(3);

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

export const toneMapNeutral = pbrNeutral;

function acesResponse(v: number): number {
  const t = v / (1 + v);
  return ((ACES_NUMERATOR[0] * t + ACES_NUMERATOR[1]) * t + ACES_NUMERATOR[2])
    / ((ACES_DENOMINATOR[0] * t + ACES_DENOMINATOR[1]) * t + 1);
}

/** Display-encoded AgX contrast at an exposure relative to middle grey. */
export function agxContrast(stops: number): number {
  const range = stops < 0 ? AGX_SHADOW_STOPS : AGX_LIGHT_STOPS;
  const power = stops < 0 ? AGX_TOE_POWER : AGX_SHOULDER_POWER;
  const u = Math.min(Math.abs(stops) / range, 1);
  const bend = (2 * AGX_SLOPE * range) ** power - 1;
  return 0.5 + Math.sign(stops) * AGX_SLOPE * range * u / (1 + bend * u ** power) ** (1 / power);
}

function mapPrimaries(out: Float64Array, r: number, g: number, b: number, input: readonly number[],
  output: readonly number[], curve: (x: number) => number): void {
  mulColumns(t3, input, r, g, b);
  mulColumns(out, output, curve(t3[0]), curve(t3[1]), curve(t3[2]));
}

export function toneMapAces(out: Float64Array, r: number, g: number, b: number): Float64Array {
  mapPrimaries(out, r, g, b, ACES_INPUT_COLUMNS, ACES_OUTPUT_COLUMNS, acesResponse);
  for (let k = 0; k < 3; k++) out[k] = clamp01(out[k]);
  return out;
}

const agxResponse = (x: number): number => agxContrast(Math.log2(Math.max(x, 1e-10) / 0.18));

export function toneMapAgx(out: Float64Array, r: number, g: number, b: number): Float64Array {
  mapPrimaries(out, r, g, b, AGX_INSET_COLUMNS, AGX_OUTSET_COLUMNS, agxResponse);
  for (let k = 0; k < 3; k++) out[k] = clamp01(out[k]) ** 2.2;
  return out;
}

/** Dispatch by id (TONEMAP_*); TONEMAP_LINEAR passes through. */
export function toneMap(out: Float64Array, mode: number, r: number, g: number, b: number): Float64Array {
  if (mode === TONEMAP_ACES) return toneMapAces(out, r, g, b);
  if (mode === TONEMAP_AGX) return toneMapAgx(out, r, g, b);
  if (mode === TONEMAP_LINEAR) { out[0] = r; out[1] = g; out[2] = b; return out; }
  return toneMapNeutral(out, r, g, b);
}

/** Inverse of a row-major or column-major 3×3 (the same layout out). */
function invert3(m: readonly number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

const ACES_INPUT_INVERSE = invert3(ACES_INPUT_COLUMNS);
const ACES_OUTPUT_INVERSE = invert3(ACES_OUTPUT_COLUMNS);
const AGX_INSET_INVERSE = invert3(AGX_INSET_COLUMNS);
const AGX_OUTSET_INVERSE = invert3(AGX_OUTSET_COLUMNS);

export function acesFitInverse(y: number): number {
  const a = ACES_NUMERATOR[0] - y * ACES_DENOMINATOR[0];
  const b = ACES_NUMERATOR[1] - y * ACES_DENOMINATOR[1];
  const c = ACES_NUMERATOR[2] - y;
  const t = -2 * c / (b + Math.sqrt(Math.max(0, b * b - 4 * a * c)));
  return Math.max(0, t) / Math.max(1e-12, 1 - t);
}

/** Invert the toe or shoulder in exposure space. */
export function agxInverse(y: number): number {
  const range = y < 0.5 ? AGX_SHADOW_STOPS : AGX_LIGHT_STOPS;
  const power = y < 0.5 ? AGX_TOE_POWER : AGX_SHOULDER_POWER;
  const fraction = Math.min(1, Math.abs(y - 0.5) * 2);
  const limit = (2 * AGX_SLOPE * range) ** power;
  const u = fraction / (limit - (limit - 1) * fraction ** power) ** (1 / power);
  return 0.18 * 2 ** (Math.sign(y - 0.5) * u * range);
}

/**
 * The inverse of toneMap: the exposed scene-referred colour (linear) that `mode` maps to the linear display colour
 * (r, g, b) in [0, 1]. Exact (to rounding) for every colour the tone mapper produces; a colour it cannot produce (a
 * channel of 1, which every curve here only approaches, or a saturation beyond its gamut) gives the nearest the steps
 * of the inverse reach, never NaN.
 */
export function invertToneMap(out: Float64Array, mode: number, r: number, g: number, b: number): Float64Array {
  const top = 1 - 1e-6;
  r = Math.min(Math.max(r, 0), top); g = Math.min(Math.max(g, 0), top); b = Math.min(Math.max(b, 0), top);
  if (mode === TONEMAP_LINEAR) { out[0] = r; out[1] = g; out[2] = b; return out; }
  if (mode === TONEMAP_ACES) {
    mulColumns(t3, ACES_OUTPUT_INVERSE, r, g, b);
    const x = acesFitInverse(t3[0]), y = acesFitInverse(t3[1]), z = acesFitInverse(t3[2]);
    mulColumns(out, ACES_INPUT_INVERSE, x, y, z);
  } else if (mode === TONEMAP_AGX) {
    mulColumns(t3, AGX_OUTSET_INVERSE, Math.pow(r, 1 / 2.2), Math.pow(g, 1 / 2.2), Math.pow(b, 1 / 2.2));
    mulColumns(out, AGX_INSET_INVERSE, agxInverse(t3[0]), agxInverse(t3[1]), agxInverse(t3[2]));
  } else {
    // PBR Neutral: the largest channel out is the compressed peak; undo the compression, then the offset.
    const newPeak = Math.max(r, g, b);
    if (newPeak >= NEUTRAL_START_COMPRESSION) {
      const d = 1 - NEUTRAL_START_COMPRESSION;
      const peak = (d * d) / (1 - newPeak) - d + NEUTRAL_START_COMPRESSION;
      const k = 1 - 1 / (NEUTRAL_DESATURATION * (peak - newPeak) + 1);
      const s = peak / newPeak;
      r = ((r - newPeak * k) / (1 - k)) * s; g = ((g - newPeak * k) / (1 - k)) * s; b = ((b - newPeak * k) / (1 - k)) * s;
    }
    // Before the curve, offset = x − 6.25x² below a smallest channel of 0.08, else 0.04; after it the smallest channel is
    // 6.25x², or x − 0.04.
    const m = Math.max(0, Math.min(r, g, b));
    const offset = m >= 0.04 ? 0.04 : 0.4 * Math.sqrt(m) - m;
    out[0] = r + offset; out[1] = g + offset; out[2] = b + offset;
  }
  out[0] = Math.max(0, out[0]); out[1] = Math.max(0, out[1]); out[2] = Math.max(0, out[2]);
  return out;
}

/** IEC 61966-2-1 sRGB encoding of a linear value in [0, 1]. */
export function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** Exposure, tone mapping and sRGB encoding, also used for clear colour when the forward pass stores sRGB. */
export function sceneToDisplay(out: Float64Array, mode: number, exposure: number, r: number, g: number, b: number): Float64Array {
  toneMap(out, mode, Math.max(r * exposure, 0), Math.max(g * exposure, 0), Math.max(b * exposure, 0));
  out[0] = linearToSrgb(clamp01(out[0]));
  out[1] = linearToSrgb(clamp01(out[1]));
  out[2] = linearToSrgb(clamp01(out[2]));
  return out;
}

/** WGSL literal for a number (always with a decimal point or exponent). */
export function wgslFloat(v: number): string {
  const s = String(v);
  return /[.eE]/.test(s) ? s : `${s}.0`;
}

/** `mat3x3f(...)` from a column-major array. */
export function wgslMat3(columns: readonly number[]): string {
  return `mat3x3f(${columns.map(wgslFloat).join(', ')})`;
}

export const ACES_INPUT_WGSL = wgslMat3(ACES_INPUT_COLUMNS);
export const ACES_OUTPUT_WGSL = wgslMat3(ACES_OUTPUT_COLUMNS);

// Debug ramp (PostSettings.debugRamp): the output pass replaces the scene with DEBUG_RAMP_BANDS
// horizontal bands. Bands 0–6 are the hues below at 2^(EV_MIN + EV_SPAN · x) across the canvas,
// band 7 is a linear dark gradient 0 … DEBUG_RAMP_DARK (banding and dither check).
export const DEBUG_RAMP_BANDS = 8;
export const DEBUG_RAMP_EV_MIN = -8;
export const DEBUG_RAMP_EV_SPAN = 14;
export const DEBUG_RAMP_DARK = 0.05;
export const DEBUG_RAMP_HUES: readonly (readonly [number, number, number])[] = [
  [1, 1, 1], [1, 0.05, 0.02], [1, 0.35, 0.05], [1, 0.8, 0.1], [0.1, 1, 0.15], [0.05, 0.25, 1], [0.8, 0.45, 0.32],
];

/** Scene-referred value of the debug ramp at canvas uv (CPU twin of the shader). */
export function debugRampValue(out: Float64Array, u: number, v: number): Float64Array {
  const band = Math.min(Math.floor(v * DEBUG_RAMP_BANDS), DEBUG_RAMP_BANDS - 1);
  if (band === DEBUG_RAMP_BANDS - 1) { out[0] = out[1] = out[2] = u * DEBUG_RAMP_DARK; return out; }
  const k = Math.pow(2, DEBUG_RAMP_EV_MIN + DEBUG_RAMP_EV_SPAN * u);
  const h = DEBUG_RAMP_HUES[band];
  out[0] = h[0] * k; out[1] = h[1] * k; out[2] = h[2] * k;
  return out;
}

/** Reuses the display conversion while its mapper, exposure, and source RGB match. */
export function displayClearAt(out: Float64Array, seen: Float64Array, mode: number, scene: {
  readonly exposure: number;
  readonly clearColor: ArrayLike<number>;
}): Float64Array {
  const { exposure, clearColor: rgb } = scene;
  if (seen[0] !== mode || seen[1] !== exposure || seen[2] !== rgb[0] || seen[3] !== rgb[1] || seen[4] !== rgb[2]) {
    seen[0] = mode; seen[1] = exposure; seen[2] = rgb[0]; seen[3] = rgb[1]; seen[4] = rgb[2];
    sceneToDisplay(out, mode, exposure, rgb[0], rgb[1], rgb[2]);
  }
  return out;
}
