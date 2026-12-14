// ETC2 and EAC compression for the GPU-native texture variants of a pack on devices without BC (phones): RGB ETC2 for
// colour, RGBA ETC2 for colour with alpha, RG11 EAC for the two channels of a normal map. Offline, in the packer; the
// device decodes the blocks when it samples them. The sRGB formats take the same blocks as the linear ones.
//
// Each format stores 4 × 4 texel blocks, rows of blocks top to bottom: RGB ETC2 in 8 bytes, RGBA ETC2 in 16 (an EAC
// alpha block, then the RGB block), RG11 in 16 (an R11 block for red, then one for green). A level smaller than a block,
// or the right and bottom edge of one whose size is not a multiple of 4, fills the missing texels by repeating the
// texels the block does hold, as src/pack/bc.ts does; the device reads only the texels inside the level.
//
// RGB ETC2. Each block is fitted in all five modes and the one with the smallest error is kept:
//   - individual and differential: two halves (2 × 4 side by side, or 4 × 2 on top of each other), each a base colour
//     (4 bits per channel, or 5 with the second half a small difference from the first) plus one of four modifiers of
//     one of eight tables, the same modifier added to R, G and B. For each half, precision and table, the base and the
//     texels' modifiers are fitted together: with the modifier added to every channel, a texel's error splits into a
//     part across the grey axis that only the base changes and one along it, so for a base whose mean is β each texel
//     takes the modifier nearest its own mean minus β. Sweeping β over the points where a texel changes modifier visits
//     every assignment that can be optimal (at most 25), and for each the best base is the per-channel code nearest the
//     texels' mean minus the modifiers' mean: the optimum without clamping, found exactly. Where a paint would leave
//     0..255, clamping is counted instead (a clamped paint does not move with the base: dark and bright blocks often
//     want a large modifier that saturates), and a base whose texels take a clamped paint is then moved a code at a
//     time while that helps. Tables are fitted in the order of a cheap lower bound of their error, skipping those that
//     cannot come near the best. A differential pair whose bases are too far apart is refitted with each half's codes
//     kept within the other's reach, from half 1 at its own best, halfway to half 2's, and at half 2's reach.
//   - T and H: two 4-bit colours and a distance d. T paints the first colour and the second with −d, 0 and +d; H both
//     colours with ±d. Texels are split in two at a point along the block's principal axis across the grey axis or
//     along its principal axis; each mode fits the best split by two rankings (the error no distance can remove, plus a
//     quarter of the spread along the grey axis, or plus what two levels along it leave), each group under its own
//     modifiers as above, scores the three best distances exactly, then refits the split its texels chose. A grey
//     block (no spread across the grey axis to split along) also tries every pair of grey colours at every distance:
//     H can make two nearby levels from two far colours (7 · 17 + 41 = 160 and 12 · 17 − 41 = 163).
//   - planar: three 6-7-6 bit colours at (0, 0), (4, 0) and (0, 4), interpolated: per channel, a least-squares plane,
//     quantised, then a search of the codes one step either side until none is better.
// A block of one colour takes the nearest colour any mode can make (a table of every modifier and code per channel
// value), or planar's, whose rounding can place some texels between its codes, if that is nearer.
//
// EAC (RGBA's alpha and each channel of RG11): a base, one of 16 tables of eight modifiers and a multiplier. For each
// table, from the multiplier whose modifiers span the block's range, rounded, larger ones while they help, and smaller
// ones too where it rounded up (from just below it up, while one of the last three helped, when the range reaches 0 or
// the top, where clamping lets a wider palette keep its inner values); each from a base at the middle of the range, its
// least-squares refit and a descent one base at a time. The eight best (those within half as much again as the best)
// are widened to the bases four either side, and searched again from the middle of the inner values where the range
// reaches an end. A palette's error is read from a table per value (several bases in one pass); R11 stops once its
// error is under one unit a value. Alpha is 8-bit, base + modifier · multiplier, and never written with multiplier 0
// (the specification forbids it); a block of one alpha keeps it exactly, so an opaque texture stays opaque. R11 is
// 11-bit, base · 8 + 4 + modifier · multiplier · 8, and multiplier 0 adds the modifier unscaled, which reaches every
// 11-bit value: a block of one value is exact to 1 / 2047.
//
// Every candidate is scored with the exact decoded texels (clamping included) and the error is the squared difference
// of the stored values, as in bc.ts: an sRGB texture is matched in its own encoding, as the device stores it; R11 is
// matched against v · 2047 / 255. Only exactly rounded arithmetic (+, −, ×, /) and comparisons decide anything, no
// square root or transcendental function, so the bytes are the same on every engine.
//
// Reference: the ETC2 chapter of the Khronos Data Format Specification 1.3 (RGB ETC2, RGBA ETC2, R11 and RG11 EAC).

import { fail } from '../core/assert.ts';

/** The individual and differential modes' intensity tables: the small and the large modifier of each. */
const INTENSITY: readonly (readonly [number, number])[] = [[2, 8], [5, 17], [9, 29], [13, 42], [18, 60], [24, 80], [33, 106], [47, 183]];
/** The T and H modes' distances. */
const DISTANCE = [3, 6, 11, 16, 23, 32, 41, 64];
/** EAC modifier tables, by index 0 to 7. */
const EAC_TABLES: readonly (readonly number[])[] = [
  [-3, -6, -9, -15, 2, 5, 8, 14], [-3, -7, -10, -13, 2, 6, 9, 12], [-2, -5, -8, -13, 1, 4, 7, 12],
  [-2, -4, -6, -13, 1, 3, 5, 12], [-3, -6, -8, -12, 2, 5, 7, 11], [-3, -7, -9, -11, 2, 6, 8, 10],
  [-4, -7, -8, -11, 3, 6, 7, 10], [-3, -5, -8, -11, 2, 4, 7, 10], [-2, -6, -8, -10, 1, 5, 7, 9],
  [-2, -5, -8, -10, 1, 4, 7, 9], [-2, -4, -8, -10, 1, 3, 7, 9], [-2, -5, -7, -10, 1, 4, 6, 9],
  [-3, -4, -7, -10, 2, 3, 6, 9], [-1, -2, -3, -10, 0, 1, 2, 9], [-4, -6, -8, -9, 3, 5, 7, 8],
  [-3, -5, -7, -9, 2, 4, 6, 8],
];

/** For n = 4 to 7: the 8-bit value of each n-bit code (its top bits repeated below it). */
const EXT: Int32Array[] = [];
for (let bits = 4; bits <= 7; bits++) {
  EXT[bits] = new Int32Array(1 << bits);
  for (let q = 0; q < 1 << bits; q++) EXT[bits][q] = (q << (8 - bits)) | (q >> (2 * bits - 8));
}
const EXT4 = EXT[4];

/** Texels (y · 4 + x) of the four halves of a block: left, right (flip 0); top, bottom (flip 1). */
const HALF: readonly (readonly number[])[] = [
  [0, 1, 4, 5, 8, 9, 12, 13], [2, 3, 6, 7, 10, 11, 14, 15], [0, 1, 2, 3, 4, 5, 6, 7], [8, 9, 10, 11, 12, 13, 14, 15],
];

const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

// Scratch for one block (no allocation per block).
const px = new Int32Array(64);

/** RGB ETC2 blocks of an RGBA8 image (4 bytes per texel, rows top to bottom; alpha is not read). */
export function encodeEtc2Rgb(rgba: Uint8Array, width: number, height: number): Uint8Array {
  checkImage(rgba, width, height, 'encodeEtc2Rgb');
  const bw = Math.ceil(width / 4), bh = Math.ceil(height / 4);
  const out = new Uint8Array(bw * bh * 8);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      gather(rgba, width, height, bx, by);
      encodeRgbBlock(out, (by * bw + bx) * 8);
    }
  }
  return out;
}

/** RGBA ETC2 blocks of an RGBA8 image: per block, the EAC alpha block, then the RGB block. */
export function encodeEtc2Rgba(rgba: Uint8Array, width: number, height: number): Uint8Array {
  checkImage(rgba, width, height, 'encodeEtc2Rgba');
  const bw = Math.ceil(width / 4), bh = Math.ceil(height / 4);
  const out = new Uint8Array(bw * bh * 16);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      gather(rgba, width, height, bx, by);
      const o = (by * bw + bx) * 16;
      encodeEacBlock(out, o, 3, false);
      encodeRgbBlock(out, o + 8);
    }
  }
  return out;
}

/** RG11 EAC blocks of the R and G channels of an RGBA8 image (B and A are not read): red's R11 block, then green's. */
export function encodeEacRg11(rgba: Uint8Array, width: number, height: number): Uint8Array {
  checkImage(rgba, width, height, 'encodeEacRg11');
  const bw = Math.ceil(width / 4), bh = Math.ceil(height / 4);
  const out = new Uint8Array(bw * bh * 16);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      gather(rgba, width, height, bx, by);
      const o = (by * bw + bx) * 16;
      encodeEacBlock(out, o, 0, true);
      encodeEacBlock(out, o + 8, 1, true);
    }
  }
  return out;
}

function checkImage(rgba: Uint8Array, width: number, height: number, name: string): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    fail(`${name}: size ${width} × ${height} is not a positive whole number of texels`);
  }
  if (rgba.length !== width * height * 4) {
    fail(`${name}: expected ${width * height * 4} bytes (4 per texel of ${width} × ${height}), got ${rgba.length}`);
  }
}

/** The 16 texels of block (bx, by) into px, the block's own texels repeated past the image's edge. */
function gather(rgba: Uint8Array, width: number, height: number, bx: number, by: number): void {
  const w = Math.min(4, width - bx * 4), h = Math.min(4, height - by * 4);
  for (let y = 0; y < 4; y++) {
    const sy = by * 4 + (y % h);
    for (let x = 0; x < 4; x++) {
      const s = (sy * width + bx * 4 + (x % w)) * 4, d = (y * 4 + x) * 4;
      px[d] = rgba[s]; px[d + 1] = rgba[s + 1]; px[d + 2] = rgba[s + 2]; px[d + 3] = rgba[s + 3];
    }
  }
}

// ---------------------------------------------------------------------------
// RGB ETC2: the best block so far

let bestErr = Infinity, bestHi = 0, bestLo = 0;
/** Selectors (2-bit indices) of the candidate last scored, by texel y · 4 + x. */
const sel = new Uint8Array(16);

function consider(err: number, hi: number, lo: number): void {
  if (err < bestErr) { bestErr = err; bestHi = hi >>> 0; bestLo = lo >>> 0; }
}

/** Bits 31..0 of a block from `sel`: texel (x, y) is pixel 4x + y, its high bit at 16 + that, its low bit at that. */
function selectorBits(): number {
  let lo = 0;
  for (let t = 0; t < 16; t++) {
    const i = (t & 3) * 4 + (t >> 2), s = sel[t];
    lo |= ((s >> 1) << (16 + i)) | ((s & 1) << i);
  }
  return lo >>> 0;
}

function encodeRgbBlock(out: Uint8Array, o: number): void {
  bestErr = Infinity;
  let flat = true;
  for (let i = 1; i < 16 && flat; i++) flat = px[i * 4] === px[0] && px[i * 4 + 1] === px[1] && px[i * 4 + 2] === px[2];
  if (flat) flatBlock();
  else {
    etc1Modes();
    if (bestErr > 0) planarMode();
    if (bestErr > 0) tAndHModes();
  }
  out[o] = bestHi >>> 24; out[o + 1] = (bestHi >>> 16) & 255; out[o + 2] = (bestHi >>> 8) & 255; out[o + 3] = bestHi & 255;
  out[o + 4] = bestLo >>> 24; out[o + 5] = (bestLo >>> 16) & 255; out[o + 6] = (bestLo >>> 8) & 255; out[o + 7] = bestLo & 255;
}

// ---------------------------------------------------------------------------
// Fitting one base colour to a group of texels under a set of modifiers added to every channel

/**
 * The group: its size, mean colour, mean of its texels' channel means, squared spread, the lowest and highest channel
 * of its mean; its texels' channel means sorted (gSorted, with prefix sums), and per channel the prefix sums of the
 * texels' values and their squares in that order (gCp, gCp2: 17 per channel).
 */
let gN = 0, gU = 0, gV = 0, gLow = 0, gHigh = 0;
const gMean = new Float64Array(3), gSorted = new Float64Array(16), gPrefix = new Float64Array(17), gOrder = new Int32Array(16);
const gCp = new Float64Array(51), gCp2 = new Float64Array(51);
/** The codes fitGroup found, and the range of codes it may use per channel when `windowed`. */
const fitCode = new Int32Array(3), winLo = new Int32Array(3), winHi = new Int32Array(3), tryCode = new Int32Array(3);
let windowed = false;
const kk = new Int32Array(3), mids = new Float64Array(3);

