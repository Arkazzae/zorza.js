// Block compression for the GPU-native texture variants of a pack: BC7 for RGBA colour and data, BC5 for the two
// channels of a normal map. Offline, in the packer; the device decodes the blocks when it samples them.
//
// Both formats store 4 × 4 texel blocks of 16 bytes, rows of blocks top to bottom, so a level of w × h texels takes
// ceil(w/4) · ceil(h/4) · 16 bytes. A level smaller than a block (the 2 × 2 and 1 × 1 ends of a mip chain), or the
// right and bottom edge of one whose size is not a multiple of 4, fills the missing texels by repeating the texels
// the block does hold, so that each counts alike in the fit; the device reads only the texels inside the level.
//
// BC7 (BPTC). Each block is encoded in three of its eight modes, and the one with the smallest error is kept:
//   - mode 6: one RGBA line, 7-bit endpoints plus one shared low bit per endpoint, a 4-bit index per texel. The
//     best of the eight for smooth colour, alpha included.
//   - mode 5: an RGB line with 7-bit endpoints and an alpha line with 8-bit endpoints, a 2-bit index per texel for
//     each. Colour and alpha vary independently, which a cut-out edge needs: in mode 6 one index places both.
//   - mode 4: the same split with 5-bit colour and 6-bit alpha endpoints, and a 3-bit index for one of the two:
//     for alpha, a soft rim beside flat colour; for colour, a gradient beside flat alpha.
//   Modes 5 and 4 may also rotate: swap alpha with R, G or B, so that one colour channel gets indices of its own. A
//   block whose channels vary apart (red across it, green down it, as in metallic-roughness data and small mips)
//   loses one of them on a single line; rotated, the line carries two and the scalar the third. Tried for opaque and
//   empty blocks, whose alpha (255 or 0) the colour line then keeps exactly. Blocks of three or more unrelated
//   colours need the partitioned modes (0 to 3 and 7), which this encoder does not use.
// The endpoints start at the ends of the block's principal axis (power iteration on its covariance) and are refit by
// least squares to the indices they produced, twice; every candidate is scored with the exact decoded texels. The
// error is the squared difference of the stored bytes, so an sRGB texture is matched in its own encoding, as the
// device interpolates it, and an alpha difference counts ALPHA_WEIGHT times a colour one. Where a block's alpha is
// one value (an opaque or empty block) only encodings that keep it exactly are taken: an opaque texture stays opaque.
//
// BC5 (RGTC2): R and G, each an independent BC4 block: two 8-bit endpoints and a 3-bit index per texel, either eight
// values between the endpoints or six plus exact 0 and 255. The engine's normal maps store X and Y and reconstruct Z
// (shaders/forward.wgsl.ts), so the third channel is not needed.
//
// Reference: the BC7 and BC4/BC5 sections of the Khronos Data Format Specification 1.3.

import { fail } from '../core/assert.ts';

/** How much an alpha error counts against a colour error of the same size. */
const ALPHA_WEIGHT = 2;

/** Interpolation weights out of 64 for 2-, 3- and 4-bit indices. */
const WEIGHTS: readonly (readonly number[])[] = [
  [], [],
  [0, 21, 43, 64],
  [0, 9, 18, 27, 37, 46, 55, 64],
  [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64],
];
const W4 = WEIGHTS[4];

/** For t = 0..64 along the line, the 4-bit index whose weight is nearest. */
const NEAREST4 = new Uint8Array(65);
for (let t = 0; t <= 64; t++) {
  let best = 0;
  for (let k = 1; k < 16; k++) if (Math.abs(W4[k] - t) < Math.abs(W4[best] - t)) best = k;
  NEAREST4[t] = best;
}

/** A BC7 mode that splits colour from alpha: mode 5, or mode 4 with its 3-bit index on alpha or on colour. */
interface Split {
  readonly mode: 4 | 5;
  /** Mode 4's index selection bit: 0 when the 2-bit indices place colour. */
  readonly indexMode: 0 | 1;
  readonly colourBits: number;
  readonly alphaBits: number;
  readonly colourIndexBits: number;
  readonly alphaIndexBits: number;
}
const SPLITS: readonly Split[] = [
  { mode: 5, indexMode: 0, colourBits: 7, alphaBits: 8, colourIndexBits: 2, alphaIndexBits: 2 },
  { mode: 4, indexMode: 0, colourBits: 5, alphaBits: 6, colourIndexBits: 2, alphaIndexBits: 3 },
  { mode: 4, indexMode: 1, colourBits: 5, alphaBits: 6, colourIndexBits: 3, alphaIndexBits: 2 },
];

