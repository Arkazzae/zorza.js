// Image measures the TAA and SSR check pages share (examples/taa-check, examples/ssr-check), on RGBA8 readbacks of
// display (sRGB) values, `w` × `h`. They are plain functions over arrays, so test/render/temporal-measures.test.ts
// checks them in Node.
//
// The supersampled reference (55's TAA/SSR contract v1): the same scene drawn with TAA off on a k× larger canvas
// (maxDpr 1, renderScale 1, the same camera, the same fixed-step timeline, dither 0, grain 0), averaged k × k down to
// the output size. The average is taken in linear light, as a resolve averages light: each byte decoded from sRGB,
// averaged, encoded again and rounded. Alpha averages as it is (coverage).

const DECODE = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  DECODE[i] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** sRGB encoding of linear `c` (0…1) to a byte, rounded. */
export function encodeSrgbByte(c: number): number {
  const v = Math.min(Math.max(c, 0), 1);
  const s = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
  return Math.round(s * 255);
}

/** Linear value of an sRGB byte. */
export function decodeSrgbByte(b: number): number {
  return DECODE[b];
}

/** `src` (`k·w` × `k·h`) averaged over k × k blocks in linear light into `w` × `h`. */
export function boxDownsample(src: ArrayLike<number>, w: number, h: number, k: number): Uint8ClampedArray {
  const sw = w * k, out = new Uint8ClampedArray(w * h * 4), n = k * k;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < k; dy++) {
        for (let dx = 0; dx < k; dx++) {
          const i = ((y * k + dy) * sw + x * k + dx) * 4;
          r += DECODE[src[i]]; g += DECODE[src[i + 1]]; b += DECODE[src[i + 2]]; a += src[i + 3];
        }
      }
      const o = (y * w + x) * 4;
      out[o] = encodeSrgbByte(r / n); out[o + 1] = encodeSrgbByte(g / n); out[o + 2] = encodeSrgbByte(b / n); out[o + 3] = Math.round(a / n);
    }
  }
  return out;
}

/** Largest channel difference (RGB) at pixel p of two images. */
export function pixelDiff(a: ArrayLike<number>, b: ArrayLike<number>, p: number): number {
  const i = p * 4;
  return Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
}

/** Per pixel, the largest RGB range of its 3 × 3 neighbourhood (clamped at the borders). */
export function neighbourhoodRange(img: ArrayLike<number>, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let range = 0;
      for (let k = 0; k < 3; k++) {
        let lo = 255, hi = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = Math.min(w - 1, Math.max(0, x + dx)), yy = Math.min(h - 1, Math.max(0, y + dy));
            const v = img[(yy * w + xx) * 4 + k];
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
        range = Math.max(range, hi - lo);
      }
      out[y * w + x] = range;
    }
  }
  return out;
}

/** Pixels where `a` and `b` differ by more than `threshold` in some channel: what an object covers, against the image without it. */
export function differenceMask(a: ArrayLike<number>, b: ArrayLike<number>, w: number, h: number, threshold: number): Uint8Array {
  const m = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) if (pixelDiff(a, b, p) > threshold) m[p] = 1;
  return m;
}

/** `mask` grown by `r` pixels (Chebyshev distance). */
export function dilate(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -r; dx <= r; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < w) out[yy * w + xx] = 1;
        }
      }
    }
  }
  return out;
}

export function countMask(mask: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < mask.length; i++) n += mask[i];
  return n;
}

/**
 * The trail check of a moving object over newly uncovered pixels. `uncovered` marks pixels the object covered in an
 * earlier reference frame of the window and does not cover now (its coverage dilated by `margin`, which holds the
 * edge the current frame's antialiasing and jitter blur); `range` is the reference's 3 × 3 neighbourhood range now.
 *
 * Derivation (src/render/taa-math.ts, step 4): the resolve clips history into the current 3 × 3 neighbourhood's box,
 * widened to hold the pixel's own colour. Where that neighbourhood shows the background alone (its range at most
 * `flat`), the box is the background's colour, so nothing of the object survives in history: the TAA pixel must equal
 * the reference there, within the neighbourhood's range plus `slack` steps (one for each image's rounding). Pixels
 * whose neighbourhood still holds an edge are counted (`edgeUncovered`) but not judged: the box admits the edge's colours.
 */