function loadGroup(texels: ArrayLike<number>, n: number): void {
  gN = n;
  let sr = 0, sg = 0, sb = 0;
  for (let i = 0; i < n; i++) { const t = texels[i] * 4; sr += px[t]; sg += px[t + 1]; sb += px[t + 2]; }
  gMean[0] = sr / n; gMean[1] = sg / n; gMean[2] = sb / n;
  gU = (sr + sg + sb) / (3 * n);
  gLow = Math.min(gMean[0], gMean[1], gMean[2]); gHigh = Math.max(gMean[0], gMean[1], gMean[2]);
  let v = 0;
  for (let i = 0; i < n; i++) {
    const t = texels[i] * 4, dr = px[t] - gMean[0], dg = px[t + 1] - gMean[1], db = px[t + 2] - gMean[2];
    v += dr * dr + dg * dg + db * db;
    const u = (px[t] + px[t + 1] + px[t + 2]) / 3;
    let j = i;
    while (j > 0 && gSorted[j - 1] > u) { gSorted[j] = gSorted[j - 1]; gOrder[j] = gOrder[j - 1]; j--; }
    gSorted[j] = u; gOrder[j] = texels[i];
  }
  gV = v;
  gPrefix[0] = 0;
  for (let i = 0; i < n; i++) gPrefix[i + 1] = gPrefix[i] + gSorted[i];
  gCpReady = false;
}

/** Whether gCp and gCp2 hold the loaded group's (only clamping needs them). */
let gCpReady = false;

function channelSums(): void {
  if (gCpReady) return;
  const n = gN;
  for (let c = 0; c < 3; c++) {
    const o = c * 17;
    gCp[o] = 0; gCp2[o] = 0;
    for (let i = 0; i < n; i++) { const p = px[gOrder[i] * 4 + c]; gCp[o + i + 1] = gCp[o + i] + p; gCp2[o + i + 1] = gCp2[o + i] + p * p; }
  }
  gCpReady = true;
}

/** For 4 to 7 bits: the code nearest each half-unit step of 0..255 (no gap between codes has a midpoint inside one). */
const NEAREST: Int32Array[] = [];
for (let bits = 4; bits <= 7; bits++) {
  NEAREST[bits] = new Int32Array(512);
  const ext = EXT[bits];
  for (let k = 0; k < 512; k++) {
    const v = k / 2 + 0.25;
    let q = 0;
    while (q + 1 < ext.length && Math.abs(ext[q + 1] - v) < Math.abs(ext[q] - v)) q++;
    NEAREST[bits][k] = q;
  }
}

/** The `bits`-bit code (in the window for channel c when `windowed`) whose 8-bit value is nearest v. */
function nearestCode(v: number, bits: number, c: number): number {
  const q = NEAREST[bits][v < 0 ? 0 : v >= 255.5 ? 511 : (v * 2) | 0];
  return !windowed ? q : q < winLo[c] ? winLo[c] : q > winHi[c] ? winHi[c] : q;
}

/** The codes fitGroup found at its second precision, and their error. */
const fitCode2 = new Int32Array(3);
let fitErr2 = Infinity;

const clampX = new Float64Array(3);

/**
 * The base for the assignment in kk (modifier j on the sorted texels kk[j − 1] to kk[j]) with clamping counted, per
 * channel into clampX: from the base without clamping (mean − mbar), the mean over the modifiers whose paint it leaves
 * inside 0..255 (a clamped paint does not move with the base), repeated.
 */
function clampBase(mods: ArrayLike<number>, g: number, mbar: number): void {
  channelSums();
  const n = gN;
  for (let c = 0; c < 3; c++) {
    const o = c * 17;
    let x = gMean[c] - mbar;
    for (let it = 0; it < 3; it++) {
      let s = 0, cnt = 0, from = 0;
      for (let j = 0; j < g; j++) {
        const to = j < g - 1 ? kk[j] : n, v = x + mods[j];
        if (to > from && v > 0 && v < 255) { s += gCp[o + to] - gCp[o + from] - mods[j] * (to - from); cnt += to - from; }
        from = to;
      }
      if (cnt === 0 || s / cnt === x) break;
      x = s / cnt;
    }
    clampX[c] = x;
  }
}

/** clampBase's quantisation: per channel, the code nearest clampX, scored exactly, into `out`; returns the error. */
function clampCodes(mods: ArrayLike<number>, g: number, bits: number, out: Int32Array): number {
  const ext = EXT[bits], near = NEAREST[bits], n = gN;
  let total = 0;
  for (let c = 0; c < 3; c++) {
    const o = c * 17, x = clampX[c];
    let q = near[x < 0 ? 0 : x >= 255.5 ? 511 : (x * 2) | 0];
    if (windowed) q = q < winLo[c] ? winLo[c] : q > winHi[c] ? winHi[c] : q;
    const b = ext[q];
    let f = 0, from = 0;
    for (let j = 0; j < g; j++) {
      const to = j < g - 1 ? kk[j] : n;
      if (to > from) {
        const P = clamp255(b + mods[j]);
        f += (to - from) * P * P - 2 * P * (gCp[o + to] - gCp[o + from]) + (gCp2[o + to] - gCp2[o + from]);
      }
      from = to;
    }
    out[c] = q; total += f;
  }
  return total;
}

/** For the assignment in kk: each modifier's texels share one paint colour, so their spread about their mean stays. */
function spreadBound(g: number): number {
  channelSums();
  const n = gN;
  let bound = 0;
  for (let c = 0; c < 3; c++) {
    const o = c * 17;
    let from = 0;
    for (let j = 0; j < g; j++) {
      const to = j < g - 1 ? kk[j] : n;
      if (to > from) { const sum = gCp[o + to] - gCp[o + from]; bound += gCp2[o + to] - gCp2[o + from] - (sum * sum) / (to - from); }
      from = to;
    }
  }
  return bound;
}

/**
 * The base colour (in `bits`-bit codes, into fitCode) and the texels' modifiers (`mods`, ascending, g of them) that
 * minimise the loaded group's squared error without clamping; returns that error. With `bits2`, the same at a second
 * precision into fitCode2 and fitErr2. As β, the base's mean, rises, each texel steps down to a smaller modifier where
 * its own mean minus β passes the midpoint of two: every assignment between two such steps is tried with its own best
 * base, so the result is the optimum without clamping.
 */
function fitGroup(mods: ArrayLike<number>, g: number, bits: number, bits2 = 0, seeded = false): number {
  const n = gN, U = gU, V = gV, low = gLow, high = gHigh, mLow = mods[0], mHigh = mods[g - 1];
  for (let j = 0; j < g - 1; j++) mids[j] = (mods[j] + mods[j + 1]) / 2;
  // First the assignment of a base at the group's mean (β = ū), usually near the best: what it gives prunes the rest.
  // `seeded`: the caller has just fitted it, its result in fitCode/fitErr (fitCode2/fitErr2).
  if (!seeded) {
    fitErr = Infinity; fitErr2 = Infinity;
    assignAt(U, g);
    sumsOf(mods, g);
    fitState(mods, g, bits, bits2, -Infinity, Infinity, true, sums[0], sums[1], sums[2]);
  }
  let worst = bits2 !== 0 ? Math.max(fitErr, fitErr2) : fitErr;
  // Then every assignment from all texels on the largest modifier down (sums of the modifiers, modifier times channel
  // mean, and squares).
  for (let j = 0; j < g - 1; j++) kk[j] = 0;
  let s1 = mHigh * n, su = mHigh * gPrefix[n], s2 = mHigh * mHigh * n, prev = -Infinity;
  for (;;) {
    // The next β at which a texel steps down; until then, modifier j holds the sorted texels from kk[j − 1] to kk[j].
    let next = Infinity, step = -1;
    for (let j = g - 2; j >= 0; j--) {
      const k = kk[j];
      if (k < n) { const b = gSorted[k] - mids[j]; if (b < next) { next = b; step = j; } }
    }
    // fitState's first test, here: most assignments end at it.
    const mbar = s1 / n, e = V - 6 * (su - s1 * U) + 3 * (s2 - s1 * mbar), beta = U - mbar;
    const d = windowed ? 0 : beta < prev ? prev - beta : beta > next ? beta - next : 0;
    if (windowed || low - mbar + mLow < 8.5 || high - mbar + mHigh > 246.5 || e + 3 * n * d * d < worst) {
      fitState(mods, g, bits, bits2, prev, next, false, s1, su, s2);
      worst = bits2 !== 0 ? Math.max(fitErr, fitErr2) : fitErr;
    }
    if (step < 0) break;
    // Sorted texel kk[step] steps from modifier step + 1 to step.
    const u = gSorted[kk[step]], lo = mods[step], hi = mods[step + 1];
    s1 += lo - hi; su += (lo - hi) * u; s2 += lo * lo - hi * hi;
    kk[step]++;
    prev = next;
  }
  // The assignments whose base could clamp a paint, lowest bound first, while one could still beat the best, and
  // CLAMPED_SCORED at most.
  for (let scored = 0; scored < CLAMPED_SCORED; scored++) {
    let k = -1;
    for (let i = 0; i < pendingN; i++) if (k < 0 || pendingBound[i] < pendingBound[k]) k = i;
    if (k < 0 || pendingBound[k] >= (bits2 !== 0 ? Math.max(fitErr, fitErr2) : fitErr)) break;
    for (let j = 0; j < g - 1; j++) kk[j] = pendingKk[k * 3 + j];
    clampState(mods, g, bits, bits2, pendingSums[k] / n, pendingBound[k]);
    pendingN--;
    pendingBound[k] = pendingBound[pendingN];
    pendingSums[k] = pendingSums[pendingN];
    for (let j = 0; j < 3; j++) pendingKk[k * 3 + j] = pendingKk[pendingN * 3 + j];
  }
  pendingN = 0;
  return fitErr;
}

/**
 * The clamping assignments scored per fit, the lowest by their bound (measured at 6: 0.01 dB lost on a dark real tile,
 * a fifth of its time saved).
 */
const CLAMPED_SCORED = 6;
/** Assignments of the sweep whose base could clamp a paint, with their spread bound, scored after the others. */
const pendingBound = new Float64Array(64), pendingKk = new Int32Array(64 * 3), pendingSums = new Float64Array(64);
let pendingN = 0;

/** Scores the assignment in kk with clamping counted, at each precision whose best its bound could still beat. */
function clampState(mods: ArrayLike<number>, g: number, bits: number, bits2: number, mbar: number, bound: number): void {
  let based = false;
  for (let pass = 0; pass < (bits2 !== 0 ? 2 : 1); pass++) {
    const pb = pass === 0 ? bits : bits2, current = pass === 0 ? fitErr : fitErr2;
    if (bound >= current) continue;
    if (!based) { clampBase(mods, g, mbar); based = true; }
    const total = clampCodes(mods, g, pb, tryCode);
    if (total < current) {
      if (pass === 0) { fitErr = total; fitCode[0] = tryCode[0]; fitCode[1] = tryCode[1]; fitCode[2] = tryCode[2]; }
      else { fitErr2 = total; fitCode2[0] = tryCode[0]; fitCode2[1] = tryCode[1]; fitCode2[2] = tryCode[2]; }
    }
  }
}

/** sumsOf's result: the sums of the assignment in kk of the modifiers, modifier times channel mean, and squares. */
const sums = new Float64Array(3);
/** fitGroup's error at its first precision. */
let fitErr = Infinity;

/** The assignment a base of mean β gives into kk. */
function assignAt(beta: number, g: number): void {
  let to = 0;
  for (let j = 0; j < g - 1; j++) {
    while (to < gN && gSorted[to] - beta < mids[j]) to++;
    kk[j] = to;
  }
}

function sumsOf(mods: ArrayLike<number>, g: number): void {
  let s1 = 0, su = 0, s2 = 0, from = 0;
  for (let j = 0; j < g; j++) {
    const to = j < g - 1 ? kk[j] : gN, m = mods[j], c = to - from;
    s1 += m * c; su += m * (gPrefix[to] - gPrefix[from]); s2 += m * m * c;
    from = to;
  }
  sums[0] = s1; sums[1] = su; sums[2] = s2;
}

/**
 * The assignment in kk (sums of its modifiers s1, modifier times channel mean su, squares s2), which holds for bases
 * whose mean is from prev to next: its best base at each precision, kept in fitCode/fitErr (fitCode2/fitErr2) if
 * better. `any` scores it wherever its base falls.
 */
