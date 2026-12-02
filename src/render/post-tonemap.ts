// Tone mapping operators: the constants live here once and feed both the CPU
// reference implementations (tests, tools) and the WGSL chunk in
// shaders/post-tonemap.wgsl.ts, so the two cannot drift apart. Inputs are
// linear Rec.709/sRGB-primaries scene values after exposure; outputs are
// linear display values in [0, 1] that the output pass encodes to sRGB.
//
// Ported code, full notices in THIRD_PARTY_NOTICES.md:
//   PBR Neutral  translated from GLSL into TypeScript from Khronos's reference
//                implementation (PBR_Neutral/pbrNeutral.glsl), Apache License
//                2.0, Copyright 2024 The Khronos Group, Inc.;
//   ACES fitted  Baking Lab's ACES.hlsl (Stephen Hill's fit), MIT License,
//                Copyright (c) 2016 MJP;
//   AgX          the minimal AgX of Benjamin Wrensch, MIT License, Copyright
//                (c) 2024 Missing Deadlines (Benjamin Wrensch).

/** Tone mapper ids written to the post uniform. 0 and 1 match TONEMAP_PBR_NEUTRAL / TONEMAP_NONE in frame-uniforms.ts. */
export const TONEMAP_NEUTRAL = 0;
export const TONEMAP_LINEAR = 1;
export const TONEMAP_ACES = 2;
export const TONEMAP_AGX = 3;

// Khronos PBR Neutral (Khronos 3D Commerce, 2024).
export const NEUTRAL_START_COMPRESSION = 0.8 - 0.04;
export const NEUTRAL_DESATURATION = 0.15;

// ACES fitted: Stephen Hill's fit of the ACES RRT + sRGB ODT (BakingLab), row-major as published:
// sRGB → AP1-ish input, the RRT/ODT rational fit, and back to sRGB.
export const ACES_INPUT_ROWS: readonly number[] = [
  0.59719, 0.35458, 0.04823,
  0.07600, 0.90834, 0.01566,
  0.02840, 0.13383, 0.83777,
];
export const ACES_OUTPUT_ROWS: readonly number[] = [
  1.60475, -0.53108, -0.07367,
  -0.10208, 1.10813, -0.00605,
  -0.00327, -0.07276, 1.07602,
];
/** RRTAndODTFit(v) = (v (v + A) − B) / (v (C v + D) + E). */
export const ACES_FIT: readonly number[] = [0.0245786, 0.000090537, 0.983729, 0.4329510, 0.238081];

// AgX (Troy Sobotka), minimal fit by Benjamin Wrensch (2023): inset matrix, log2 encoding over
// [MIN_EV, MAX_EV], a 6th-order polynomial for the default contrast sigmoid, outset matrix,
// then a 2.2 display EOTF to return to linear. Matrices column-major as published (GLSL mat3).
export const AGX_INSET_COLUMNS: readonly number[] = [
  0.842479062253094, 0.0423282422610123, 0.0423756549057051,
  0.0784335999999992, 0.878468636469772, 0.0784336,
  0.0792237451477643, 0.0791661274605434, 0.879142973793104,
];
export const AGX_OUTSET_COLUMNS: readonly number[] = [
  1.19687900512017, -0.0528968517574562, -0.0529716355144438,
  -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
  -0.0990297440797205, -0.0989611768448433, 1.15107367264116,
];
export const AGX_MIN_EV = -12.47393;
export const AGX_MAX_EV = 4.026069;
/** Coefficients of x⁶ … x⁰. */
export const AGX_POLY: readonly number[] = [15.5, -40.14, 31.96, -6.868, 0.4298, 0.1191, -0.00232];