export function trailCheck(
  taa: ArrayLike<number>, ref: ArrayLike<number>, uncovered: Uint8Array, range: Uint8Array, w: number, h: number,
  flat: number, slack: number,
): { judged: number; trail: number; worst: number; edgeUncovered: number; at: string } {
  let judged = 0, trail = 0, worst = 0, edgeUncovered = 0, at = '';
  for (let p = 0; p < w * h; p++) {
    if (!uncovered[p]) continue;
    if (range[p] > flat) { edgeUncovered++; continue; }
    judged++;
    const d = pixelDiff(taa, ref, p), allowed = range[p] + slack;
    worst = Math.max(worst, d - range[p]);
    if (d > allowed) {
      trail++;
      if (at.length < 160) {
        const i = p * 4;
        at += `${p % w},${(p / w) | 0}:${taa[i]},${taa[i + 1]},${taa[i + 2]}/${ref[i]},${ref[i + 1]},${ref[i + 2]} `;
      }
    }
  }
  return { judged, trail, worst, edgeUncovered, at };
}

/** Rec. 709 luma of pixel p, 0–255. */
export function luma(img: ArrayLike<number>, p: number): number {
  const i = p * 4;
  return 0.2126 * img[i] + 0.7152 * img[i + 1] + 0.0722 * img[i + 2];
}

/**
 * Temporal shimmer against a reference sequence: over the pixels of `mask`, the mean of |Δtest − Δref|, where Δ is a
 * pixel's luma change from one frame to the next. A slow pan changes an edge pixel smoothly in the reference; an
 * aliased edge flickers instead, which the difference of the two changes counts. Frames pair up by index.
 */
export function shimmer(test: readonly ArrayLike<number>[], ref: readonly ArrayLike<number>[], mask: Uint8Array): number {
  let sum = 0, n = 0;
  for (let f = 1; f < Math.min(test.length, ref.length); f++) {
    for (let p = 0; p < mask.length; p++) {
      if (!mask[p]) continue;
      const dt = luma(test[f], p) - luma(test[f - 1], p), dr = luma(ref[f], p) - luma(ref[f - 1], p);
      sum += Math.abs(dt - dr);
      n++;
    }
  }
  return n > 0 ? sum / n : 0;
}

/** Sum of the absolute luma differences to the right and below neighbours: how much detail an image holds. */
export function gradientEnergy(img: ArrayLike<number>, w: number, h: number, mask?: Uint8Array): number {
  let e = 0;
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const p = y * w + x;
      if (mask && !mask[p]) continue;
      const l = luma(img, p);
      e += Math.abs(luma(img, p + 1) - l) + Math.abs(luma(img, p + w) - l);
    }
  }
  return e;
}

/** Mean absolute channel difference (RGB) over `mask` (all pixels without one). */
export function meanAbsError(a: ArrayLike<number>, b: ArrayLike<number>, mask?: Uint8Array): number {
  let sum = 0, n = 0;
  for (let p = 0; p * 4 < a.length; p++) {
    if (mask && !mask[p]) continue;
    const i = p * 4;
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    n += 3;
  }
  return n > 0 ? sum / n : 0;
}

/** Intersection over union of two masks (1 when both are empty). */
export function maskIoU(a: Uint8Array, b: Uint8Array): number {
  let inter = 0, union = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] && b[i]) inter++;
    if (a[i] || b[i]) union++;
  }
  return union === 0 ? 1 : inter / union;
}

/** Pixels of `mask` with a 4-neighbour outside it (or at the image border). */
export function boundaryCount(mask: Uint8Array, w: number, h: number): number {
  let n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!mask[p]) continue;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !mask[p - 1] || !mask[p + 1] || !mask[p - w] || !mask[p + w]) n++;
    }
  }
  return n;
}

/**
 * The least IoU two masks of one shape may have when their boundaries differ by up to `band` pixels each way
 * (rasterisation against an analytic expectation): area A and boundary P give at worst (A − band·P) / (A + band·P).
 */
export function iouFloor(mask: Uint8Array, w: number, h: number, band: number): number {
  const a = countMask(mask), p = boundaryCount(mask, w, h) * band;
  return a === 0 ? 1 : Math.max(0, (a - p) / (a + p));
}