function fitState(mods: ArrayLike<number>, g: number, bits: number, bits2: number, prev: number, next: number, any: boolean, s1: number, su: number, s2: number): void {
  const n = gN, sm = s1, smu = su, sm2 = s2;
  // With the base at its best for these modifiers, (mean − mean modifier), the error is what the modifiers leave
  // (e), and n times the base's squared distance from there once quantised. The best block's base has its mean where
  // its own assignment holds, between prev and next (a window can keep it anywhere): a base whose mean is d from this
  // one's adds at least 3n·d² to e.
  const mbar = sm / n, e = gV - 6 * (smu - sm * gU) + 3 * (sm2 - sm * mbar), beta = gU - mbar;
  const d = windowed || any ? 0 : beta < prev ? prev - beta : beta > next ? beta - next : 0, lift = e + 3 * n * d * d;
  const low = gLow - mbar, high = gHigh - mbar;
  // Where the base's paint leaves 0..255 for a modifier in use, before or after quantising, clamping changes the
  // error, and the best base too: then fitted with it counted, unless what each modifier's texels spread about their
  // own mean (one paint colour each) already exceeds the best. Most assignments are far from that (quantising moves
  // a channel by 8.5 at most, unless a window holds it).
  let near = windowed || low + mods[0] < 8.5 || high + mods[g - 1] > 246.5;
  if (!near && lift >= (bits2 !== 0 ? Math.max(fitErr, fitErr2) : fitErr)) return;
  let mlo = mods[0], mhi = mods[g - 1], clamps = false;
  if (near) {
    let from = 0, used = false;
    for (let j = 0; j < g; j++) {
      const to = j < g - 1 ? kk[j] : n;
      if (to > from) { if (!used) { mlo = mods[j]; used = true; } mhi = mods[j]; }
      from = to;
    }
    clamps = low + mlo < 0 || high + mhi > 255;
    near = windowed || low + mlo < 8.5 || high + mhi > 246.5;
  }
  if (clamps) { clampLater(mods, g, bits, bits2, mbar, any); return; }
  const over = Math.max(0, -low, high - 255);
  let later = false;
  for (let pass = 0; pass < (bits2 !== 0 ? 2 : 1); pass++) {
    // The base mean moves by half the widest gap between two codes at most when quantised (plus `over`).
    const pb = pass === 0 ? bits : bits2, current = pass === 0 ? fitErr : fitErr2;
    if (lift >= current || d > (pb === 4 ? 8.5 : 4.5) + over) continue;
    const ext = EXT[pb], nearest = NEAREST[pb];
    let pen = 0, qlo = 255, qhi = 0;
    for (let c = 0; c < 3; c++) {
      const target = gMean[c] - mbar;
      let q = nearest[target < 0 ? 0 : target >= 255.5 ? 511 : (target * 2) | 0];
      if (windowed) q = q < winLo[c] ? winLo[c] : q > winHi[c] ? winHi[c] : q;
      const v = ext[q], dd = target - v;
      pen += dd * dd; tryCode[c] = q;
      if (v < qlo) qlo = v;
      if (v > qhi) qhi = v;
    }
    if (near && (qlo + mlo < 0 || qhi + mhi > 255)) { later = true; continue; }
    const total = e + n * pen;
    if (total < current) {
      if (pass === 0) { fitErr = total; fitCode[0] = tryCode[0]; fitCode[1] = tryCode[1]; fitCode[2] = tryCode[2]; }
      else { fitErr2 = total; fitCode2[0] = tryCode[0]; fitCode2[1] = tryCode[1]; fitCode2[2] = tryCode[2]; }
    }
  }
  if (later) clampLater(mods, g, bits, bits2, mbar, any);
}

/** An assignment whose base clamps a paint: scored now (`now`), or kept for after the sweep with its spread bound. */
function clampLater(mods: ArrayLike<number>, g: number, bits: number, bits2: number, mbar: number, now: boolean): void {
  const bound = spreadBound(g);
  if (bound >= (bits2 !== 0 ? Math.max(fitErr, fitErr2) : fitErr)) return;
  if (now) { clampState(mods, g, bits, bits2, mbar, bound); return; }
  pendingBound[pendingN] = bound;
  for (let j = 0; j < 3; j++) pendingKk[pendingN * 3 + j] = kk[j];
  pendingSums[pendingN] = mbar * gN;
  pendingN++;
}

// ---------------------------------------------------------------------------
// Individual and differential

/** Per half (4), precision (0: 4-bit, 1: 5-bit) and table (8): the fitted codes and the exact error. */
const halfCode = new Int32Array(4 * 2 * 8 * 3), halfErr = new Float64Array(4 * 2 * 8);
/** The best of one half refitted with its codes kept to a window: codes, table; and a differential pair's first half. */
const winCode = new Int32Array(3), anchorCode = new Int32Array(3), halfTmp = new Int32Array(3);
let winT = 0;
const pal = new Int32Array(12), etc1Mods = new Float64Array(4);
/** Whether the selectors scoreHalf chose last take a clamped paint; and per half, precision and table, the same. */
let usedClamp = false;
const halfClamped = new Uint8Array(64);

/** Exact squared error of half h with base codes `code` (at `offset`) of `bits` bits and table t; selectors into sel. */
function scoreHalf(h: number, code: ArrayLike<number>, offset: number, bits: number, t: number): number {
  const ext = EXT[bits], a = INTENSITY[t][0], b = INTENSITY[t][1];
  // Which of the four paints clamp (bit k for selector k).
  let clampedPaints = 0;
  for (let c = 0; c < 3; c++) {
    const base = ext[code[offset + c]];
    pal[c] = clamp255(base + a); pal[3 + c] = clamp255(base + b); pal[6 + c] = clamp255(base - a); pal[9 + c] = clamp255(base - b);
    if (base + a > 255) clampedPaints |= 1;
    if (base + b > 255) clampedPaints |= 2;
    if (base - a < 0) clampedPaints |= 4;
    if (base - b < 0) clampedPaints |= 8;
  }
  const texels = HALF[h];
  let err = 0, used = 0;
  for (let i = 0; i < 8; i++) {
    const t4 = texels[i] * 4, r = px[t4], g = px[t4 + 1], bl = px[t4 + 2];
    let bestK = 0, bestE = Infinity;
    for (let k = 0; k < 4; k++) {
      const dr = pal[k * 3] - r, dg = pal[k * 3 + 1] - g, db = pal[k * 3 + 2] - bl, e = dr * dr + dg * dg + db * db;
      if (e < bestE) { bestE = e; bestK = k; }
    }
    sel[texels[i]] = bestK;
    used |= 1 << bestK;
    err += bestE;
  }
  usedClamp = (used & clampedPaints) !== 0;
  return err;
}

/**
 * The exact error of half h with the codes at `offset` and table t, from the fit's error when no paint colour can
 * clamp (the fit is then exact: its error is a whole number, and its assignment is the best for its base).
 */
function halfError(h: number, code: ArrayLike<number>, offset: number, bits: number, t: number, fit: number): number {
  const ext = EXT[bits], b = INTENSITY[t][1];
  const lo = Math.min(ext[code[offset]], ext[code[offset + 1]], ext[code[offset + 2]]);
  const hi = Math.max(ext[code[offset]], ext[code[offset + 1]], ext[code[offset + 2]]);
  if (lo - b >= 0 && hi + b <= 255) { usedClamp = false; return Math.round(fit); }
  return scoreHalf(h, code, offset, bits, t);
}

/**
 * Fits half h at 4 and 5 bits, into halfCode and halfErr: every table's seed (the assignment a base at the half's mean
 * gives) ranks them, and the TABLES_FITTED best (WIDE_FITTED for a half of high contrast) are fitted in full (the
 * others' error is Infinity), each from its seed.
 * A half of little spread is ranked by flatKey instead, and fitted without a seed: its seed puts every texel on a
 * small modifier, where its best often has them all on a large one.
 */
function fitHalf(h: number): void {
  loadGroup(HALF[h], 8);
  const flat = gV <= FLAT_SPREAD;
  for (let t = 0; t < 8; t++) {
    const [a, b] = INTENSITY[t];
    etc1Mods[0] = -b; etc1Mods[1] = -a; etc1Mods[2] = a; etc1Mods[3] = b;
    for (let j = 0; j < 3; j++) mids[j] = (etc1Mods[j] + etc1Mods[j + 1]) / 2;
    fitErr = Infinity; fitErr2 = Infinity;
    if (!flat) {
      assignAt(gU, 4);
      sumsOf(etc1Mods, 4);
      fitState(etc1Mods, 4, 4, 5, -Infinity, Infinity, true, sums[0], sums[1], sums[2]);
    }
    seedErr[t] = Math.min(fitErr, fitErr2, flatKey(t));
    seedFit[t * 2] = fitErr; seedFit[t * 2 + 1] = fitErr2;
    for (let c = 0; c < 3; c++) { seedCode[t * 6 + c] = fitCode[c]; seedCode[t * 6 + 3 + c] = fitCode2[c]; }
    let j = t;
    while (j > 0 && seedErr[tableOrder[j - 1]] > seedErr[t]) { tableOrder[j] = tableOrder[j - 1]; j--; }
    tableOrder[j] = t;
  }
  const fitted = gV > WIDE_SPREAD ? WIDE_FITTED : TABLES_FITTED;
  for (let i = 0; i < 8; i++) {
    const t = tableOrder[i], k4 = h * 16 + t, k5 = k4 + 8;
    if (i >= fitted) { halfErr[k4] = Infinity; halfErr[k5] = Infinity; continue; }
    const [a, b] = INTENSITY[t];
    etc1Mods[0] = -b; etc1Mods[1] = -a; etc1Mods[2] = a; etc1Mods[3] = b;
    if (flat) { flatFit(h, t); continue; }
    fitErr = seedFit[t * 2]; fitErr2 = seedFit[t * 2 + 1];
    for (let c = 0; c < 3; c++) { fitCode[c] = seedCode[t * 6 + c]; fitCode2[c] = seedCode[t * 6 + 3 + c]; }
    const e4 = fitGroup(etc1Mods, 4, 4, 5, !flat);
    halfCode.set(fitCode, k4 * 3); halfCode.set(fitCode2, k5 * 3);
    halfErr[k4] = halfError(h, halfCode, k4 * 3, 4, t, e4);
    halfClamped[k4] = usedClamp ? 1 : 0;
    halfErr[k5] = halfError(h, halfCode, k5 * 3, 5, t, fitErr2);
    halfClamped[k5] = usedClamp ? 1 : 0;
  }
  // Each precision's tables within REFINE times its best.
  for (let p = 0; p < 2; p++) {
    const limit = halfErr[h * 16 + p * 8 + bestTable(h, p)] * REFINE;
    for (let t = 0; t < 8; t++) if (halfErr[h * 16 + p * 8 + t] <= limit) refineHalf(h, p, t);
  }
}

/**
 * Tables fitted in full per half: two, and three for a half of high contrast (squared spread about its mean above
 * WIDE_SPREAD, 64 per channel value on average), where the seed's one assignment misjudges the large tables: on the
 * BoomBox crop and a dark real tile the seed's third won 1.7% and 5.7% of halves for 14% and 11% of their error, nine
 * in ten of them above 1,370; under 1536 a third table moved no test image by more than 0.004 dB.
 */
const TABLES_FITTED = 2, WIDE_FITTED = 3, WIDE_SPREAD = 1536;
/** Each table's seed error, the tables in its order, and its seed's fit at each precision. */
const seedErr = new Float64Array(8), tableOrder = new Int32Array(8), seedFit = new Float64Array(16), seedCode = new Int32Array(48);
/**
 * A half of little spread (its squared spread about its mean at most FLAT_SPREAD, 2 per channel value on average) is
 * ranked by flatKey. Measured on the BoomBox crop: two tables so ranked gave 0.02 dB more than three by the seed;
 * ranked by the lesser of the two it gave the same, at 10% more time; a limit of 96 cost the fur crop 0.01 dB, 192
 * 0.05 dB.
 */
const FLAT_SPREAD = 48;

/**
 * For a half of little spread: table t's error with every texel on one modifier, from each channel's mean rounded
 * (the flat tables' best code per value), at either precision; Infinity for others.
 */
function flatKey(t: number): number {
  if (gV > FLAT_SPREAD) return Infinity;
  if (flatTable === null) buildFlatTables();
  const table = flatTable!, r = Math.round(gMean[0]) * 2 + 1, g = Math.round(gMean[1]) * 2 + 1, b = Math.round(gMean[2]) * 2 + 1;
  let best = Infinity;
  for (let k = 0; k < 8; k++) {
    const j = (k < 4 ? 1 + 2 * DISTANCE.length + t * 4 + k : FLAT4.length + t * 4 + k - 4) * 512;
    const e = table[j + r] + table[j + g] + table[j + b];
    if (e < best) best = e;
  }
  return best * 8 + gV;
}

/**
 * A flat half's table t at each precision, without the sweep: for each modifier, the flat tables' codes that put it
 * nearest each channel's mean (rounded), scored exactly (each texel then takes its own modifier); the best kept.
 */
