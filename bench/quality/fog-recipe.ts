// The fog colour recipe: a scene written for three.js's WebGLRenderer mixes fog
// after tone mapping and the sRGB encode, in display values, with the fog
// colour C given as sRGB; an engine that mixes fog in linear scene colour
// before exposure and tone mapping (Zorza's planned fog, three.js's
// WebGPURenderer, Babylon.js's PBR materials) needs another colour F for a
// fully fogged surface (the horizon) to show C:
//
//   three.js WebGL   display = mix(encode(T3(L)), C, f)          f = 1 → C, whatever T3 is
//   engine (HDR)     display = encode(clamp(T(E · mix(L, F, f))))
//   recipe           F = T⁻¹(decode(C)) / E
//
// T is the engine's tone mapper and E its exposure, encode/decode the sRGB
// transfer functions (IEC 61966-2-1). Between f = 0 and f = 1 the two differ
// by the order of mixing and tone mapping; fogDifferences measures that.
// Pure (Node and tests: test/bench/quality-fog-recipe.test.ts); run it for the
// tables in bench/README.md, Fog:
//
//   node bench/quality/fog-recipe.ts [toneMappingExposure, default 0.96]
//
// three.js's tone mappers are ported from the vendored r187 sources, the line
// of each named; Zorza's come from src/render/post-tonemap.ts, the same
// functions its tests check against the shader. The ported code is three.js's
// (MIT License, Copyright © 2010-2026 three.js authors), and threeNeutral is
// Khronos's PBR Neutral reference implementation translated from GLSL into
// TypeScript (Apache License 2.0, Copyright 2024 The Khronos Group, Inc.), by
// way of three.js; full notices in THIRD_PARTY_NOTICES.md.

import { linearToSrgb, toneMapAces, toneMapAgx, toneMapNeutral, ACES_FIT, ACES_INPUT_ROWS, ACES_OUTPUT_ROWS, AGX_INSET_COLUMNS, AGX_MAX_EV, AGX_MIN_EV, AGX_OUTSET_COLUMNS, AGX_POLY } from '../../src/render/post-tonemap.ts';

export type Rgb = [number, number, number];

// ---------------------------------------------------------------------------
// Transfer functions and small linear algebra

/** sRGB decode (EOTF) of a value in [0, 1]. */
export const srgbToLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
/**
 * sRGB encode as three.js's shaders write it (colorspace_pars_fragment.glsl.js:12, sRGBTransferOETF):
 * pow 0.41666, not 1/2.4, and no clamp: WebGLRenderer mixes fog into the encoded value and the 8-bit
 * framebuffer clamps afterwards.
 */
export const threeEncode = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 0.41666) - 0.055);
export const hexToSrgb = (hex: number): Rgb => [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

type Mat3 = readonly number[]; // row-major
const mulRows = (m: Mat3, v: readonly number[]): Rgb => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
];
/** Row-major from the column-major order GLSL's mat3(vec3, vec3, vec3) is written in. */
const fromColumns = (c: readonly number[]): number[] => [c[0], c[3], c[6], c[1], c[4], c[7], c[2], c[5], c[8]];
export function invert3(m: Mat3): number[] {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

// ---------------------------------------------------------------------------
// three.js r187 tone mappers (tonemapping_pars_fragment.glsl.js; the TSL ones in
// nodes/display/ToneMappingFunctions.js are the same curves). Each takes linear
// scene colour and the renderer's toneMappingExposure, returns linear display colour.

/** LinearToneMapping, line 10: saturate(exposure · colour). */
export const threeLinear = (c: Rgb, exposure: number): Rgb => c.map((v) => clamp01(exposure * v)) as Rgb;
/** NoToneMapping: no tone mapping chunk and no exposure; the colour goes to the encode unclamped. */
export const threeNone = (c: Rgb): Rgb => [...c];

const THREE_ACES_INPUT = fromColumns([0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777]); // lines 49–53
const THREE_ACES_OUTPUT = fromColumns([1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602]); // lines 56–60
/** RRTAndODTFit, lines 35–41. */
const rrtOdtFit = (v: number): number => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.4329510) + 0.238081);
/** ACESFilmicToneMapping, lines 46–74: Stephen Hill's fit after multiplying by exposure / 0.6. */
export function threeAcesFilmic(c: Rgb, exposure: number): Rgb {
  const v = mulRows(THREE_ACES_INPUT, c.map((x) => (x * exposure) / 0.6));
  return mulRows(THREE_ACES_OUTPUT, v.map(rrtOdtFit)).map(clamp01) as Rgb;
}

