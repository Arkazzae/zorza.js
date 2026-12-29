// Auto exposure over the bloom chain, as the shaders compute it (shaders/bloom.wgsl.ts and downsample13.wgsl.ts,
// shaders/post-exposure.wgsl.ts, and their GLSL in shaders/gl/bloom.glsl.ts), written once more on the CPU so tests
// can check what the meter reads: an opaque frame, and a transparent canvas's, whose chain carries the scene's
// coverage in alpha and whose meter weighs each texel's straight luminance by it.
//
// The chain: the first downsample reads the scene's rendered sub-rectangle through the scene uv scale and clamp,
// with a Karis average of its five 2 × 2 boxes; each next level halves the one before with the same 13 taps, plain.
// A transparent canvas's downsamples also carry coverage, with the boxes' plain weights (no Karis). The meter samples
// the smallest level on a 16 × 16 grid, centre-weighted, averaging log2 luminance clamped to [1e-5, 6e4]; the
// transparent meter averages log2(l / a) weighted by a over the texels with a > 0, and holds the adapted value when
// nothing is covered. Adaptation then moves the adapted value toward the metered one at the brighter or darker rate.
//
// Images are RGBA floats, rows top to bottom, sampled bilinearly with the edge clamped (a linear, clamping sampler).

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array;
}

const luma = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Bilinear RGBA at uv (0…1, y down), the edges clamped, into out[0..4). */
function sample(img: RgbaImage, u: number, v: number, out: number[]): void {
  const fx = u * img.width - 0.5, fy = v * img.height - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  out[0] = out[1] = out[2] = out[3] = 0;
  for (let k = 0; k < 4; k++) {
    const dx = k & 1, dy = k >> 1, w = (dx ? tx : 1 - tx) * (dy ? ty : 1 - ty);
    const x = Math.min(Math.max(x0 + dx, 0), img.width - 1), y = Math.min(Math.max(y0 + dy, 0), img.height - 1), o = (y * img.width + x) * 4;
    for (let c = 0; c < 4; c++) out[c] += img.data[o + c] * w;
  }
}

const TAPS: readonly [number, number][] = [
  [-2, -2], [0, -2], [2, -2], [-2, 0], [0, 0], [2, 0], [-2, 2], [0, 2], [2, 2], [-1, -1], [1, -1], [-1, 1], [1, 1],
];

/**
 * down13 at uv with tap spacing (ou, ov), uv clamped to (mu, mv) before sampling: RGB (Karis-averaged when `karis`) and,
 * for a transparent chain, alpha with the boxes' plain weights.
 */
function down13(src: RgbaImage, u: number, v: number, ou: number, ov: number, mu: number, mv: number, karis: boolean): [number, number, number, number] {
  const t: number[][] = TAPS.map(([dx, dy]) => { const s = [0, 0, 0, 0]; sample(src, Math.min(u + dx * ou, mu), Math.min(v + dy * ov, mv), s); return s; });
  const [a, b, c, d, e, f, g, h, i, j, k, l, m] = t;
  const box = (p: number[], q: number[], r: number[], s: number[]): number[] => [0, 1, 2, 3].map((n) => (p[n] + q[n] + r[n] + s[n]) * 0.25);
  const b0 = box(j, k, l, m), b1 = box(a, b, d, e), b2 = box(b, c, e, f), b3 = box(d, e, g, h), b4 = box(e, f, h, i);
  const boxes = [b0, b1, b2, b3, b4], base = [0.5, 0.125, 0.125, 0.125, 0.125];
  // Alpha: the plain weights, whatever the colour does.
  const alpha = boxes.reduce((s, bx, n) => s + bx[3] * base[n], 0);
  const w = karis ? boxes.map((bx, n) => base[n] / (1 + luma(bx[0], bx[1], bx[2]))) : base;
  const ws = w.reduce((s, x) => s + x, 0);
  const rgb = [0, 1, 2].map((ch) => boxes.reduce((s, bx, n) => s + bx[ch] * w[n], 0) / ws);
  return [rgb[0], rgb[1], rgb[2], alpha];
}

/**
 * Bloom level 0 from the scene (rendered `renderWidth` × `renderHeight` at the top left of the image), `width` ×
 * `height` texels: bloom.wgsl.ts fs_bloom_first, its Post uniform as post-settings.ts writes it. Non-finite or negative
 * colour becomes 0, colour is capped at 65000; alpha is 1, or the coverage for a transparent chain.
 */