// Scratch for one block (no allocation per block).
const px = new Int32Array(64);
const mean = new Float64Array(4), axis = new Float64Array(4), cov = new Float64Array(16), tmp = new Float64Array(4);
const lo = new Float64Array(4), hi = new Float64Array(4), pcaLo = new Float64Array(3), pcaHi = new Float64Array(3);
const pal = new Int32Array(64);
/** The block's alpha when all 16 texels share it, else −1. */
let flatAlpha = -1;
// Mode 6: endpoint bytes (RGBA of endpoint 0, then of endpoint 1) and indices; the best so far.
const end6 = new Int32Array(8), best6 = new Int32Array(8), idx6 = new Uint8Array(16), bestIdx6 = new Uint8Array(16);
// Split modes: colour codes (R0 G0 B0 R1 G1 B1 as quantised codes), alpha codes, indices; the best so far.
const cCode = new Int32Array(6), aCode = new Int32Array(2), cIdx = new Uint8Array(16), aIdx = new Uint8Array(16);
const sCode = new Int32Array(6), sAlpha = new Int32Array(2), sCIdx = new Uint8Array(16), sAIdx = new Uint8Array(16);
const bCode = new Int32Array(6), bAlpha = new Int32Array(2), bCIdx = new Uint8Array(16), bAIdx = new Uint8Array(16);
let bSplit: Split = SPLITS[0];
/** The best split's rotation: 0, or 1 to 3 for alpha swapped with R, G or B. */
let bRotation = 0;

/** BC7 blocks of an RGBA8 image (4 bytes per texel, rows top to bottom). */
export function encodeBc7(rgba: Uint8Array, width: number, height: number): Uint8Array {
  checkImage(rgba, width, height, 'encodeBc7');
  const bw = Math.ceil(width / 4), bh = Math.ceil(height / 4);
  const out = new Uint8Array(bw * bh * 16);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      gather(rgba, width, height, bx, by);
      const o = (by * bw + bx) * 16;
      const e6 = mode6();
      if (e6 === 0) { writeMode6(out, o); continue; }
      let eSplit = Infinity;
      principal(3);
      pcaLo.set(lo.subarray(0, 3)); pcaHi.set(hi.subarray(0, 3));
      for (const split of SPLITS) {
        const e = encodeSplit(split, false);
        if (e < eSplit) {
          eSplit = e; bSplit = split; bRotation = 0;
          bCode.set(sCode); bAlpha.set(sAlpha); bCIdx.set(sCIdx); bAIdx.set(sAIdx);
        }
      }
      // An error under one unit per texel is left as it is.
      const off = eSplit > 16 && (flatAlpha === 0 || flatAlpha === 255) ? rotationChannel() : -1;
      if (off >= 0) {
        swapAlpha(off);
        principal(3);
        pcaLo.set(lo.subarray(0, 3)); pcaHi.set(hi.subarray(0, 3));
        for (const split of SPLITS) {
          const e = encodeSplit(split, true);
          if (e < eSplit) {
            eSplit = e; bSplit = split; bRotation = off + 1;
            bCode.set(sCode); bAlpha.set(sAlpha); bCIdx.set(sCIdx); bAIdx.set(sAIdx);
          }
        }
        // px keeps the swapped block: nothing reads it again before the next block is gathered.
      }
      if (eSplit < e6) writeSplit(out, o); else writeMode6(out, o);
    }
  }
  return out;
}

