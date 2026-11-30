// Tone mapping operators: the constants live here once and feed both the CPU
// reference implementations (tests, tools) and the WGSL chunk in
// shaders/post-tonemap.wgsl.ts, so the two cannot drift apart. Inputs are
// linear Rec.709/sRGB-primaries scene values after exposure; outputs are
// linear display values in [0, 1] that the output pass encodes to sRGB.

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

/** IEC 61966-2-1 sRGB encoding of a linear value in [0, 1]. */
export function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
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