function flatFit(h: number, t: number): void {
  const table = flatTable!, r = Math.round(gMean[0]) * 2, g = Math.round(gMean[1]) * 2, b = Math.round(gMean[2]) * 2;
  for (let p = 0; p < 2; p++) {
    const k = h * 16 + p * 8 + t, bits = p === 0 ? 4 : 5;
    let best = Infinity;
    for (let q = 0; q < 4; q++) {
      const j = (p === 0 ? 1 + 2 * DISTANCE.length + t * 4 + q : FLAT4.length + t * 4 + q) * 512;
      halfTmp[0] = table[j + r]; halfTmp[1] = table[j + g]; halfTmp[2] = table[j + b];
      const e = scoreHalf(h, halfTmp, 0, bits, t);
      if (e < best) { best = e; halfCode[k * 3] = halfTmp[0]; halfCode[k * 3 + 1] = halfTmp[1]; halfCode[k * 3 + 2] = halfTmp[2]; halfClamped[k] = usedClamp ? 1 : 0; }
    }
    halfErr[k] = best;
  }
}

/** How far above a half's best a table's clamping base is still refined. */
const REFINE = 2;
/** Moves of a base in refineHalf: one code along each channel, and along the grey axis. */
const MOVES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1], [1, 1, 1], [-1, -1, -1]];

/**
 * Where half h's texels take a clamped paint with its base at precision p and table t, the fit counted clamping one
 * channel at a time for one assignment of modifiers; the texels' own choices couple the channels. Steps to a
 * neighbouring base while that lowers the exact error.
 */
function refineHalf(h: number, p: number, t: number): void {
  const bits = p === 0 ? 4 : 5, max = EXT[bits].length - 1, k = h * 16 + p * 8 + t, o = k * 3;
  if (!halfClamped[k]) return;
  for (let round = 0; round < 8; round++) {
    let bestMove = -1, bestE = halfErr[k];
    for (let m = 0; m < MOVES.length; m++) {
      let ok = true;
      for (let c = 0; c < 3; c++) { const q = halfCode[o + c] + MOVES[m][c]; if (q < 0 || q > max) ok = false; halfTmp[c] = q; }
      if (!ok) continue;
      const e = scoreHalf(h, halfTmp, 0, bits, t);
      if (e < bestE) { bestE = e; bestMove = m; }
    }
    if (bestMove < 0) return;
    for (let c = 0; c < 3; c++) halfCode[o + c] += MOVES[bestMove][c];
    halfErr[k] = bestE;
  }
}

/**
 * Half h at 5 bits with its codes in winLo..winHi, over the tables that could still beat the best block (the window
 * only adds to a table's error without it, and the other half adds at least `other`): the best into winCode and winT;
 * returns its error, or Infinity when no table could.
 */
function fitHalfWithin(h: number, other: number): number {
  windowed = true;
  loadGroup(HALF[h], 8);
  let best = Infinity;
  for (let t = 0; t < 8; t++) {
    if (!(halfErr[h * 16 + 8 + t] + other < bestErr)) continue;
    const [a, b] = INTENSITY[t];
    etc1Mods[0] = -b; etc1Mods[1] = -a; etc1Mods[2] = a; etc1Mods[3] = b;
    const e = fitGroup(etc1Mods, 4, 5);
    halfTmp.set(fitCode);
    const err = halfError(h, halfTmp, 0, 5, t, e);
    if (err < best) { best = err; winCode.set(halfTmp); winT = t; }
  }
  windowed = false;
  return best;
}

function bestTable(h: number, p: number): number {
  const k = (h * 2 + p) * 8;
  let t = 0;
  for (let i = 1; i < 8; i++) if (halfErr[k + i] < halfErr[k + t]) t = i;
  return t;
}

/** Whether 5-bit codes b (at ob) lie within the differential range of a (at oa): b − a from −4 to 3 per channel. */
function differentialFits(a: ArrayLike<number>, oa: number, b: ArrayLike<number>, ob: number): boolean {
  for (let c = 0; c < 3; c++) { const d = b[ob + c] - a[oa + c]; if (d < -4 || d > 3) return false; }
  return true;
}

/** Writes the individual (p 0) or differential (p 1) block of halves 2·flip and 2·flip + 1 if its error is the least. */
function considerEtc1(p: number, flip: number, c1: ArrayLike<number>, o1: number, t1: number, c2: ArrayLike<number>, o2: number, t2: number, estimate: number): void {
  // The halves' errors as fitted can be above the exact ones (a capped fit's assignment need not be its base's best):
  // scored again exactly, with the selectors the block is written with.
  if (estimate === Infinity) return;
  const bits = p === 0 ? 4 : 5;
  const err = scoreHalf(flip * 2, c1, o1, bits, t1) + scoreHalf(flip * 2 + 1, c2, o2, bits, t2);
  if (err >= bestErr) return;
  let hi: number;
  if (p === 0) {
    hi = (c1[o1] << 28) | (c2[o2] << 24) | (c1[o1 + 1] << 20) | (c2[o2 + 1] << 16) | (c1[o1 + 2] << 12) | (c2[o2 + 2] << 8);
  } else {
    hi = (c1[o1] << 27) | (((c2[o2] - c1[o1]) & 7) << 24) | (c1[o1 + 1] << 19) | (((c2[o2 + 1] - c1[o1 + 1]) & 7) << 16) |
      (c1[o1 + 2] << 11) | (((c2[o2 + 2] - c1[o1 + 2]) & 7) << 8) | 2;
  }
  consider(err, hi | (t1 << 5) | (t2 << 2) | flip, selectorBits());
}

function etc1Modes(): void {
  windowed = false;
  for (let h = 0; h < 4; h++) fitHalf(h);
  for (let flip = 0; flip < 2; flip++) {
    const h1 = flip * 2, h2 = h1 + 1;
    // Individual: each half on its own.
    const i1 = bestTable(h1, 0), i2 = bestTable(h2, 0), k1 = (h1 * 2) * 8, k2 = (h2 * 2) * 8;
    considerEtc1(0, flip, halfCode, (k1 + i1) * 3, i1, halfCode, (k2 + i2) * 3, i2, halfErr[k1 + i1] + halfErr[k2 + i2]);
    // Differential: the halves' best bases if they are near enough; else the best pair of tables whose bases are, and
    // the refits below.
    const d1 = bestTable(h1, 1), d2 = bestTable(h2, 1), m1 = (h1 * 2 + 1) * 8, m2 = (h2 * 2 + 1) * 8;
    if (differentialFits(halfCode, (m1 + d1) * 3, halfCode, (m2 + d2) * 3)) {
      considerEtc1(1, flip, halfCode, (m1 + d1) * 3, d1, halfCode, (m2 + d2) * 3, d2, halfErr[m1 + d1] + halfErr[m2 + d2]);
      continue;
    }
    for (let a = 0; a < 8; a++) {
      for (let b = 0; b < 8; b++) {
        const e = halfErr[m1 + a] + halfErr[m2 + b];
        if (e < bestErr && differentialFits(halfCode, (m1 + a) * 3, halfCode, (m2 + b) * 3)) {
          considerEtc1(1, flip, halfCode, (m1 + a) * 3, a, halfCode, (m2 + b) * 3, b, e);
        }
      }
    }
    // Half 1 near the point λ of the way from its own best base to half 2's (at 1, within reach of half 2's best),
    // then half 2 within reach of where half 1 went: the best pair often lies between the two.
    const b1 = (m1 + d1) * 3, b2 = (m2 + d2) * 3, e1 = halfErr[m1 + d1], e2 = halfErr[m2 + d2];
    for (let step = 0; step <= 4; step += 2) {
      let a1 = e1, t1 = d1;
      if (step === 0) anchorCode.set(halfCode.subarray(b1, b1 + 3));
      else {
        for (let c = 0; c < 3; c++) {
          const from = halfCode[b1 + c], to = halfCode[b2 + c], mid = Math.round(from + ((to - from) * step) / 4);
          winLo[c] = Math.max(0, step === 4 ? to - 3 : mid - 2); winHi[c] = Math.min(31, step === 4 ? to + 4 : mid + 2);
        }
        a1 = fitHalfWithin(h1, e2);
        if (a1 === Infinity) continue;
        anchorCode.set(winCode); t1 = winT;
      }
      for (let c = 0; c < 3; c++) { winLo[c] = Math.max(0, anchorCode[c] - 4); winHi[c] = Math.min(31, anchorCode[c] + 3); }
      const a2 = fitHalfWithin(h2, a1);
      if (a2 < Infinity) considerEtc1(1, flip, anchorCode, 0, t1, winCode, 0, winT, a1 + a2);
    }
  }
}

// ---------------------------------------------------------------------------
// Planar

/** Least-squares weights: O, H and V of a channel are these 16 weights (by texel y · 4 + x) times its values. */
const PLANE = new Float64Array(48);
{
  // Texel (x, y) is O + x (H − O) / 4 + y (V − O) / 4: the basis 1 − (x + y) / 4, x / 4, y / 4.
  const f = (t: number, k: number): number => { const x = t & 3, y = t >> 2; return k === 0 ? 1 - (x + y) / 4 : k === 1 ? x / 4 : y / 4; };
  const m = new Float64Array(9);
  for (let t = 0; t < 16; t++) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i * 3 + j] += f(t, i) * f(t, j);
  const det = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
  const inv = [
    m[4] * m[8] - m[5] * m[7], m[2] * m[7] - m[1] * m[8], m[1] * m[5] - m[2] * m[4],
    m[5] * m[6] - m[3] * m[8], m[0] * m[8] - m[2] * m[6], m[2] * m[3] - m[0] * m[5],
    m[3] * m[7] - m[4] * m[6], m[1] * m[6] - m[0] * m[7], m[0] * m[4] - m[1] * m[3],
  ];
  for (let k = 0; k < 3; k++) for (let t = 0; t < 16; t++) PLANE[k * 16 + t] = (inv[k * 3] * f(t, 0) + inv[k * 3 + 1] * f(t, 1) + inv[k * 3 + 2] * f(t, 2)) / det;
}

/** Channel c's squared error for planar codes o, h, v of `bits` bits. */
function planeError(c: number, bits: number, o: number, h: number, v: number): number {
  const ext = EXT[bits], O = ext[o], dh = ext[h] - O, dv = ext[v] - O;
  let err = 0;
  for (let t = 0; t < 16; t++) {
    const d = clamp255(((t & 3) * dh + (t >> 2) * dv + 4 * O + 2) >> 2) - px[t * 4 + c];
    err += d * d;
  }
  return err;
}

const planeCode = new Int32Array(9);

/** The best planar codes of channel c into planeCode[3c..3c + 2]; returns its squared error. */
function fitPlane(c: number): number {
  const bits = c === 1 ? 7 : 6, max = (1 << bits) - 1;
  let o = 0, h = 0, v = 0;
  for (let k = 0; k < 3; k++) {
    let s = 0;
    for (let t = 0; t < 16; t++) s += PLANE[k * 16 + t] * px[t * 4 + c];
    const q = nearestCode(clamp255(s), bits, c);
    if (k === 0) o = q; else if (k === 1) h = q; else v = q;
  }
  let err = planeError(c, bits, o, h, v);
  for (let round = 0; round < 8 && err > 0; round++) {
    let bo = o, bh = h, bv = v;
    for (let a = Math.max(0, o - 1); a <= Math.min(max, o + 1); a++) {
      for (let b = Math.max(0, h - 1); b <= Math.min(max, h + 1); b++) {
        for (let d = Math.max(0, v - 1); d <= Math.min(max, v + 1); d++) {
          const e = planeError(c, bits, a, b, d);
          if (e < err) { err = e; bo = a; bh = b; bv = d; }
        }
      }
    }
    if (bo === o && bh === h && bv === v) break;
    o = bo; h = bh; v = bv;
  }
  planeCode[c * 3] = o; planeCode[c * 3 + 1] = h; planeCode[c * 3 + 2] = v;
  return err;
}

/** The planar block of planeCode (O, H, V for R, G, B): the free bits make blue's sum leave 0..31 and red's and green's not. */
function planarBits(): [number, number] {
  const R = planeCode[0], G = planeCode[3], B = planeCode[6];
  const rd = ((R & 3) << 1) | (G >> 6), gd = ((G & 3) << 1) | (B >> 5);
  const f63 = (R >> 2) + (rd >= 4 ? rd - 8 : rd) >= 0 ? 0 : 1;
  const f55 = ((G & 63) >> 2) + (gd >= 4 ? gd - 8 : gd) >= 0 ? 0 : 1;
  const over = ((B >> 3) & 3) + ((B >> 1) & 3) >= 4;
  const hi = (f63 << 31) | (R << 25) | ((G >> 6) << 24) | (f55 << 23) | ((G & 63) << 17) | ((B >> 5) << 16) | ((over ? 7 : 0) << 13) |
    (((B >> 3) & 3) << 11) | ((over ? 0 : 1) << 10) | ((B & 7) << 7) | ((planeCode[1] >> 1) << 2) | 2 | (planeCode[1] & 1);
  const lo = (planeCode[4] << 25) | (planeCode[7] << 19) | (planeCode[2] << 13) | (planeCode[5] << 6) | planeCode[8];
  return [hi, lo];
}