/** Centre of a mask's pixels (pixel centres), or null when empty. */
export function centroid(mask: Uint8Array, w: number): [number, number] | null {
  let sx = 0, sy = 0, n = 0;
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    sx += (p % w) + 0.5; sy += ((p / w) | 0) + 0.5; n++;
  }
  return n === 0 ? null : [sx / n, sy / n];
}

/** Inverse of a column-major 4 × 4 matrix into `out` (unchanged when singular); returns whether it was invertible. */
export function invert4(m: ArrayLike<number>, out: Float64Array | number[]): boolean {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = Array.from({ length: 16 }, (_, i) => m[i]);
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12, b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (det === 0) return false;
  const d = 1 / det;
  const r = [
    a11 * b11 - a12 * b10 + a13 * b09, a02 * b10 - a01 * b11 - a03 * b09, a31 * b05 - a32 * b04 + a33 * b03, a22 * b04 - a21 * b05 - a23 * b03,
    a12 * b08 - a10 * b11 - a13 * b07, a00 * b11 - a02 * b08 + a03 * b07, a32 * b02 - a30 * b05 - a33 * b01, a20 * b05 - a22 * b02 + a23 * b01,
    a10 * b10 - a11 * b08 + a13 * b06, a01 * b08 - a00 * b10 - a03 * b06, a30 * b04 - a31 * b02 + a33 * b00, a21 * b02 - a20 * b04 - a23 * b00,
    a11 * b07 - a10 * b09 - a12 * b06, a00 * b09 - a01 * b07 + a02 * b06, a31 * b01 - a30 * b03 - a32 * b00, a20 * b03 - a21 * b01 + a22 * b00,
  ];
  for (let i = 0; i < 16; i++) out[i] = r[i] * d;
  return true;
}

/** Where a world point is drawn by a column-major view-projection on a `w` × `h` target: pixels from the top left. */
export function projectToPixels(vp: ArrayLike<number>, x: number, y: number, z: number, w: number, h: number): [number, number] | null {
  const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
  const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
  const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
  if (cw <= 0) return null;
  return [(cx / cw * 0.5 + 0.5) * w, (0.5 - cy / cw * 0.5) * h];
}

/** Side of the local measure's square tiles, and the luma above which a pixel counts as drawn (bench/quality/metrics.ts). */
export const RGB_TILE = 32;
export const RGB_LIT_LUMA = 12;
/** The release's display-RGB limits (plan-0.6.0 "Visual parity"; bench/quality/look-parity.ts). */
export const RGB_LIMITS = { mean: 6.17, local: 18.46 } as const;

/**
 * The glTF quality suite's display-RGB measures of two RGBA readbacks, as bench/quality/metrics.ts comparePictures
 * takes them (examples may not import bench/): `mean`, the mean absolute channel difference over the pixels lit
 * (luma above RGB_LIT_LUMA) in either image, and `local`, the highest mean absolute channel difference of any
 * RGB_TILE × RGB_TILE tile, over all its pixels, leaving out slivers smaller than half a tile at the right and bottom.
 */
export function displayRgbDistance(a: ArrayLike<number>, b: ArrayLike<number>, w: number, h: number): { mean: number; local: number } {
  const tx = Math.ceil(w / RGB_TILE), ty = Math.ceil(h / RGB_TILE);
  const tileSum = new Float64Array(tx * ty);
  let coveredSum = 0, covered = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x, i = p * 4;
      const s = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      tileSum[Math.floor(y / RGB_TILE) * tx + Math.floor(x / RGB_TILE)] += s;
      if (luma(a, p) > RGB_LIT_LUMA || luma(b, p) > RGB_LIT_LUMA) { covered++; coveredSum += s; }
    }
  }
  let local = 0;
  for (let t = 0; t < tx * ty; t++) {
    const px = Math.min(RGB_TILE, w - (t % tx) * RGB_TILE) * Math.min(RGB_TILE, h - Math.floor(t / tx) * RGB_TILE);
    if (!(tx * ty === 1 || px * 2 >= RGB_TILE * RGB_TILE)) continue;
    local = Math.max(local, tileSum[t] / (px * 3));
  }
  return { mean: covered ? coveredSum / (covered * 3) : 0, local };
}