/** Column-major 3×3 from row-major. */
export function rowsToColumns(m: readonly number[]): number[] {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

function mulColumns(out: Float64Array, m: readonly number[], x: number, y: number, z: number): void {
  out[0] = m[0] * x + m[3] * y + m[6] * z;
  out[1] = m[1] * x + m[4] * y + m[7] * z;
  out[2] = m[2] * x + m[5] * y + m[8] * z;
}

const ACES_INPUT_COLUMNS = rowsToColumns(ACES_INPUT_ROWS);
const ACES_OUTPUT_COLUMNS = rowsToColumns(ACES_OUTPUT_ROWS);
const t3 = new Float64Array(3);

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Khronos PBR Neutral, `out` = tone-mapped linear RGB (not clamped, as in the reference). */
export function toneMapNeutral(out: Float64Array, r: number, g: number, b: number): Float64Array {
  const x = Math.min(r, g, b);
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  r -= offset; g -= offset; b -= offset;
  const peak = Math.max(r, g, b);
  if (peak < NEUTRAL_START_COMPRESSION) { out[0] = r; out[1] = g; out[2] = b; return out; }
  const d = 1 - NEUTRAL_START_COMPRESSION;
  const newPeak = 1 - (d * d) / (peak + d - NEUTRAL_START_COMPRESSION);
  const s = newPeak / peak;
  r *= s; g *= s; b *= s;
  const k = 1 - 1 / (NEUTRAL_DESATURATION * (peak - newPeak) + 1);
  out[0] = r + (newPeak - r) * k; out[1] = g + (newPeak - g) * k; out[2] = b + (newPeak - b) * k;
  return out;
}

function acesFit(v: number): number {
  const [A, B, C, D, E] = ACES_FIT;
  return (v * (v + A) - B) / (v * (C * v + D) + E);
}

/** ACES fitted (Hill), clamped to [0, 1]. */
export function toneMapAces(out: Float64Array, r: number, g: number, b: number): Float64Array {
  mulColumns(t3, ACES_INPUT_COLUMNS, r, g, b);
  const x = acesFit(t3[0]), y = acesFit(t3[1]), z = acesFit(t3[2]);
  mulColumns(out, ACES_OUTPUT_COLUMNS, x, y, z);
  out[0] = clamp01(out[0]); out[1] = clamp01(out[1]); out[2] = clamp01(out[2]);
  return out;
}

function agxCurve(v: number): number {
  const l = Math.min(Math.max(Math.log2(Math.max(v, 1e-10)), AGX_MIN_EV), AGX_MAX_EV);
  const x = (l - AGX_MIN_EV) / (AGX_MAX_EV - AGX_MIN_EV);
  let p = 0;
  for (const c of AGX_POLY) p = p * x + c;
  return p;
}

/** AgX base look, returned as linear display RGB clamped to [0, 1]. */
export function toneMapAgx(out: Float64Array, r: number, g: number, b: number): Float64Array {
  mulColumns(t3, AGX_INSET_COLUMNS, r, g, b);
  const x = agxCurve(t3[0]), y = agxCurve(t3[1]), z = agxCurve(t3[2]);
  mulColumns(out, AGX_OUTSET_COLUMNS, x, y, z);
  for (let i = 0; i < 3; i++) out[i] = Math.pow(clamp01(out[i]), 2.2);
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

/** The v ≥ 0 with acesFit(v) = y: the positive root of (1 − yC)v² + (A − yD)v − (B + yE) = 0. */
function acesFitInverse(y: number): number {
  const [A, B, C, D, E] = ACES_FIT;
  const a = 1 - y * C, b = A - y * D, c = -(B + y * E);
  if (!(a > 0)) return Infinity;
  return Math.max(0, (-b + Math.sqrt(Math.max(0, b * b - 4 * a * c))) / (2 * a));
}

/** The x in [0, 1] with AGX_POLY(x) = p (the polynomial rises over [0, 1]), by bisection to double precision. */
function agxPolyInverse(p: number): number {
  let lo = 0, hi = 1;
  for (let k = 0; k < 60; k++) {
    const mid = (lo + hi) / 2;
    let v = 0;
    for (const c of AGX_POLY) v = v * mid + c;
    if (v < p) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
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
    const v = (p: number): number => Math.pow(2, AGX_MIN_EV + agxPolyInverse(p) * (AGX_MAX_EV - AGX_MIN_EV));
    mulColumns(out, AGX_INSET_INVERSE, v(t3[0]), v(t3[1]), v(t3[2]));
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