function planarMode(): void {
  windowed = false;
  const err = fitPlane(0) + fitPlane(1) + fitPlane(2);
  if (err < bestErr) { const [hi, lo] = planarBits(); consider(err, hi, lo); }
}

// ---------------------------------------------------------------------------
// T and H

const order = new Int32Array(32), proj = new Float64Array(16), axisV = new Float64Array(3), axisT = new Float64Array(3);
const cov = new Float64Array(9), dat = new Float64Array(48);
const groupA = new Int32Array(16), groupB = new Int32Array(16);
const pre = new Float64Array(17 * 7);
const tCode1 = new Int32Array(3), dCode = new Int32Array(8 * 3), dCode2 = new Int32Array(8 * 3);
const dModel = new Float64Array(8), dRank = new Int32Array(8);
const paint = new Int32Array(12);

/** The squared spread across the grey axis (over the block's 16 texels) below which no split is made along it. */
const CHROMA_SPLIT = 16 * 8;

/**
 * The principal axis of the block's colours (across the grey axis when `chroma`, their part with each texel's channel
 * mean taken away) into axisV, by power iteration scaled by the largest component; false when they do not vary.
 */
function principalAxis(chroma: boolean): boolean {
  let mr = 0, mg = 0, mb = 0;
  for (let t = 0; t < 16; t++) {
    const s = chroma ? (px[t * 4] + px[t * 4 + 1] + px[t * 4 + 2]) / 3 : 0;
    dat[t * 3] = px[t * 4] - s; dat[t * 3 + 1] = px[t * 4 + 1] - s; dat[t * 3 + 2] = px[t * 4 + 2] - s;
    mr += dat[t * 3]; mg += dat[t * 3 + 1]; mb += dat[t * 3 + 2];
  }
  mr /= 16; mg /= 16; mb /= 16;
  cov.fill(0);
  for (let t = 0; t < 16; t++) {
    const d0 = dat[t * 3] - mr, d1 = dat[t * 3 + 1] - mg, d2 = dat[t * 3 + 2] - mb;
    cov[0] += d0 * d0; cov[1] += d0 * d1; cov[2] += d0 * d2; cov[4] += d1 * d1; cov[5] += d1 * d2; cov[8] += d2 * d2;
  }
  cov[3] = cov[1]; cov[6] = cov[2]; cov[7] = cov[5];
  // Across the grey axis, a block whose texels sit within a few units of it (a grey block, or one of a single hue) has
  // no axis worth splitting along: its order would be noise.
  if (chroma && cov[0] + cov[4] + cov[8] < CHROMA_SPLIT) return false;
  let row = 0, rowNorm = -1;
  for (let i = 0; i < 3; i++) {
    const s = cov[i * 3] * cov[i * 3] + cov[i * 3 + 1] * cov[i * 3 + 1] + cov[i * 3 + 2] * cov[i * 3 + 2];
    if (s > rowNorm) { rowNorm = s; row = i; }
  }
  if (rowNorm <= 1e-9) return false;
  axisV[0] = cov[row * 3]; axisV[1] = cov[row * 3 + 1]; axisV[2] = cov[row * 3 + 2];
  for (let it = 0; it < 8; it++) {
    for (let i = 0; i < 3; i++) axisT[i] = cov[i * 3] * axisV[0] + cov[i * 3 + 1] * axisV[1] + cov[i * 3 + 2] * axisV[2];
    const m = Math.max(Math.abs(axisT[0]), Math.abs(axisT[1]), Math.abs(axisT[2]));
    if (m === 0) return false;
    axisV[0] = axisT[0] / m; axisV[1] = axisT[1] / m; axisV[2] = axisT[2] / m;
  }
  return true;
}

/** The texels sorted along axisV (over `dat`) into order[16a..16a + 15], with prefix sums of the split bounds' terms. */
function sortAlong(a: number): void {
  for (let t = 0; t < 16; t++) {
    const p = dat[t * 3] * axisV[0] + dat[t * 3 + 1] * axisV[1] + dat[t * 3 + 2] * axisV[2];
    let j = t;
    while (j > 0 && proj[j - 1] > p) { proj[j] = proj[j - 1]; order[a * 16 + j] = order[a * 16 + j - 1]; j--; }
    proj[j] = p; order[a * 16 + j] = t;
  }
}

/**
 * Per mode, the best split: its key (the error no distance can remove, plus a quarter of the spread along the grey
 * axis), and where it is: axis · 16 + split point, and for T, times 2 plus the role (0: the first part is colour 1;
 * 1: the second).
 */
const tKey = new Float64Array(1), tAt = new Int32Array(1), hKey = new Float64Array(1), hAt = new Int32Array(1);

function keep(keys: Float64Array, at: Int32Array, key: number, where: number): void {
  if (key < keys[0]) { keys[0] = key; at[0] = where; }
}

/** Ranks the split points of order[16a..] for T and H by their bounds, keeping those under bestErr. */
function rankSplits(a: number): void {
  // Prefix sums along the order: count, R, G, B, squared length, channel sum, its square.
  for (let k = 0; k < 7; k++) pre[k] = 0;
  for (let i = 0; i < 16; i++) {
    const t4 = order[a * 16 + i] * 4, r = px[t4], g = px[t4 + 1], b = px[t4 + 2], l = r + g + b;
    const p = i * 7, q = p + 7;
    pre[q] = pre[p] + 1; pre[q + 1] = pre[p + 1] + r; pre[q + 2] = pre[p + 2] + g; pre[q + 3] = pre[p + 3] + b;
    pre[q + 4] = pre[p + 4] + r * r + g * g + b * b; pre[q + 5] = pre[p + 5] + l; pre[q + 6] = pre[p + 6] + l * l;
  }
  const all = 16 * 7;
  for (let k = 1; k < 16; k++) {
    // Each part's spread (full), and its share along the grey axis (luma): across the axis no distance removes
    // anything, along it a distance removes much.
    let fullA = 0, lumaA = 0, fullB = 0, lumaB = 0;
    for (let part = 0; part < 2; part++) {
      const p = k * 7, n = part === 0 ? pre[p] : 16 - pre[p];
      const sr = part === 0 ? pre[p + 1] : pre[all + 1] - pre[p + 1], sg = part === 0 ? pre[p + 2] : pre[all + 2] - pre[p + 2];
      const sb = part === 0 ? pre[p + 3] : pre[all + 3] - pre[p + 3], q = part === 0 ? pre[p + 4] : pre[all + 4] - pre[p + 4];
      const sl = part === 0 ? pre[p + 5] : pre[all + 5] - pre[p + 5], sl2 = part === 0 ? pre[p + 6] : pre[all + 6] - pre[p + 6];
      const full = q - (sr * sr + sg * sg + sb * sb) / n, luma = (sl2 - (sl * sl) / n) / 3;
      if (part === 0) { fullA = full; lumaA = luma; } else { fullB = full; lumaB = luma; }
    }
    const perpA = fullA - lumaA, perpB = fullB - lumaB;
    if (perpA + perpB < bestErr) keep(hKey, hAt, perpA + perpB + (lumaA + lumaB) / 4, a * 16 + k);
    if (fullA + perpB < bestErr) keep(tKey, tAt, fullA + perpB + lumaB / 4, (a * 16 + k) * 2);
    if (fullB + perpA < bestErr) keep(tKey, tAt, fullB + perpA + lumaA / 4, (a * 16 + k) * 2 + 1);
  }
}

/** Ranks the distances by dModel into dRank (smallest first). */
function rankDistances(): void {
  for (let i = 0; i < 8; i++) {
    let j = i;
    while (j > 0 && dModel[dRank[j - 1]] > dModel[i]) { dRank[j] = dRank[j - 1]; j--; }
    dRank[j] = i;
  }
}

/** Exact error of the four paint colours in `paint` over the block, selectors into sel. */
function scorePaint(): number {
  let err = 0;
  for (let t = 0; t < 16; t++) {
    const r = px[t * 4], g = px[t * 4 + 1], b = px[t * 4 + 2];
    let bestK = 0, bestE = Infinity;
    for (let k = 0; k < 4; k++) {
      const dr = paint[k * 3] - r, dg = paint[k * 3 + 1] - g, db = paint[k * 3 + 2] - b, e = dr * dr + dg * dg + db * db;
      if (e < bestE) { bestE = e; bestK = k; }
    }
    sel[t] = bestK;
    err += bestE;
  }
  return err;
}

/** T with colour 1 (c1) and colour 2 (c2 at o2) of 4 bits and distance index idx: scored, written if the least. */
function tryT(c1: ArrayLike<number>, c2: ArrayLike<number>, o2: number, idx: number): void {
  const d = DISTANCE[idx];
  for (let c = 0; c < 3; c++) {
    const b = EXT4[c2[o2 + c]];
    paint[c] = EXT4[c1[c]]; paint[3 + c] = clamp255(b + d); paint[6 + c] = b; paint[9 + c] = clamp255(b - d);
  }
  const err = scorePaint();
  if (err >= bestErr) return;
  // Red's 5-bit field and its difference overflow above 31 (111 r32 + 0 r10) or below 0 (000 r32 + 1 r10).
  const r32 = c1[0] >> 2, r10 = c1[0] & 3, over = r32 + r10 >= 4;
  const hi = ((over ? 7 : 0) << 29) | (r32 << 27) | ((over ? 0 : 1) << 26) | (r10 << 24) | (c1[1] << 20) | (c1[2] << 16) |
    (c2[o2] << 12) | (c2[o2 + 1] << 8) | (c2[o2 + 2] << 4) | ((idx >> 1) << 2) | 2 | (idx & 1);
  consider(err, hi, selectorBits());
}

/** H with colours a (at oa) and b (at ob) and distance index idx: scored, written if the least. */
function tryH(a: ArrayLike<number>, oa: number, b: ArrayLike<number>, ob: number, idx: number): void {
  // The distance index's low bit is whether colour 1 is at least colour 2: order the colours to match it.
  const va = (a[oa] << 8) | (a[oa + 1] << 4) | a[oa + 2], vb = (b[ob] << 8) | (b[ob + 1] << 4) | b[ob + 2];
  if (va === vb && (idx & 1) === 0) return;
  const swap = va !== vb && (va > vb ? 1 : 0) !== (idx & 1);
  const c1 = swap ? b : a, o1 = swap ? ob : oa, c2 = swap ? a : b, o2 = swap ? oa : ob, d = DISTANCE[idx];
  for (let c = 0; c < 3; c++) {
    const p = EXT4[c1[o1 + c]], q = EXT4[c2[o2 + c]];
    paint[c] = clamp255(p + d); paint[3 + c] = clamp255(p - d); paint[6 + c] = clamp255(q + d); paint[9 + c] = clamp255(q - d);
  }
  const err = scorePaint();
  if (err >= bestErr) return;
  const r1 = c1[o1], g1 = c1[o1 + 1], b1 = c1[o1 + 2];
  // Red's sum stays in 0..31 (the top bit set when green's high bits read negative would take it below 0); green's
  // leaves it, above (111 + 0 b1[2..1]) or below (000 + 1 b1[2..1]).
  const rd = g1 >> 1, f63 = r1 + (rd >= 4 ? rd - 8 : rd) >= 0 ? 0 : 1;
  const over = 2 * (g1 & 1) + (b1 >> 3) + ((b1 >> 1) & 3) >= 4;
  const hi = (f63 << 31) | (r1 << 27) | ((g1 >> 1) << 24) | ((over ? 7 : 0) << 21) | ((g1 & 1) << 20) | ((b1 >> 3) << 19) |
    ((over ? 0 : 1) << 18) | ((b1 & 7) << 15) | (c2[o2] << 11) | (c2[o2 + 1] << 7) | (c2[o2 + 2] << 3) | ((idx >> 2) << 2) | 2 | ((idx >> 1) & 1);
  consider(err, hi, selectorBits());
}

const tMods = new Float64Array(3), hMods = new Float64Array(2);

/**
 * fitGroup at the assignment of a base at the group's mean alone (its seed): a cheap estimate that ranks distances,
 * kept by `keep` for fitSeeded.
 */
function seedGroup(mods: ArrayLike<number>, g: number, bits: number, keep: number): number {
  for (let j = 0; j < g - 1; j++) mids[j] = (mods[j] + mods[j + 1]) / 2;
  fitErr = Infinity; fitErr2 = Infinity;
  assignAt(gU, g);
  sumsOf(mods, g);
  fitState(mods, g, bits, 0, -Infinity, Infinity, true, sums[0], sums[1], sums[2]);
  dSeedErr[keep] = fitErr; dSeedCode[keep * 3] = fitCode[0]; dSeedCode[keep * 3 + 1] = fitCode[1]; dSeedCode[keep * 3 + 2] = fitCode[2];
  return fitErr;
}