/** BC5 blocks of the R and G channels of an RGBA8 image (4 bytes per texel; B and A are not read). */
export function encodeBc5(rgba: Uint8Array, width: number, height: number): Uint8Array {
  checkImage(rgba, width, height, 'encodeBc5');
  const bw = Math.ceil(width / 4), bh = Math.ceil(height / 4);
  const out = new Uint8Array(bw * bh * 16);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      gather(rgba, width, height, bx, by);
      const o = (by * bw + bx) * 16;
      encodeBc4(out, o, 0);
      encodeBc4(out, o + 8, 1);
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

/** The 16 texels of block (bx, by) into px, the block's own texels repeated past the image's edge; flatAlpha. */
function gather(rgba: Uint8Array, width: number, height: number, bx: number, by: number): void {
  const w = Math.min(4, width - bx * 4), h = Math.min(4, height - by * 4);
  for (let y = 0; y < 4; y++) {
    const sy = by * 4 + (y % h);
    for (let x = 0; x < 4; x++) {
      const s = (sy * width + bx * 4 + (x % w)) * 4, d = (y * 4 + x) * 4;
      px[d] = rgba[s]; px[d + 1] = rgba[s + 1]; px[d + 2] = rgba[s + 2]; px[d + 3] = rgba[s + 3];
    }
  }
  flatAlpha = px[3];
  for (let i = 1; i < 16; i++) if (px[i * 4 + 3] !== flatAlpha) { flatAlpha = -1; break; }
}

/**
 * After principal(3), from its covariance: the colour channel to give indices of its own, the one that leaves the
 * other two nearest a line (the smaller eigenvalue of their covariance, the squared distance a line through them
 * leaves, least).
 */
function rotationChannel(): number {
  let best = 0, bestLeft = Infinity;
  for (let c = 0; c < 3; c++) {
    const a = c === 0 ? 1 : 0, b = c === 2 ? 1 : 2;
    const aa = cov[a * 5], bb = cov[b * 5], ab = cov[a * 4 + b];
    const left = (aa + bb) / 2 - Math.sqrt(((aa - bb) / 2) ** 2 + ab * ab);
    if (left < bestLeft) { bestLeft = left; best = c; }
  }
  return best;
}

/** Swaps alpha with channel c (0 to 2) in every texel of the block: rotation c + 1 of modes 4 and 5. */
function swapAlpha(c: number): void {
  for (let i = 0; i < 16; i++) { const t = px[i * 4 + c]; px[i * 4 + c] = px[i * 4 + 3]; px[i * 4 + 3] = t; }
}

/**
 * The block's principal axis over its first `n` channels: the ends of the texels' projections on it into lo and hi
 * (both the mean when every texel is the same).
 */
function principal(n: number): void {
  for (let c = 0; c < n; c++) {
    let s = 0;
    for (let i = 0; i < 16; i++) s += px[i * 4 + c];
    mean[c] = s / 16;
  }
  cov.fill(0);
  for (let i = 0; i < 16; i++) {
    for (let c = 0; c < n; c++) {
      const dc = px[i * 4 + c] - mean[c];
      for (let d = c; d < n; d++) cov[c * 4 + d] += dc * (px[i * 4 + d] - mean[d]);
    }
  }
  for (let c = 0; c < n; c++) for (let d = 0; d < c; d++) cov[c * 4 + d] = cov[d * 4 + c];
  // Start from the row of largest norm (never orthogonal to the dominant axis unless the block is flat).
  let row = 0, rowNorm = -1;
  for (let c = 0; c < n; c++) {
    let s = 0;
    for (let d = 0; d < n; d++) s += cov[c * 4 + d] * cov[c * 4 + d];
    if (s > rowNorm) { rowNorm = s; row = c; }
  }
  if (rowNorm <= 1e-12) {
    for (let c = 0; c < n; c++) lo[c] = hi[c] = mean[c];
    return;
  }
  for (let c = 0; c < n; c++) axis[c] = cov[row * 4 + c];
  for (let it = 0; it < 8; it++) {
    let len = 0;
    for (let c = 0; c < n; c++) {
      let s = 0;
      for (let d = 0; d < n; d++) s += cov[c * 4 + d] * axis[d];
      tmp[c] = s; len += s * s;
    }
    len = Math.sqrt(len);
    if (len === 0) break;
    for (let c = 0; c < n; c++) axis[c] = tmp[c] / len;
  }
  let tMin = Infinity, tMax = -Infinity;
  for (let i = 0; i < 16; i++) {
    let t = 0;
    for (let c = 0; c < n; c++) t += (px[i * 4 + c] - mean[c]) * axis[c];
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
  }
  for (let c = 0; c < n; c++) {
    lo[c] = clamp255(mean[c] + tMin * axis[c]);
    hi[c] = clamp255(mean[c] + tMax * axis[c]);
  }
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/** Least-squares endpoints for the indices `ids` (weights `w`) over channels first..first+n−1 into lo/hi. */
function refit(ids: Uint8Array, w: readonly number[], n: number, first: number): boolean {
  let aa = 0, ab = 0, bb = 0;
  for (let i = 0; i < 16; i++) {
    const b = w[ids[i]] / 64, a = 1 - b;
    aa += a * a; ab += a * b; bb += b * b;
  }
  const det = aa * bb - ab * ab;
  if (Math.abs(det) < 1e-9) return false;
  for (let c = 0; c < n; c++) {
    let ax = 0, bx = 0;
    for (let i = 0; i < 16; i++) {
      const b = w[ids[i]] / 64, x = px[i * 4 + first + c];
      ax += (1 - b) * x; bx += b * x;
    }
    lo[first + c] = clamp255((bb * ax - ab * bx) / det);
    hi[first + c] = clamp255((aa * bx - ab * ax) / det);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Mode 6

/** Endpoints lo/hi quantised with low bits p0/p1 into end6. */
function quantise6(p0: number, p1: number): void {
  for (let c = 0; c < 4; c++) {
    end6[c] = Math.min(127, Math.max(0, Math.round((lo[c] - p0) / 2))) * 2 + p0;
    end6[4 + c] = Math.min(127, Math.max(0, Math.round((hi[c] - p1) / 2))) * 2 + p1;
  }
}

/** Indices into idx6 for the endpoints in end6; returns the weighted error. */
function assign6(): number {
  let dd = 0;
  for (let c = 0; c < 4; c++) {
    const d = end6[4 + c] - end6[c];
    dd += d * d;
    for (let k = 0; k < 16; k++) pal[k * 4 + c] = ((64 - W4[k]) * end6[c] + W4[k] * end6[4 + c] + 32) >> 6;
  }
  let err = 0;
  for (let i = 0; i < 16; i++) {
    let k0 = 0;
    if (dd > 0) {
      let t = 0;
      for (let c = 0; c < 4; c++) t += (px[i * 4 + c] - end6[c]) * (end6[4 + c] - end6[c]);
      k0 = NEAREST4[Math.min(64, Math.max(0, Math.round((t / dd) * 64)))];
    }
    let bestK = k0, bestE = Infinity;
    for (let k = Math.max(0, k0 - 1); k <= Math.min(15, k0 + 1); k++) {
      let e = 0;
      for (let c = 0; c < 3; c++) { const d = pal[k * 4 + c] - px[i * 4 + c]; e += d * d; }
      const da = pal[k * 4 + 3] - px[i * 4 + 3];
      e += ALPHA_WEIGHT * da * da;
      if (e < bestE) { bestE = e; bestK = k; }
    }
    idx6[i] = bestK;
    err += bestE;
  }
  return err;
}

/** The best of the low-bit choices for lo/hi; keeps the best block so far in best6/bestIdx6. */
function tryEndpoints6(bestErr: number): number {
  for (let p = 0; p < 4; p++) {
    const p0 = p & 1, p1 = p >> 1;
    // A flat alpha is kept by low bits of its own parity: both endpoints then store it, and every index decodes it.
    if (flatAlpha >= 0 && (p0 !== (flatAlpha & 1) || p1 !== (flatAlpha & 1))) continue;
    quantise6(p0, p1);
    const e = assign6();
    if (e < bestErr) { bestErr = e; best6.set(end6); bestIdx6.set(idx6); }
  }
  return bestErr;
}

function mode6(): number {
  principal(4);
  let err = tryEndpoints6(Infinity);
  for (let it = 0; it < 2 && err > 0; it++) {
    if (!refit(bestIdx6, W4, 4, 0)) break;
    err = tryEndpoints6(err);
  }
  return err;
}

function writeMode6(out: Uint8Array, o: number): void {
  // The first texel's index has an implicit 0 top bit: swap the endpoints when it would need a 1.
  if (bestIdx6[0] >= 8) {
    for (let c = 0; c < 4; c++) { const t = best6[c]; best6[c] = best6[4 + c]; best6[4 + c] = t; }
    for (let i = 0; i < 16; i++) bestIdx6[i] = 15 - bestIdx6[i];
  }
  const w = beginBlock(out, o);
  w.put(1 << 6, 7);
  for (let c = 0; c < 4; c++) { w.put(best6[c] >> 1, 7); w.put(best6[4 + c] >> 1, 7); }
  w.put(best6[0] & 1, 1);
  w.put(best6[4] & 1, 1);
  w.put(bestIdx6[0], 3);
  for (let i = 1; i < 16; i++) w.put(bestIdx6[i], 4);
}

// ---------------------------------------------------------------------------
// Modes 5 and 4 (rotation 0: colour in RGB, alpha on its own; rotated: px with alpha swapped into one of RGB)

/** A `bits`-bit endpoint code expanded to 8 bits by repeating its top bits. */
function expand(q: number, bits: number): number {
  return bits === 8 ? q : (q << (8 - bits)) | (q >> (2 * bits - 8));
}

/** The `bits`-bit code whose expansion is nearest to v. */
function nearestCode(v: number, bits: number): number {
  const max = (1 << bits) - 1, q = Math.round((v * max) / 255);
  let best = q, bestD = Infinity;
  for (let k = Math.max(0, q - 1); k <= Math.min(max, q + 1); k++) {
    const d = Math.abs(expand(k, bits) - v);
    if (d < bestD) { bestD = d; best = k; }
  }
  return best;
}

/** Colour indices into cIdx for the codes in cCode; returns the RGB squared error. */
function assignColour(bits: number, indexBits: number): number {
  const w = WEIGHTS[indexBits], n = w.length;
  for (let c = 0; c < 3; c++) {
    const a = expand(cCode[c], bits), b = expand(cCode[3 + c], bits);
    for (let k = 0; k < n; k++) pal[k * 4 + c] = ((64 - w[k]) * a + w[k] * b + 32) >> 6;
  }
  let err = 0;
  for (let i = 0; i < 16; i++) {
    let bestK = 0, bestE = Infinity;
    for (let k = 0; k < n; k++) {
      let e = 0;
      for (let c = 0; c < 3; c++) { const d = pal[k * 4 + c] - px[i * 4 + c]; e += d * d; }
      if (e < bestE) { bestE = e; bestK = k; }
    }
    cIdx[i] = bestK;
    err += bestE;
  }
  return err;
}

/** Alpha indices into aIdx for the codes in aCode; returns the alpha squared error. */
function assignAlpha(bits: number, indexBits: number): number {
  const w = WEIGHTS[indexBits], n = w.length, a = expand(aCode[0], bits), b = expand(aCode[1], bits);
  for (let k = 0; k < n; k++) pal[k * 4 + 3] = ((64 - w[k]) * a + w[k] * b + 32) >> 6;
  let err = 0;
  for (let i = 0; i < 16; i++) {
    let bestK = 0, bestE = Infinity;
    for (let k = 0; k < n; k++) {
      const d = pal[k * 4 + 3] - px[i * 4 + 3], e = d * d;
      if (e < bestE) { bestE = e; bestK = k; }
    }
    aIdx[i] = bestK;
    err += bestE;
  }
  return err;
}

/**
 * A block of one colour: the index and, per channel, the pair of codes that interpolate nearest to it with that index
 * (two codes either side of a value they cannot store exactly meet it in between). Into sCode and sCIdx; returns the
 * RGB squared error.
 */
function flatColour(bits: number, indexBits: number): number {
  const w = WEIGHTS[indexBits], max = (1 << bits) - 1;
  let bestErr = Infinity;
  for (let k = 0; k < w.length; k++) {
    let err = 0;
    for (let c = 0; c < 3; c++) {
      const v = px[c], q = nearestCode(v, bits);
      let bestD = Infinity;
      for (let q0 = Math.max(0, q - 2); q0 <= Math.min(max, q + 2); q0++) {
        for (let q1 = Math.max(0, q - 2); q1 <= Math.min(max, q + 2); q1++) {
          const d = Math.abs((((64 - w[k]) * expand(q0, bits) + w[k] * expand(q1, bits) + 32) >> 6) - v);
          if (d < bestD) { bestD = d; cCode[c] = q0; cCode[3 + c] = q1; }
        }
      }
      err += bestD * bestD;
    }
    if (err < bestErr) { bestErr = err; sCode.set(cCode); sCIdx.fill(k); }
  }
  return bestErr;
}

/**
 * One split mode for the block: codes and indices into sCode, sAlpha, sCIdx, sAIdx; returns the weighted error. Rotated,
 * the scalar channel holds a colour channel, which counts as colour, and the alpha in the line is 255 or 0 throughout,
 * which its endpoints store exactly.
 */
function encodeSplit(s: Split, rotated: boolean): number {
  // Colour: from the RGB principal axis, then two least-squares refits; for one colour, the nearest it can store.
  lo.set(pcaLo); hi.set(pcaHi);
  let colourErr = Infinity;
  let flat = true;
  for (let i = 1; i < 16 && flat; i++) flat = px[i * 4] === px[0] && px[i * 4 + 1] === px[1] && px[i * 4 + 2] === px[2];
  if (flat) colourErr = flatColour(s.colourBits, s.colourIndexBits);
  else for (let it = 0; it < 3; it++) {
    for (let c = 0; c < 3; c++) { cCode[c] = nearestCode(lo[c], s.colourBits); cCode[3 + c] = nearestCode(hi[c], s.colourBits); }
    const e = assignColour(s.colourBits, s.colourIndexBits);
    if (e < colourErr) { colourErr = e; sCode.set(cCode); sCIdx.set(cIdx); }
    if (colourErr === 0 || !refit(sCIdx, WEIGHTS[s.colourIndexBits], 3, 0)) break;
  }
  // Alpha: from its range, then two least-squares refits.
  let aMin = 255, aMax = 0;
  for (let i = 0; i < 16; i++) { const a = px[i * 4 + 3]; if (a < aMin) aMin = a; if (a > aMax) aMax = a; }
  lo[3] = aMin; hi[3] = aMax;
  let alphaErr = Infinity;
  for (let it = 0; it < 3; it++) {
    aCode[0] = nearestCode(lo[3], s.alphaBits); aCode[1] = nearestCode(hi[3], s.alphaBits);
    const e = assignAlpha(s.alphaBits, s.alphaIndexBits);
    if (e < alphaErr) { alphaErr = e; sAlpha.set(aCode); sAIdx.set(aIdx); }
    if (alphaErr === 0 || !refit(sAIdx, WEIGHTS[s.alphaIndexBits], 1, 3)) break;
  }
  if (rotated) return colourErr + alphaErr;
  if (flatAlpha >= 0 && alphaErr > 0) return Infinity;
  return colourErr + ALPHA_WEIGHT * alphaErr;
}

function writeSplit(out: Uint8Array, o: number): void {
  const s = bSplit, cTop = 1 << (s.colourIndexBits - 1), aTop = 1 << (s.alphaIndexBits - 1);
  // Each index set's first texel has an implicit 0 top bit: swap that set's endpoints when it would need a 1.
  if (bCIdx[0] >= cTop) {
    for (let c = 0; c < 3; c++) { const t = bCode[c]; bCode[c] = bCode[3 + c]; bCode[3 + c] = t; }
    for (let i = 0; i < 16; i++) bCIdx[i] = 2 * cTop - 1 - bCIdx[i];
  }
  if (bAIdx[0] >= aTop) {
    const t = bAlpha[0]; bAlpha[0] = bAlpha[1]; bAlpha[1] = t;
    for (let i = 0; i < 16; i++) bAIdx[i] = 2 * aTop - 1 - bAIdx[i];
  }
  const w = beginBlock(out, o);
  w.put(1 << s.mode, s.mode + 1);
  w.put(bRotation, 2);
  if (s.mode === 4) w.put(s.indexMode, 1);
  for (let c = 0; c < 3; c++) { w.put(bCode[c], s.colourBits); w.put(bCode[3 + c], s.colourBits); }
  w.put(bAlpha[0], s.alphaBits); w.put(bAlpha[1], s.alphaBits);
  // The 2-bit set first, then the other (mode 5: colour then alpha; mode 4: as its index mode says).
  const colourFirst = s.mode === 5 || s.indexMode === 0;
  writeIndices(w, colourFirst ? bCIdx : bAIdx, colourFirst ? s.colourIndexBits : s.alphaIndexBits);
  writeIndices(w, colourFirst ? bAIdx : bCIdx, colourFirst ? s.alphaIndexBits : s.colourIndexBits);
}

function writeIndices(w: BitWriter, ids: Uint8Array, bits: number): void {
  w.put(ids[0], bits - 1);
  for (let i = 1; i < 16; i++) w.put(ids[i], bits);
}

// ---------------------------------------------------------------------------
// BC4 (one channel of BC5)

const bc4Pal = new Float64Array(8), bc4Idx = new Uint8Array(16), bc4Best = new Uint8Array(16);

/** BC4's eight decoded values for endpoints e0, e1: exact, before any rounding by the device. */
function bc4Palette(e0: number, e1: number): void {
  bc4Pal[0] = e0; bc4Pal[1] = e1;
  if (e0 > e1) {
    for (let k = 2; k < 8; k++) bc4Pal[k] = ((8 - k) * e0 + (k - 1) * e1) / 7;
  } else {
    for (let k = 2; k < 6; k++) bc4Pal[k] = ((6 - k) * e0 + (k - 1) * e1) / 5;
    bc4Pal[6] = 0; bc4Pal[7] = 255;
  }
}

function bc4Assign(channel: number): number {
  let err = 0;
  for (let i = 0; i < 16; i++) {
    const v = px[i * 4 + channel];
    let bestK = 0, bestE = Infinity;
    for (let k = 0; k < 8; k++) {
      const d = bc4Pal[k] - v, e = d * d;
      if (e < bestE) { bestE = e; bestK = k; }
    }
    bc4Idx[i] = bestK;
    err += bestE;
  }
  return err;
}

let bc4E0 = 0, bc4E1 = 0, bc4Err = Infinity;

function bc4Consider(e0: number, e1: number, channel: number): void {
  bc4Palette(e0, e1);
  const e = bc4Assign(channel);
  if (e < bc4Err) { bc4Err = e; bc4E0 = e0; bc4E1 = e1; bc4Best.set(bc4Idx); }
}

function encodeBc4(out: Uint8Array, o: number, channel: number): void {
  let mn = 255, mx = 0, mnIn = 255, mxIn = 0;
  for (let i = 0; i < 16; i++) {
    const v = px[i * 4 + channel];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
    if (v > 0 && v < 255) { if (v < mnIn) mnIn = v; if (v > mxIn) mxIn = v; }
  }
  bc4Err = Infinity;
  if (mn === mx) bc4Consider(mn, mn, channel);
  else {
    // Eight values between the ends, the ends pulled in by up to two steps each.
    for (let a = 0; a <= 2; a++) for (let b = 0; b <= 2; b++) if (mx - a > mn + b) bc4Consider(mx - a, mn + b, channel);
    // Six values between the inner ends, with 0 and 255 exact.
    if (mnIn <= mxIn) bc4Consider(mnIn, mxIn, channel);
  }
  out[o] = bc4E0; out[o + 1] = bc4E1;
  const w = beginBlock(out, o + 2);
  for (let i = 0; i < 16; i++) w.put(bc4Best[i], 3);
}

// ---------------------------------------------------------------------------
// Bits, least significant first

interface BitWriter { put(value: number, bits: number): void }
const writer: { out: Uint8Array; byte: number; bit: number } = { out: new Uint8Array(0), byte: 0, bit: 0 };
const bitWriter: BitWriter = {
  put(value: number, bits: number): void {
    for (let i = 0; i < bits; i++) {
      if ((value >> i) & 1) writer.out[writer.byte] |= 1 << writer.bit;
      if (++writer.bit === 8) { writer.bit = 0; writer.byte++; }
    }
  },
};

function beginBlock(out: Uint8Array, o: number): BitWriter {
  writer.out = out; writer.byte = o; writer.bit = 0;
  return bitWriter;
}