/** NeutralToneMapping, lines 170–197: Khronos PBR Neutral of exposure · colour. */
export function threeNeutral(c: Rgb, exposure: number): Rgb {
  let [r, g, b] = c.map((x) => x * exposure);
  const x = Math.min(r, g, b);
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  r -= offset; g -= offset; b -= offset;
  const peak = Math.max(r, g, b);
  if (peak < 0.8 - 0.04) return [r, g, b];
  const d = 1 - (0.8 - 0.04);
  const newPeak = 1 - (d * d) / (peak + d - (0.8 - 0.04));
  r *= newPeak / peak; g *= newPeak / peak; b *= newPeak / peak;
  const k = 1 - 1 / (0.15 * (peak - newPeak) + 1);
  return [r + (newPeak - r) * k, g + (newPeak - g) * k, b + (newPeak - b) * k];
}

const REC2020_TO_SRGB = fromColumns([1.6605, -0.1246, -0.0182, -0.5876, 1.1329, -0.1006, -0.0728, -0.0083, 1.1187]); // lines 79–83
const SRGB_TO_REC2020 = fromColumns([0.6274, 0.0691, 0.0164, 0.3293, 0.9195, 0.0880, 0.0433, 0.0113, 0.8956]); // lines 85–89
const THREE_AGX_INSET = fromColumns([0.856627153315983, 0.137318972929847, 0.11189821299995, 0.0951212405381588, 0.761241990602591, 0.0767994186031903, 0.0482516061458583, 0.101439036467562, 0.811302368396859]); // lines 116–120
const THREE_AGX_OUTSET = fromColumns([1.1271005818144368, -0.1413297634984383, -0.14132976349843826, -0.11060664309660323, 1.157823702216272, -0.11060664309660294, -0.016493938717834573, -0.016493938717834257, 1.2519364065950405]); // lines 123–127
/** agxDefaultContrastApprox, lines 93–106. */
const agxContrast = (x: number): number => 15.5 * x ** 6 - 40.14 * x ** 5 + 31.96 * x ** 4 - 6.868 * x ** 3 + 0.4298 * x ** 2 + 0.1191 * x - 0.00232;
/** AgXToneMapping, lines 113–166: Filament's AgX through Rec. 2020, not the minimal fit Zorza uses. */
export function threeAgx(c: Rgb, exposure: number): Rgb {
  let v = mulRows(SRGB_TO_REC2020, c.map((x) => x * exposure));
  v = mulRows(THREE_AGX_INSET, v);
  v = v.map((x) => clamp01((Math.log2(Math.max(x, 1e-10)) - -12.47393) / (4.026069 - -12.47393))) as Rgb;
  v = mulRows(THREE_AGX_OUTSET, v.map(agxContrast));
  v = v.map((x) => Math.pow(Math.max(0, x), 2.2)) as Rgb;
  return mulRows(REC2020_TO_SRGB, v).map(clamp01) as Rgb;
}

// ---------------------------------------------------------------------------
// The engine's tone mappers (src/render/post-tonemap.ts) and their inverses

export type EngineMapper = 'neutral' | 'aces' | 'agx' | 'linear';

/** Zorza's output pass: exposure, tone mapping, clamp to [0, 1] (shaders/output.wgsl.ts), as linear display colour. */
export function engineToneMap(mapper: EngineMapper, c: Rgb, exposure: number): Rgb {
  const out = new Float64Array(3);
  const [r, g, b] = c.map((x) => Math.max(x * exposure, 0));
  if (mapper === 'aces') toneMapAces(out, r, g, b);
  else if (mapper === 'agx') toneMapAgx(out, r, g, b);
  else if (mapper === 'neutral') toneMapNeutral(out, r, g, b);
  else { out[0] = r; out[1] = g; out[2] = b; }
  return [clamp01(out[0]), clamp01(out[1]), clamp01(out[2])];
}

const ACES_IN_INV = invert3(ACES_INPUT_ROWS);
const ACES_OUT_INV = invert3(ACES_OUTPUT_ROWS);
const AGX_IN_INV = invert3(fromColumns(AGX_INSET_COLUMNS));
const AGX_OUT_INV = invert3(fromColumns(AGX_OUTSET_COLUMNS));