/** seedGroup's results by `keep` (distance, plus 8 for H's second group), and fitGroup from one of them (4-bit). */
const dSeedErr = new Float64Array(16), dSeedCode = new Int32Array(48);

function fitSeeded(mods: ArrayLike<number>, g: number, keep: number): void {
  fitErr = dSeedErr[keep]; fitErr2 = Infinity;
  fitCode[0] = dSeedCode[keep * 3]; fitCode[1] = dSeedCode[keep * 3 + 1]; fitCode[2] = dSeedCode[keep * 3 + 2];
  fitGroup(mods, g, 4, 0, true);
}

/** T with groupA (nA texels) as colour 1 and groupB (nB) as colour 2: the DISTANCES_FITTED distances best by seedGroup. */
function fitT(nA: number, nB: number): void {
  loadGroup(groupA, nA);
  for (let c = 0; c < 3; c++) tCode1[c] = nearestCode(gMean[c], 4, c);
  let errA = 0;
  for (let i = 0; i < nA; i++) {
    const t4 = groupA[i] * 4;
    for (let c = 0; c < 3; c++) { const d = EXT4[tCode1[c]] - px[t4 + c]; errA += d * d; }
  }
  loadGroup(groupB, nB);
  for (let i = 0; i < 8; i++) { const d = DISTANCE[i]; tMods[0] = -d; tMods[1] = 0; tMods[2] = d; dModel[i] = seedGroup(tMods, 3, 4, i); }
  rankDistances();
  for (let r = 0; r < DISTANCES_FITTED; r++) {
    const i = dRank[r], d = DISTANCE[i];
    tMods[0] = -d; tMods[1] = 0; tMods[2] = d;
    fitSeeded(tMods, 3, i);
    tryT(tCode1, fitCode, 0, i);
  }
}

/** H with groupA (nA texels) as one colour and groupB (nB) as the other: the DISTANCES_FITTED best by seedGroup. */
function fitH(nA: number, nB: number): void {
  loadGroup(groupA, nA);
  for (let i = 0; i < 8; i++) { hMods[0] = -DISTANCE[i]; hMods[1] = DISTANCE[i]; dModel[i] = seedGroup(hMods, 2, 4, i); }
  loadGroup(groupB, nB);
  for (let i = 0; i < 8; i++) { hMods[0] = -DISTANCE[i]; hMods[1] = DISTANCE[i]; dModel[i] += seedGroup(hMods, 2, 4, 8 + i); }
  rankDistances();
  for (let r = 0; r < DISTANCES_FITTED; r++) { const i = dRank[r]; hMods[0] = -DISTANCE[i]; hMods[1] = DISTANCE[i]; fitSeeded(hMods, 2, 8 + i); dCode2.set(fitCode, r * 3); }
  loadGroup(groupA, nA);
  for (let r = 0; r < DISTANCES_FITTED; r++) { const i = dRank[r]; hMods[0] = -DISTANCE[i]; hMods[1] = DISTANCE[i]; fitSeeded(hMods, 2, i); dCode.set(fitCode, r * 3); }
  for (let r = 0; r < DISTANCES_FITTED; r++) {
    const k = dRank[r];
    if ((k & 1) === 0 && dCode[r * 3] === dCode2[r * 3] && dCode[r * 3 + 1] === dCode2[r * 3 + 1] && dCode[r * 3 + 2] === dCode2[r * 3 + 2]) continue;
    tryH(dCode, r * 3, dCode2, r * 3, k);
  }
}

/**
 * The distances fitted per split of T and H, the best by seedGroup (a third moved no test image by more than 0.006 dB;
 * one alone cost the leaf sheet 0.04 dB).
 */
const DISTANCES_FITTED = 2;

/** greyTAndH's tables: each texel's channel mean, and per grey code its squared distance from each texel's. */
const greyU = new Float64Array(16), greyA = new Float64Array(256), greyB = new Float64Array(256), greyCode1 = new Int32Array(3), greyCode2 = new Int32Array(3);

/**
 * A block of greys (no axis across the grey axis to split along): T and H over every pair of grey 4-bit colours and
 * every distance, by the texels' channel means; the best pair of each mode scored exactly. H can make two nearby levels
 * from two far colours (7 · 17 + 41 = 160 and 12 · 17 − 41 = 163), which no split of the texels proposes.
 */
function greyTAndH(): void {
  // Grey paints leave each texel at least its distance from the grey axis: if that already loses, nothing here wins.
  let floor = 0;
  for (let t = 0; t < 16; t++) {
    const u = (px[t * 4] + px[t * 4 + 1] + px[t * 4 + 2]) / 3, dr = px[t * 4] - u, dg = px[t * 4 + 1] - u, db = px[t * 4 + 2] - u;
    greyU[t] = u;
    floor += dr * dr + dg * dg + db * db;
  }
  if (floor >= bestErr) return;
  let uLo = 255, uHi = 0;
  for (let t = 0; t < 16; t++) { if (greyU[t] < uLo) uLo = greyU[t]; if (greyU[t] > uHi) uHi = greyU[t]; }
  // T's colour 1 is a paint itself.
  const tLo = Math.max(0, Math.ceil((uLo - 8.5) / 17)), tHi = Math.min(15, Math.floor((uHi + 8.5) / 17));
  let bestT = Infinity, tg1 = 0, tg2 = 0, tIdx = 0, bestH = Infinity, hg1 = 0, hg2 = 0, hIdx = 0;
  // T's colour 1: each grey's distance from each texel.
  for (let g = tLo; g <= tHi; g++) for (let t = 0; t < 16; t++) { const e = g * 17 - greyU[t]; greyA[g * 16 + t] = e * e; }
  for (let idx = 0; idx < 8; idx++) {
    const d = DISTANCE[idx];
    // Only greys whose paints reach the block's range: one further out is beaten by moving it in.
    const hLo = Math.max(0, Math.ceil((uLo - d - 8.5) / 17)), hHi = Math.min(15, Math.floor((uHi + d + 8.5) / 17));
    // H's paints g ± d (into greyB), then T's g − d, g, g + d (into greyB again below).
    for (let g = hLo; g <= hHi; g++) {
      for (let t = 0; t < 16; t++) {
        const u = greyU[t], p = clamp255(g * 17 + d) - u, m = clamp255(g * 17 - d) - u;
        greyB[g * 16 + t] = Math.min(p * p, m * m);
      }
    }
    for (let g1 = hLo; g1 <= hHi; g1++) {
      for (let g2 = g1; g2 <= hHi; g2++) {
        if (g1 === g2 && (idx & 1) === 0) continue;
        let e = 0;
        for (let t = 0; t < 16 && e < bestH; t++) { const x = greyB[g1 * 16 + t], y = greyB[g2 * 16 + t]; e += x < y ? x : y; }
        if (e < bestH) { bestH = e; hg1 = g1; hg2 = g2; hIdx = idx; }
      }
    }
    for (let g2 = hLo; g2 <= hHi; g2++) {
      // T's colour 2 with −d, 0 and +d: the nearer of H's two and the grey itself.
      for (let t = 0; t < 16; t++) { const z = g2 * 17 - greyU[t]; greyB[g2 * 16 + t] = Math.min(greyB[g2 * 16 + t], z * z); }
    }
    for (let g1 = tLo; g1 <= tHi; g1++) {
      for (let g2 = hLo; g2 <= hHi; g2++) {
        let e = 0;
        for (let t = 0; t < 16 && e < bestT; t++) { const x = greyA[g1 * 16 + t], y = greyB[g2 * 16 + t]; e += x < y ? x : y; }
        if (e < bestT) { bestT = e; tg1 = g1; tg2 = g2; tIdx = idx; }
      }
    }
  }
  greyCode1.fill(tg1); greyCode2.fill(tg2);
  tryT(greyCode1, greyCode2, 0, tIdx);
  greyCode1.fill(hg1); greyCode2.fill(hg2);
  if (hg1 !== hg2 || (hIdx & 1) === 1) tryH(greyCode1, 0, greyCode2, 0, hIdx);
}


function tAndHModes(): void {
  windowed = false;
  // A grey block has no split across the grey axis; T and H over every grey pair find its best (measured: splits along
  // its principal axis afterwards added 0.02% of what that search gained on two real tiles).
  if (!principalAxis(true)) { greyTAndH(); return; }
  tKey.fill(Infinity); hKey.fill(Infinity);
  sortAlong(0); rankSplits(0);
  if (principalAxis(false)) { sortAlong(1); rankSplits(1); }
  for (let mode = 0; mode < 2; mode++) {
    // Each mode's best split by the first ranking (on the test sheet the second ranking's split and a refit to the
    // groups the texels chose added 5% of what T and H gained, at three times the work).
    const keys = mode === 0 ? tKey : hKey, at = mode === 0 ? tAt : hAt;
    if (keys[0] === Infinity) continue;
    // T's candidates carry the role in their lowest bit.
    const where = mode === 0 ? at[0] >> 1 : at[0], role = mode === 0 ? at[0] & 1 : 0;
    const a = where >> 4, k = where & 15;
    let nA = 0, nB = 0;
    for (let i = 0; i < 16; i++) {
      const t = order[a * 16 + i];
      if ((i < k) !== (role === 1)) groupA[nA++] = t; else groupB[nB++] = t;
    }
    if (mode === 0) fitT(nA, nB); else fitH(nA, nB);
  }
}

// ---------------------------------------------------------------------------
// One colour

/** Per channel value: the nearest each offset and precision reach (code and squared error), built on first use. */
let flatTable: Int32Array | null = null;
/** Offsets a uniform block can add to a 4-bit code: 0 (T's colour 1), ±distance (T's colour 2), ±intensity modifier. */
const FLAT4: readonly number[] = [0, ...DISTANCE.flatMap((d) => [d, -d]), ...INTENSITY.flatMap(([a, b]) => [a, b, -a, -b])];
/** And to a 5-bit code: the differential mode's modifiers. */
const FLAT5: readonly number[] = INTENSITY.flatMap(([a, b]) => [a, b, -a, -b]);
const FLAT_OFFSETS = FLAT4.length + FLAT5.length;
/** Planar's best for a channel value of 6 (R, B) or 7 (G) bits: O, H, V codes and squared error over 16 texels. */
let flatPlane: Int32Array | null = null;

function buildFlatTables(): void {
  flatTable = new Int32Array(FLAT_OFFSETS * 256 * 2);
  for (let j = 0; j < FLAT_OFFSETS; j++) {
    const bits = j < FLAT4.length ? 4 : 5, off = j < FLAT4.length ? FLAT4[j] : FLAT5[j - FLAT4.length], ext = EXT[bits];
    for (let v = 0; v < 256; v++) {
      let bestQ = 0, bestE = Infinity;
      for (let q = 0; q < ext.length; q++) { const d = clamp255(ext[q] + off) - v; if (d * d < bestE) { bestE = d * d; bestQ = q; } }
      flatTable[(j * 256 + v) * 2] = bestQ; flatTable[(j * 256 + v) * 2 + 1] = bestE;
    }
  }
  flatPlane = new Int32Array(2 * 256 * 4);
  for (let w = 0; w < 2; w++) {
    const bits = w === 0 ? 6 : 7, ext = EXT[bits], max = (1 << bits) - 1;
    for (let v = 0; v < 256; v++) {
      // The origin is texel (0, 0) itself; around it, codes a few steps either side for the slopes.
      let best = Infinity, bo = 0, bh = 0, bv = 0;
      const q = Math.round((v * max) / 255);
      for (let o = Math.max(0, q - 1); o <= Math.min(max, q + 1); o++) {
        for (let h = Math.max(0, o - 3); h <= Math.min(max, o + 3); h++) {
          for (let vv = Math.max(0, o - 3); vv <= Math.min(max, o + 3); vv++) {
            const O = ext[o], dh = ext[h] - O, dv = ext[vv] - O;
            let e = 0;
            for (let t = 0; t < 16; t++) { const d = clamp255(((t & 3) * dh + (t >> 2) * dv + 4 * O + 2) >> 2) - v; e += d * d; }
            if (e < best) { best = e; bo = o; bh = h; bv = vv; }
          }
        }
      }
      const k = (w * 256 + v) * 4;
      flatPlane[k] = bo; flatPlane[k + 1] = bh; flatPlane[k + 2] = bv; flatPlane[k + 3] = best;
    }
  }
}