export function bloomFirstLevel(scene: RgbaImage, renderWidth: number, renderHeight: number, width: number, height: number, transparent: boolean): RgbaImage {
  const su = renderWidth / scene.width, sv = renderHeight / scene.height;
  const mu = renderWidth === scene.width ? 1 : (renderWidth - 0.5) / scene.width, mv = renderHeight === scene.height ? 1 : (renderHeight - 0.5) / scene.height;
  const ou = Math.min(1, (0.5 * renderWidth) / width) / scene.width, ov = Math.min(1, (0.5 * renderHeight) / height) / scene.height;
  const out = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = down13(scene, ((x + 0.5) / width) * su, ((y + 0.5) / height) * sv, ou, ov, mu, mv, true);
      const o = (y * width + x) * 4;
      for (let k = 0; k < 3; k++) out[o + k] = Number.isFinite(c[k]) && c[k] >= 0 ? Math.min(c[k], 65000) : 0;
      out[o + 3] = transparent ? c[3] : 1;
    }
  }
  return { width, height, data: out };
}

/** The next level, `width` × `height`: bloom.wgsl.ts fs_bloom_down. */
export function bloomDownLevel(src: RgbaImage, width: number, height: number, transparent: boolean): RgbaImage {
  const out = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = down13(src, (x + 0.5) / width, (y + 0.5) / height, 1 / src.width, 1 / src.height, 1, 1, false);
      out.set([c[0], c[1], c[2], transparent ? c[3] : 1], (y * width + x) * 4);
    }
  }
  return { width, height, data: out };
}

/** The grid the meter samples along each axis. */
export const EXPOSURE_GRID = 16;

/**
 * The metered log2 luminance of the smallest bloom level: post-exposure.wgsl.ts (EXPOSURE_WGSL, or with `transparent`
 * EXPOSURE_TRANSPARENT_WGSL). `held`: the adapted value, which a transparent meter keeps when nothing is covered.
 */
export function meterExposure(level: RgbaImage, transparent: boolean, held: number, centerWeight = 0): number {
  let sum = 0, wsum = 0;
  const s = [0, 0, 0, 0];
  for (let y = 0; y < EXPOSURE_GRID; y++) {
    for (let x = 0; x < EXPOSURE_GRID; x++) {
      const u = (x + 0.5) / EXPOSURE_GRID, v = (y + 0.5) / EXPOSURE_GRID;
      sample(level, u, v, s);
      const l = luma(s[0], s[1], s[2]);
      const r = Math.hypot(u - 0.5, v - 0.5) * 2;
      const w = (1 + 2 * Math.min(Math.max(1 - r, 0), 1)) * (1 - centerWeight * Math.min(r, 1));
      if (!transparent) {
        sum += Math.log2(Math.min(Math.max(l, 1e-5), 6e4)) * w;
        wsum += w;
      } else if (s[3] > 0) {
        sum += Math.log2(Math.min(Math.max(l / s[3], 1e-5), 6e4)) * w * s[3];
        wsum += w * s[3];
      }
    }
  }
  return wsum > 0 ? sum / wsum : held;
}

/** The exposure state the shader keeps: adapted log2 luminance, the multiplier, 1 once initialised, the metered value. */
export interface ExposureState {
  adapted: number;
  multiplier: number;
  initialised: boolean;
  metered: number;
}

/** What the Post uniform gives the meter: key × 2^compensation, the multiplier's range, snap, the rates and dt. */
export interface ExposureParams {
  readonly key: number;
  readonly min: number;
  readonly max: number;
  readonly snap: boolean;
  readonly brighter: number;
  readonly darker: number;
  readonly dt: number;
  /** zorzajs/tone's meter: the part of a change taken back (default 1) and the middle's extra weight (default 0). */
  readonly strength?: number;
  readonly centerWeight?: number;
  /** EXPOSURE_KEY alone, without the compensation, where strength is below 1. */
  readonly grey?: number;
}

/** One frame of the meter and the adaptation, `state` updated in place. */
export function exposureFrame(level: RgbaImage, transparent: boolean, state: ExposureState, p: ExposureParams): ExposureState {
  const metered = meterExposure(level, transparent, state.adapted, p.centerWeight);
  const prev = state.adapted;
  const snap = p.snap || !state.initialised;
  const rate = metered > prev ? p.brighter : p.darker;
  const k = 1 - Math.exp(-p.dt * rate);
  const adapted = snap ? metered : prev + (metered - prev) * k;
  state.adapted = adapted;
  const s = p.strength ?? 1;
  const used = adapted * s + Math.log2(p.grey ?? 0.18) * (1 - s);
  state.multiplier = Math.min(Math.max(p.key / 2 ** used, p.min), p.max);
  state.initialised = true;
  state.metered = metered;
  return state;
}