/** The input v ≥ 0 at which RRTAndODTFit gives u: the root of (uC − 1)v² + (uD − A)v + uE + B = 0. */
function acesFitInverse(u: number): number {
  const [A, B, C, D, E] = ACES_FIT;
  const a = u * C - 1, b = u * D - A, c = u * E + B;
  if (Math.abs(a) < 1e-12) return -c / b;
  const disc = b * b - 4 * a * c;
  return (-b - Math.sqrt(Math.max(disc, 0))) / (2 * a);
}
/** The lowest and highest value RRTAndODTFit reaches on v ≥ 0 (its value at 0 and its limit). */
const ACES_FIT_RANGE = [-ACES_FIT[1] / ACES_FIT[4], 1 / ACES_FIT[2]];

/** Bisection on a function increasing over [lo, hi]. */
function solveIncreasing(fn: (x: number) => number, target: number, lo: number, hi: number): number {
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (fn(mid) < target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
const agxCurve = (x: number): number => AGX_POLY.reduce((p, c) => p * x + c, 0);

export interface Recipe {
  /** Linear scene colour to give the engine as fog colour (already divided by the exposure), each channel ≥ 0. */
  color: Rgb;
  /** The tone mapper has an input that gives decode(C) exactly, with every channel ≥ 0 (a scene colour target is unsigned). */
  exact: boolean;
  /** Why not, when not. */
  why?: string;
  /** What the engine then shows at full fog, as sRGB 0–255, and its largest distance from C there. */
  shown: Rgb;
  error: number;
}

/**
 * The fog colour an HDR-mixing engine needs so that a fully fogged surface shows the display colour
 * `srgb` (each channel 0–1, as a hex fog colour of WebGLRenderer). Where a channel of the inverse
 * is negative, which an unsigned scene colour cannot hold, it is set to 0 and the error says what
 * that costs. A display value of exactly 0 or 1 is reached by many inputs; the smallest is taken.
 */
export function fogRecipe(mapper: EngineMapper, srgb: Rgb, exposure: number): Recipe {
  const y = srgb.map(srgbToLinear) as Rgb;
  let x: Rgb;
  let why: string | undefined;
  if (mapper === 'linear') x = [...y];
  else if (mapper === 'aces') {
    const u = mulRows(ACES_OUT_INV, y);
    const [lo, hi] = ACES_FIT_RANGE;
    if (u.some((v) => v < lo || v >= hi)) why = 'outside the range of the ACES fit';
    x = mulRows(ACES_IN_INV, u.map((v) => acesFitInverse(Math.min(Math.max(v, lo), hi - 1e-9))));
  } else if (mapper === 'agx') {
    // Zorza's AgX: pow(clamp(outset · curve(inset · x)), 2.2); the curve per channel on [0, 1], increasing there.
    const z = mulRows(AGX_OUT_INV, y.map((v) => Math.pow(v, 1 / 2.2)));
    const lo = agxCurve(0), hi = agxCurve(1);
    if (z.some((v) => v < lo || v > hi)) why = 'outside the range of the AgX curve';
    const v = z.map((t) => solveIncreasing(agxCurve, Math.min(Math.max(t, lo), hi), 0, 1));
    x = mulRows(AGX_IN_INV, v.map((t) => Math.pow(2, AGX_MIN_EV + t * (AGX_MAX_EV - AGX_MIN_EV))));
  } else {
    x = neutralInverse(y);
    if (x.some((v) => !Number.isFinite(v))) {
      // Out of reach: a channel at 1, or one below the desaturation the peak forces. A reachable
      // stand-in: channels capped at display 254 and those below the floor raised to it.
      why = 'out of the Neutral curve\'s reach (its peak stays below 1 and desaturates towards white as it nears 1)';
      x = neutralInverse(y.map((v) => Math.min(v, srgbToLinear(254 / 255))) as Rgb, true);
    }
  }
  if (x.some((v) => v < -1e-9)) why ??= 'needs a negative scene colour, which an unsigned target cannot hold';
  const color = x.map((v) => Math.max(v, 0) / exposure) as Rgb;
  const shown = engineToneMap(mapper, color, exposure).map((v) => linearToSrgb(v) * 255) as Rgb;
  const error = Math.max(...shown.map((v, k) => Math.abs(v - srgb[k] * 255)));
  if (!why && error > 0.01) why = `round trip misses by ${error.toFixed(3)} of 255`;
  return { color, exact: !why, ...(why ? { why } : {}), shown, error };
}

/**
 * Khronos PBR Neutral inverted: the peak's compression and desaturation undone from the output's
 * largest channel, then the toe's offset from its smallest. A colour whose smallest channel lies
 * below the desaturation that its peak forces has no input (NaN), unless `nearest`, which raises
 * such channels to that floor.
 */
export function neutralInverse(y: Rgb, nearest = false): Rgb {
  const start = 0.8 - 0.04, d = 1 - start;
  const top = Math.max(...y);
  let c: Rgb;
  if (top < start) c = [...y];
  else {
    if (top >= 1) return [NaN, NaN, NaN];
    const peak = (d * d) / (1 - top) - d + start; // newPeak = top
    const k = 1 - 1 / (0.15 * (peak - top) + 1);
    // y = mix(c · top / peak, top, k)  →  c = (y − k · top) / (1 − k) · peak / top
    c = y.map((v) => ((v - k * top) / (1 - k)) * (peak / top)) as Rgb;
    if (c.some((v) => v < -1e-9)) {
      if (!nearest) return [NaN, NaN, NaN];
      c = c.map((v) => Math.max(v, 0)) as Rgb;
    }
  }
  // The offset: m = x − offset(x) for the input's smallest channel x; x − 6.25x² below 0.08, 0.04 above.
  const m = Math.min(...c);
  const x = m < 0.04 ? Math.sqrt(Math.max(m, 0) / 6.25) : m + 0.04;
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  return c.map((v) => v + offset) as Rgb;
}

// ---------------------------------------------------------------------------
// Mid-distance differences

/** Display value (0–255 per channel) WebGLRenderer writes: fog mixed into the encoded colour, then the 8-bit clamp. */
export const webglFogged = (t3: (c: Rgb) => Rgb, lit: Rgb, srgb: Rgb, f: number): Rgb =>
  t3(lit).map((v, k) => clamp01(threeEncode(v) * (1 - f) + srgb[k] * f) * 255) as Rgb;
/** Display value (0–255) an engine writes that mixes `fog` (linear) into the scene colour before exposure and tone mapping. */
export const engineFogged = (mapper: EngineMapper, exposure: number, lit: Rgb, fog: Rgb, f: number): Rgb =>
  engineToneMap(mapper, lit.map((v, k) => v * (1 - f) + fog[k] * f) as Rgb, exposure).map((v) => linearToSrgb(v) * 255) as Rgb;

/** Lit scene colours for the tables: dark, mid and light surfaces, saturated ones, and highlights and emissive above 1. */
export const LIT: readonly { name: string; c: Rgb }[] = [
  { name: 'black', c: [0, 0, 0] },
  { name: 'dark grey 0.02', c: [0.02, 0.02, 0.02] },
  { name: 'mid grey 0.18', c: [0.18, 0.18, 0.18] },
  { name: 'light grey 0.6', c: [0.6, 0.6, 0.6] },
  { name: 'white 1', c: [1, 1, 1] },
  { name: 'red 0.5,0.05,0.02', c: [0.5, 0.05, 0.02] },
  { name: 'green 0.05,0.4,0.05', c: [0.05, 0.4, 0.05] },
  { name: 'blue 0.02,0.05,0.5', c: [0.02, 0.05, 0.5] },
  { name: 'highlight 4', c: [4, 4, 4] },
  { name: 'warm emissive 8,3,0.5', c: [8, 3, 0.5] },
];
/** Fog factors of the tables (f = 0 and 1 are where the recipe is exact by construction). */
export const FACTORS: readonly number[] = [0.1, 0.25, 0.5, 0.75, 0.9];
/** Fog colours of the tables, as hex sRGB: generic examples. */
export const FOG_HEX: readonly number[] = [0x9fb4c8, 0x808080, 0x3a4250, 0xc8b496, 0xe0e8f0];

/** The largest per-channel difference (0–255) between WebGLRenderer's and the engine's picture of one lit colour under one fog. */
export function fogDifference(t3: (c: Rgb) => Rgb, mapper: EngineMapper, exposure: number, lit: Rgb, srgb: Rgb, fog: Rgb, f: number): number {
  const a = webglFogged(t3, lit, srgb, f), b = engineFogged(mapper, exposure, lit, fog, f);
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

/** A three.js tone mapping paired with the engine's: the main case is ACESFilmic at exposure 0.96 → ACES at 0.96 / 0.6. */
export interface Pairing { name: string; three: (c: Rgb) => Rgb; mapper: EngineMapper; exposure: number }
export const pairings = (exposure: number): Pairing[] => [
  { name: `ACESFilmic ${exposure} → aces ${+(exposure / 0.6).toFixed(6)}`, three: (c) => threeAcesFilmic(c, exposure), mapper: 'aces', exposure: exposure / 0.6 },
  { name: `Neutral ${exposure} → neutral ${exposure}`, three: (c) => threeNeutral(c, exposure), mapper: 'neutral', exposure },
  { name: `AgX ${exposure} → agx ${exposure}`, three: (c) => threeAgx(c, exposure), mapper: 'agx', exposure },
  { name: `Linear ${exposure} → linear ${exposure}`, three: (c) => threeLinear(c, exposure), mapper: 'linear', exposure },
  { name: 'None → linear 1', three: threeNone, mapper: 'linear', exposure: 1 },
];

/** Fog colours whose inverse fails for some tone mapper: white, a light saturated red, saturated primaries. */
export const HARD_HEX: readonly number[] = [0xffffff, 0xff8080, 0xff4000, 0x20ff20, 0x0040ff];

/** The tables of bench/README.md, Fog, for one three.js toneMappingExposure. */
function main(exposure: number): void {
  const hex = (h: number): string => `#${h.toString(16).padStart(6, '0')}`;
  const f2 = (v: number): string => v.toFixed(2);
  const all = pairings(exposure);
  console.log(`## Recipe colours, three.js toneMappingExposure ${exposure}\n`);
  console.log('| three.js → engine | fog C | recipe F (linear, ÷ exposure) | exact inverse | engine at f = 1 (sRGB 0–255) | miss |\n|---|---|---|---|---|---:|');
  for (const p of all) {
    for (const h of [...FOG_HEX, ...HARD_HEX]) {
      const r = fogRecipe(p.mapper, hexToSrgb(h), p.exposure);
      console.log(`| ${p.name} | ${hex(h)} | ${r.color.map((v) => v.toPrecision(4)).join(', ')} | ${r.exact ? 'yes' : `no: ${r.why}`} | ${r.shown.map((v) => v.toFixed(1)).join(', ')} | ${f2(r.error)} |`);
    }
  }
  console.log('\n## Largest display difference (0–255 per channel), WebGLRenderer\'s display-space mix against an HDR mix with the recipe colour, over the lit colours (LIT)\n');
  console.log(`| three.js → engine | fog C | ${FACTORS.map((f) => `f ${f}`).join(' | ')} | where |\n|---|---|${FACTORS.map(() => '---:|').join('')}---|`);
  for (const p of all) {
    for (const h of FOG_HEX) {
      const srgb = hexToSrgb(h), fog = fogRecipe(p.mapper, srgb, p.exposure).color;
      let worst = 0, at = '';
      const cells = FACTORS.map((f) => {
        let m = 0;
        for (const l of LIT) {
          const d = fogDifference(p.three, p.mapper, p.exposure, l.c, srgb, fog, f);
          if (d > m) m = d;
          if (d > worst) { worst = d; at = `${l.name}, f ${f}`; }
        }
        return f2(m);
      });
      console.log(`| ${p.name} | ${hex(h)} | ${cells.join(' | ')} | ${at} |`);
    }
  }
  const first = all[0];
  console.log(`\n## ${first.name}: largest difference per lit colour, over the fog colours (FOG_HEX)\n`);
  console.log(`| lit colour (linear) | ${FACTORS.map((f) => `f ${f}`).join(' | ')} |\n|---|${FACTORS.map(() => '---:|').join('')}`);
  for (const l of LIT) {
    const cells = FACTORS.map((f) => f2(Math.max(...FOG_HEX.map((h) => {
      const srgb = hexToSrgb(h);
      return fogDifference(first.three, first.mapper, first.exposure, l.c, srgb, fogRecipe(first.mapper, srgb, first.exposure).color, f);
    }))));
    console.log(`| ${l.name} | ${cells.join(' | ')} |`);
  }
  console.log('\n## Unfogged (f = 0): largest difference over the lit colours\n');
  for (const p of all) console.log(`- ${p.name}: ${f2(Math.max(...LIT.map((l) => fogDifference(p.three, p.mapper, p.exposure, l.c, [0, 0, 0], [0, 0, 0], 0))))}`);
}

if (import.meta.main) main(Number(process.argv[2] ?? 0.96));