/** A block of one colour: the nearest any mode stores. */
function flatBlock(): void {
  if (flatTable === null) buildFlatTables();
  const table = flatTable!, plane = flatPlane!, r = px[0], g = px[1], b = px[2];
  let bestJ = -1, best = Infinity;
  for (let j = 0; j < FLAT_OFFSETS; j++) {
    const e = table[(j * 256 + r) * 2 + 1] + table[(j * 256 + g) * 2 + 1] + table[(j * 256 + b) * 2 + 1];
    if (e < best) { best = e; bestJ = j; }
  }
  const pr = plane[r * 4 + 3] + plane[(256 + g) * 4 + 3] + plane[b * 4 + 3];
  if (pr < best * 16) {
    for (let c = 0; c < 3; c++) {
      const k = ((c === 1 ? 256 : 0) + px[c]) * 4;
      planeCode[c * 3] = plane[k]; planeCode[c * 3 + 1] = plane[k + 1]; planeCode[c * 3 + 2] = plane[k + 2];
    }
    const [hi, lo] = planarBits();
    consider(pr, hi, lo);
    return;
  }
  for (let c = 0; c < 3; c++) tCode1[c] = table[(bestJ * 256 + px[c]) * 2];
  const err = best * 16;
  if (bestJ < FLAT4.length && bestJ < 1 + 2 * DISTANCE.length) {
    // T: colour 1 itself (selector 0), or colour 2 ± a distance (1: +d, 3: −d).
    const idx = bestJ === 0 ? 0 : (bestJ - 1) >> 1;
    sel.fill(bestJ === 0 ? 0 : (bestJ - 1) & 1 ? 3 : 1);
    const r32 = tCode1[0] >> 2, r10 = tCode1[0] & 3, over = r32 + r10 >= 4;
    const hi = ((over ? 7 : 0) << 29) | (r32 << 27) | ((over ? 0 : 1) << 26) | (r10 << 24) | (tCode1[1] << 20) | (tCode1[2] << 16) |
      (tCode1[0] << 12) | (tCode1[1] << 8) | (tCode1[2] << 4) | ((idx >> 1) << 2) | 2 | (idx & 1);
    consider(err, hi, selectorBits());
    return;
  }
  // Individual (4-bit) or differential (5-bit, no difference): both halves alike, one selector.
  const five = bestJ >= FLAT4.length, m = five ? bestJ - FLAT4.length : bestJ - 1 - 2 * DISTANCE.length;
  const t = m >> 2;
  // Selector 0 to 3 is the table's +small, +large, −small, −large, the order FLAT4 and FLAT5 list them in.
  sel.fill(m & 3);
  const hi = five
    ? (tCode1[0] << 27) | (tCode1[1] << 19) | (tCode1[2] << 11) | (t << 5) | (t << 2) | 2
    : (tCode1[0] << 28) | (tCode1[0] << 24) | (tCode1[1] << 20) | (tCode1[1] << 16) | (tCode1[2] << 12) | (tCode1[2] << 8) | (t << 5) | (t << 2);
  consider(err, hi, selectorBits());
}

// ---------------------------------------------------------------------------
// EAC

/**
 * The block's values in its own scale (alpha 0..255, R11 0..2047: the 8-bit value times 2047 / 255), as given and
 * ascending; per value, twice its whole part plus whether its fraction is a half or more (eacKey) and the fraction
 * (eacFrac), and the same in ascending order (eacKeyS, eacFracS); the best block so far.
 */
const eacVal = new Float64Array(16), eacSorted = new Float64Array(16), eacPal = new Float64Array(8), eacFrac = new Float64Array(16);
const eacKey = new Int32Array(16), eacKeyS = new Int32Array(16), eacFracS = new Float64Array(16);
let eacErr = Infinity, eacBase = 0, eacMul = 1, eacTable = 13, eacLs = 0;
const eacBestIdx = new Uint8Array(16);
/** Each table's modifiers ascending, and the least and the greatest. */
const EAC_ASC = EAC_TABLES.map((t) => [...t].sort((a, b) => a - b));
const EAC_LOW = EAC_ASC.map((t) => t[0]), EAC_HIGH = EAC_ASC.map((t) => t[7]);

/**
 * Per scale (alpha in eacLut8, R11 in eacLut11, both allocated and filled on first use), table and multiplier
 * (t · 16 + m), for a palette that does not clamp: for a value x above the base value, by twice its whole part plus
 * whether its fraction is a half or more (index offset by half the size), the whole part less the nearest modifier
 * times the scale. Every midpoint between two scaled modifiers is a
 * whole or half number, so within such a half the nearest modifier does not change, and the value's error is exactly
 * (that difference + its fraction)².
 */
let eacLut11: Int16Array | null = null, eacLut8: Int16Array | null = null;
const eacLutBuilt = new Uint8Array(512);

function buildEacLut(t: number, m: number, eleven: boolean): void {
  const size = eleven ? 8192 : 1024, off = size / 2, scale = eleven ? (m === 0 ? 1 : m * 8) : m, mods = EAC_ASC[t];
  if (eleven && eacLut11 === null) eacLut11 = new Int16Array(256 * 8192);
  if (!eleven && eacLut8 === null) eacLut8 = new Int16Array(256 * 1024);
  const lut = (eleven ? eacLut11 : eacLut8)!, at = (t * 16 + m) * size;
  for (let i = 0; i < size; i++) {
    const whole = (i - off) >> 1, x = whole + ((i - off) & 1 ? 0.75 : 0.25);
    let best = Infinity, bestM = 0;
    for (let k = 0; k < 8; k++) { const d = x - mods[k] * scale, e = d * d; if (e < best) { best = e; bestM = mods[k]; } }
    lut[at + i] = whole - bestM * scale;
  }
  eacLutBuilt[(eleven ? 256 : 0) + t * 16 + m] = 1;
}

/**
 * The error of base b of table t at multiplier m over the block, read from the table above. A palette that clamps
 * holds 0 (or the top) too, so each value's nearest entry is its unclamped one or that end (summed in ascending order, as
 * the merge below). eacLs, the sum of each value minus its modifier times the scale, is set where no entry clamps, and
 * with `refit` where one does: then from merging the clamped palette with the values (both ascending, each value's
 * nearest entry at or after the previous one's).
 */
function eacError(b: number, t: number, m: number, eleven: boolean, refit = false): number {
  const scale = eleven ? (m === 0 ? 1 : m * 8) : m, at = eleven ? b * 8 + 4 : b, top = eleven ? 2047 : 255;
  const low = at + EAC_LOW[t] * scale < 0, high = at + EAC_HIGH[t] * scale > top;
  if ((!low && !high) || !refit) {
    if (eacLutBuilt[(eleven ? 256 : 0) + t * 16 + m] === 0) buildEacLut(t, m, eleven);
    const lut = (eleven ? eacLut11 : eacLut8)!, base = (t * 16 + m) * (eleven ? 8192 : 1024) + (eleven ? 4096 : 512) - 2 * at;
    let err = 0, sd = 0;
    if (!low && !high) {
      for (let i = 0; i < 16; i++) { const d = lut[eacKey[i] + base] + eacFrac[i]; err += d * d; sd += d; }
      eacLs = sd + 16 * at;
      return err;
    }
    for (let i = 0; i < 16; i++) {
      const v = eacSorted[i], d = lut[eacKeyS[i] + base] + eacFracS[i];
      let e = d * d;
      if (low && v * v < e) e = v * v;
      if (high && (top - v) * (top - v) < e) e = (top - v) * (top - v);
      err += e;
    }
    return err;
  }
  const mods = EAC_ASC[t];
  for (let k = 0; k < 8; k++) { const v = at + mods[k] * scale; eacPal[k] = v < 0 ? 0 : v > top ? top : v; }
  let k = 0, err = 0, ls = 0;
  for (let i = 0; i < 16; i++) {
    const v = eacSorted[i];
    while (k < 7 && eacPal[k + 1] - v < v - eacPal[k]) k++;
    const d = eacPal[k] - v;
    err += d * d; ls += v - mods[k] * scale;
  }
  eacLs = ls;
  return err;
}

/**
 * eacError of the n bases from b0 on (3 or 9, within 0..255) into eacRow[0..n − 1]: in one pass over the values when
 * none of their palettes clamps, else one at a time.
 */
const eacRow = new Float64Array(9);

function eacErrors(b0: number, n: number, t: number, m: number, eleven: boolean): void {
  const scale = eleven ? (m === 0 ? 1 : m * 8) : m, top = eleven ? 2047 : 255, step = eleven ? 8 : 1;
  const at0 = eleven ? b0 * 8 + 4 : b0;
  if ((n !== 3 && n !== 9) || at0 + EAC_LOW[t] * scale < 0 || at0 + (n - 1) * step + EAC_HIGH[t] * scale > top) {
    for (let j = 0; j < n; j++) eacRow[j] = eacError(b0 + j, t, m, eleven);
    return;
  }
  if (eacLutBuilt[(eleven ? 256 : 0) + t * 16 + m] === 0) buildEacLut(t, m, eleven);
  const lut = (eleven ? eacLut11 : eacLut8)!, base = (t * 16 + m) * (eleven ? 8192 : 1024) + (eleven ? 4096 : 512) - 2 * at0;
  const s = 2 * step;
  if (n === 3) {
    let e0 = 0, e1 = 0, e2 = 0;
    for (let i = 0; i < 16; i++) {
      const k = eacKey[i] + base, f = eacFrac[i], d0 = lut[k] + f, d1 = lut[k - s] + f, d2 = lut[k - 2 * s] + f;
      e0 += d0 * d0; e1 += d1 * d1; e2 += d2 * d2;
    }
    eacRow[0] = e0; eacRow[1] = e1; eacRow[2] = e2;
    return;
  }
  let e0 = 0, e1 = 0, e2 = 0, e3 = 0, e4 = 0, e5 = 0, e6 = 0, e7 = 0, e8 = 0;
  for (let i = 0; i < 16; i++) {
    const k = eacKey[i] + base, f = eacFrac[i];
    const d0 = lut[k] + f, d1 = lut[k - s] + f, d2 = lut[k - 2 * s] + f, d3 = lut[k - 3 * s] + f, d4 = lut[k - 4 * s] + f;
    const d5 = lut[k - 5 * s] + f, d6 = lut[k - 6 * s] + f, d7 = lut[k - 7 * s] + f, d8 = lut[k - 8 * s] + f;
    e0 += d0 * d0; e1 += d1 * d1; e2 += d2 * d2; e3 += d3 * d3; e4 += d4 * d4; e5 += d5 * d5; e6 += d6 * d6; e7 += d7 * d7; e8 += d8 * d8;
  }
  eacRow[0] = e0; eacRow[1] = e1; eacRow[2] = e2; eacRow[3] = e3; eacRow[4] = e4; eacRow[5] = e5; eacRow[6] = e6; eacRow[7] = e7; eacRow[8] = e8;
}

/**
 * The tables in the order EAC tries them: 13 and 6 won most R11 channels of smooth normal maps. And the error (in 11-bit
 * units squared, over 16 values) at which R11 stops looking: under one unit a value.
 */
const EAC_ORDER = [13, 6, 0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 14, 15];
const EAC_EXIT = 8;
/**
 * Where the range reaches an end, the multipliers in a row that may fail to help before a table stops: at 3 the leaf
 * sheet's alpha lost 0.004 dB and its edge blocks took a quarter fewer searches; at 2 it lost 0.02 dB, at 1 0.16 dB.
 */
const EAC_PATIENCE = 3;

/** The base whose value (b, or b · 8 + 4 for R11) is nearest v, within 0..255. */
function eacBaseNear(v: number, eleven: boolean): number {
  const b = Math.round(eleven ? (v - 4) / 8 : v);
  return b < 0 ? 0 : b > 255 ? 255 : b;
}

/** The base eacSearch ended at. */
let eacFound = 0;

/** eacAround's errors: of base b − 1 (Infinity below 0), b, and b + 1 (Infinity above 255). */
let eacDown = Infinity, eacMid = Infinity, eacUp = Infinity;

/** eacAround, and eacLs of base b. */
function eacCentre(b: number, t: number, m: number, eleven: boolean): void {
  const scale = eleven ? (m === 0 ? 1 : m * 8) : m, top = eleven ? 2047 : 255, step = eleven ? 8 : 1, at = eleven ? b * 8 + 4 : b;
  if (b === 0 || b === 255 || at - step + EAC_LOW[t] * scale < 0 || at + step + EAC_HIGH[t] * scale > top) {
    eacDown = b > 0 ? eacError(b - 1, t, m, eleven) : Infinity; eacUp = b < 255 ? eacError(b + 1, t, m, eleven) : Infinity;
    eacMid = eacError(b, t, m, eleven, true);
    return;
  }
  if (eacLutBuilt[(eleven ? 256 : 0) + t * 16 + m] === 0) buildEacLut(t, m, eleven);
  const lut = (eleven ? eacLut11 : eacLut8)!, base = (t * 16 + m) * (eleven ? 8192 : 1024) + (eleven ? 4096 : 512) - 2 * at;
  const s = 2 * step;
  let e0 = 0, e1 = 0, e2 = 0, sd = 0;
  for (let i = 0; i < 16; i++) {
    const k = eacKey[i] + base, f = eacFrac[i], d0 = lut[k + s] + f, d1 = lut[k] + f, d2 = lut[k - s] + f;
    e0 += d0 * d0; e1 += d1 * d1; e2 += d2 * d2; sd += d1;
  }
  eacDown = e0; eacMid = e1; eacUp = e2; eacLs = sd + 16 * at;
}

function eacAround(b: number, t: number, m: number, eleven: boolean): void {
  const b0 = b > 0 ? b - 1 : 0, b1 = b < 255 ? b + 1 : 255;
  eacErrors(b0, b1 - b0 + 1, t, m, eleven);
  eacDown = b > 0 ? eacRow[0] : Infinity; eacMid = eacRow[b - b0]; eacUp = b < 255 ? eacRow[b + 1 - b0] : Infinity;
}

/**
 * Table t at multiplier m: from the base that centres the modifiers on `centre`, its least-squares refit, then a
 * descent one base at a time (the centre's and the refit's neighbours, and the descent's next bases, scored three in
 * one pass). Keeps the result if the best; returns its error, the base in eacFound.
 */
function eacSearch(t: number, m: number, centre: number, eleven: boolean): number {
  const scale = eleven ? (m === 0 ? 1 : m * 8) : m;
  let b = eacBaseNear(centre - (scale * (EAC_LOW[t] + EAC_HIGH[t])) / 2, eleven);
  // The centred base with its neighbours in one pass (eacCentre), then the refit with its own, kept if it is better
  // (around: eacDown and eacUp hold b's neighbours).
  eacCentre(b, t, m, eleven);
  let e = eacMid;
  const ls = eacBaseNear(eacLs / 16, eleven), cDown = eacDown, cUp = eacUp;
  let hint = 0, around = true;
  if (ls !== b) {
    if (ls === b + 1) { eacMid = cUp; eacUp = ls < 255 ? eacError(ls + 1, t, m, eleven) : Infinity; eacDown = e; }
    else if (ls === b - 1) { eacMid = cDown; eacDown = ls > 0 ? eacError(ls - 1, t, m, eleven) : Infinity; eacUp = e; }
    else eacAround(ls, t, m, eleven);
    hint = ls > b ? 1 : -1;
    if (eacMid < e) { b = ls; e = eacMid; } else { eacDown = cDown; eacUp = cUp; }
  }
  // One step toward where the refit moved (or both ways if it did not), then on while that helps.
  let dir = 0, first = Infinity;
  if (hint !== 0) {
    if (b + hint >= 0 && b + hint <= 255) { first = around ? (hint > 0 ? eacUp : eacDown) : eacError(b + hint, t, m, eleven); if (first < e) dir = hint; }
    if (dir === 0 && b - hint >= 0 && b - hint <= 255) { first = around ? (hint > 0 ? eacDown : eacUp) : eacError(b - hint, t, m, eleven); if (first < e) dir = -hint; }
  } else {
    const up = eacUp, down = eacDown;
    dir = up < e && up <= down ? 1 : down < e ? -1 : 0;
    first = Math.min(up, down);
  }
  if (dir !== 0) {
    b += dir; e = first;
    // On while that helps, the next three bases at a time (one at a time near 0 and 255).
    for (let more = true; more;) {
      const n3 = b + 3 * dir;
      if (n3 < 0 || n3 > 255) {
        for (let n = b + dir; n >= 0 && n <= 255; n += dir) { const en = eacError(n, t, m, eleven); if (en >= e) break; b = n; e = en; }
        break;
      }
      eacErrors(dir > 0 ? b + 1 : n3, 3, t, m, eleven);
      more = false;
      for (let j = 1; j <= 3; j++) {
        const en = eacRow[dir > 0 ? j - 1 : 3 - j];
        if (en >= e) break;
        b += dir; e = en;
        if (j === 3) more = true;
      }
    }
  }
  if (e < eacErr) { eacErr = e; eacBase = b; eacMul = m; eacTable = t; }
  eacFound = b;
  return e;
}

/**
 * The bases up to four either side of base b of table t at multiplier m (the error over bases has a local minimum
 * wherever a value changes its nearest entry); the window moves with the best base, so a run of better ones carries
 * it on.
 */
function eacWiden(t: number, m: number, b: number, e: number, eleven: boolean): void {
  // The first nine in one pass (eacErrors), any the moving window reaches past them one at a time.
  const lo = Math.max(0, b - 4), hi = Math.min(255, b + 4);
  eacErrors(lo, hi - lo + 1, t, m, eleven);
  for (let j = 0; j <= hi - lo; j++) widenRow[j] = eacRow[j];
  for (let n = lo; n <= Math.min(255, b + 4); n++) {
    if (n === b) continue;
    const en = n <= hi ? widenRow[n - lo] : eacError(n, t, m, eleven);
    if (en < e) { e = en; b = n; }
  }
  if (e < eacErr) { eacErr = e; eacBase = b; eacMul = m; eacTable = t; }
}

/**
 * The (table, multiplier, base) eacSearch found best, the EAC_WIDENED lowest by error, ascending; only those within
 * EAC_WIDEN_WITHIN times the best are widened (the others moved no test image by 0.001 dB; within 1.25, 0.009 dB).
 */
const EAC_WIDENED = 8, EAC_WIDEN_WITHIN = 1.5;
const widenRow = new Float64Array(9);
const widenErr = new Float64Array(EAC_WIDENED), widenT = new Int32Array(EAC_WIDENED), widenM = new Int32Array(EAC_WIDENED), widenB = new Int32Array(EAC_WIDENED);
let widenN = 0;

function keepToWiden(t: number, m: number, e: number): void {
  if (widenN === EAC_WIDENED && e >= widenErr[EAC_WIDENED - 1]) return;
  let i = widenN < EAC_WIDENED ? widenN++ : EAC_WIDENED - 1;
  while (i > 0 && widenErr[i - 1] > e) {
    widenErr[i] = widenErr[i - 1]; widenT[i] = widenT[i - 1]; widenM[i] = widenM[i - 1]; widenB[i] = widenB[i - 1];
    i--;
  }
  widenErr[i] = e; widenT[i] = t; widenM[i] = m; widenB[i] = eacFound;
}

/** One EAC block of channel `ch` of px at out[o]: RGBA's 8-bit alpha, or R11 (`eleven`). */
function encodeEacBlock(out: Uint8Array, o: number, ch: number, eleven: boolean): void {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < 16; i++) {
    const v = eleven ? (px[i * 4 + ch] * 2047) / 255 : px[i * 4 + ch], whole = Math.floor(v), frac = v - whole;
    eacVal[i] = v;
    eacKey[i] = 2 * whole + (frac >= 0.5 ? 1 : 0); eacFrac[i] = frac;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
    let j = i;
    while (j > 0 && eacSorted[j - 1] > v) { eacSorted[j] = eacSorted[j - 1]; eacKeyS[j] = eacKeyS[j - 1]; eacFracS[j] = eacFracS[j - 1]; j--; }
    eacSorted[j] = v; eacKeyS[j] = eacKey[i]; eacFracS[j] = frac;
  }
  eacErr = Infinity;
  if (lo === hi && !eleven) {
    // One alpha: the base itself, modifier 0 (table 13, index 4).
    eacBase = lo; eacMul = 1; eacTable = 13;
  } else if (lo === hi) {
    // One R11 value: its nearest 11-bit value n as base · 8 + 4 plus a modifier from −4 to 3, unscaled at multiplier 0
    // (table 13 holds −3 to 2, table 6 −4 and 3).
    const n = Math.round(lo), base = eacBaseNear(n, true), m = n - base * 8 - 4;
    eacBase = base; eacMul = 0; eacTable = m === -4 || m === 3 ? 6 : 13;
  } else {
    // For each table, the multipliers within two of the one whose modifiers span the range (R11's 0 is an eighth of 1),
    // and every larger one when the range reaches an end, where clamping lets a wider palette keep its inner values:
    // then centred on those inner values too.
    const top = eleven ? 2047 : 255, ends = lo <= 0 || hi >= top;
    let innerLo = Infinity, innerHi = -Infinity;
    for (let i = 0; i < 16; i++) { const v = eacVal[i]; if (v > 0 && v < top) { if (v < innerLo) innerLo = v; if (v > innerHi) innerHi = v; } }
    // Every table (the likeliest first) at the multipliers about the one that spans the range: from the rounded one on
    // up while that helps, then down while that helps where it rounded up (where it rounded down, the smaller ones won no
    // channel of a noisy normal map; skipping them cost 0.003 dB at most); where the range reaches an end, from below
    // the spanning one up until EAC_PATIENCE in a row have not helped; each from the centred base, its refit and a
    // descent. Then the EAC_WIDENED best (within EAC_WIDEN_WITHIN of the best) widened, and, where the range reaches an
    // end, searched again from the middle of the inner values. R11 stops once its error is at most EAC_EXIT.
    widenN = 0;
    const exit = eleven ? EAC_EXIT : 0, mMin = eleven ? 0 : 1;
    for (let i = 0; i < 16 && eacErr > exit; i++) {
      const t = EAC_ORDER[i], m0 = (hi - lo) / ((EAC_HIGH[t] - EAC_LOW[t]) * (eleven ? 8 : 1));
      if (ends) {
        // Up while one of the last EAC_PATIENCE multipliers helped.
        for (let m = Math.max(mMin, Math.floor(m0) - 1), prev = Infinity, idle = 0; m <= 15 && eacErr > exit && idle < EAC_PATIENCE; m++) {
          const e = eacSearch(t, m, (lo + hi) / 2, eleven);
          keepToWiden(t, m, e);
          if (e < prev) { prev = e; idle = 0; } else idle++;
        }
        continue;
      }
      const r0 = Math.min(15, Math.max(mMin, Math.round(m0))), e0 = eacSearch(t, r0, (lo + hi) / 2, eleven);
      keepToWiden(t, r0, e0);
      for (let m = r0 + 1, prev = e0; m <= 15 && eacErr > exit; m++) {
        const e = eacSearch(t, m, (lo + hi) / 2, eleven);
        keepToWiden(t, m, e);
        if (e >= prev) break;
        prev = e;
      }
      for (let m = r0 - 1, prev = e0; m0 - Math.floor(m0) >= 0.5 && m >= mMin && eacErr > exit; m--) {
        const e = eacSearch(t, m, (lo + hi) / 2, eleven);
        keepToWiden(t, m, e);
        if (e >= prev) break;
        prev = e;
      }
    }
    for (let i = 0, n = widenN; i < n && eacErr > exit && widenErr[i] <= widenErr[0] * EAC_WIDEN_WITHIN; i++) {
      eacWiden(widenT[i], widenM[i], widenB[i], widenErr[i], eleven);
      if (ends && innerLo <= innerHi) {
        const e = eacSearch(widenT[i], widenM[i], (innerLo + innerHi) / 2, eleven);
        eacWiden(widenT[i], widenM[i], eacFound, e, eleven);
      }
    }
  }
  // The indices of the chosen palette.
  const mods = EAC_TABLES[eacTable], top = eleven ? 2047 : 255;
  const scale = eleven ? (eacMul === 0 ? 1 : eacMul * 8) : eacMul, at = eleven ? eacBase * 8 + 4 : eacBase;
  for (let k = 0; k < 8; k++) { const v = at + mods[k] * scale; eacPal[k] = v < 0 ? 0 : v > top ? top : v; }
  for (let i = 0; i < 16; i++) {
    let bestK = 0, bestE = Infinity;
    for (let k = 0; k < 8; k++) { const d = eacPal[k] - eacVal[i], e = d * d; if (e < bestE) { bestE = e; bestK = k; } }
    eacBestIdx[i] = bestK;
  }
  let h = (eacBase << 24) | (eacMul << 20) | (eacTable << 16), l = 0;
  for (let i = 0; i < 16; i++) {
    // Pixel i, texel (i >> 2, i & 3), at bits 47 − 3i to 45 − 3i; pixel f's (i = 5) straddle the two words.
    const k = eacBestIdx[(i & 3) * 4 + (i >> 2)], shift = 45 - 3 * i;
    if (shift >= 32) h |= k << (shift - 32);
    else if (shift <= 29) l |= k << shift;
    else { h |= k >> 2; l |= (k & 3) << 30; }
  }
  h >>>= 0; l >>>= 0;
  out[o] = h >>> 24; out[o + 1] = (h >>> 16) & 255; out[o + 2] = (h >>> 8) & 255; out[o + 3] = h & 255;
  out[o + 4] = l >>> 24; out[o + 5] = (l >>> 16) & 255; out[o + 6] = (l >>> 8) & 255; out[o + 7] = l & 255;
}
