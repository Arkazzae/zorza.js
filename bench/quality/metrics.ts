// Per-pixel comparison of two screenshots at full resolution. Every number is
// in display values (0–255 per channel, the sRGB bytes of the PNG), because
// that is what a viewer sees. Pure and tested (test/bench/quality-metrics.test.ts).

export interface Picture {
  width: number;
  height: number;
  /** 3 bytes per pixel, rows top to bottom. */
  rgb: Uint8Array;
}

/** A pixel is lit when its luminance exceeds this, the bench's measure of a drawn pixel (tools/bench.ts shotStats). */
export const LIT_LUMA = 12;
/** Side of the square tiles of the local measure, pixels. */
export const TILE = 32;
/** Largest channel difference a pixel must exceed to count in each `beyond` share. */
export const BEYOND = [8, 32, 96] as const;

const luma = (rgb: Uint8Array, o: number): number => 0.2126 * rgb[o] + 0.7152 * rgb[o + 1] + 0.0722 * rgb[o + 2];

export interface PictureStats {
  meanLuma: number;
  /** Share of pixels brighter than LIT_LUMA. */
  litFraction: number;
}

export function pictureStats(p: Picture): PictureStats {
  const n = p.width * p.height;
  let sum = 0, lit = 0;
  for (let i = 0; i < n; i++) {
    const l = luma(p.rgb, i * 3);
    sum += l;
    if (l > LIT_LUMA) lit++;
  }
  return { meanLuma: sum / n, litFraction: lit / n };
}

export interface Difference {
  /** Mean absolute channel difference over the whole frame. */
  mad: number;
  /** Root mean square of the channel differences over the whole frame, and the PSNR it gives (Infinity for equal pictures). */
  rmse: number;
  psnr: number;
  /** Share of the frame that is covered: lit in at least one of the two pictures. */
  covered: number;
  /**
   * Mean absolute channel difference over the covered pixels. The background is black in every
   * engine, so a whole-frame mean falls as the model fills less of the frame; this one does not.
   * 0 when nothing is covered.
   */
  coveredMad: number;
  /** Shares of the covered pixels whose largest channel difference exceeds BEYOND[0], [1], [2]. */
  beyond: [number, number, number];
  /**
   * Highest mean absolute channel difference of any TILE × TILE tile, and that tile's corner. A
   * feature that fails on one small part of a model moves the means little and this a lot.
   */
  worstTile: number;
  worstTileAt: [number, number];
  /** Largest channel difference of any pixel. */
  max: number;
}

export function comparePictures(a: Picture, b: Picture): Difference {
  if (a.width !== b.width || a.height !== b.height) throw new Error(`pictures differ in size: ${a.width}x${a.height} and ${b.width}x${b.height}`);
  const { width, height } = a, n = width * height;
  const tx = Math.ceil(width / TILE), ty = Math.ceil(height / TILE);
  const tileSum = new Float64Array(tx * ty);
  let sum = 0, squares = 0, covered = 0, coveredSum = 0, max = 0;
  const beyond: [number, number, number] = [0, 0, 0];
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y / TILE) * tx;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const d0 = Math.abs(a.rgb[o] - b.rgb[o]), d1 = Math.abs(a.rgb[o + 1] - b.rgb[o + 1]), d2 = Math.abs(a.rgb[o + 2] - b.rgb[o + 2]);
      const s = d0 + d1 + d2, m = Math.max(d0, d1, d2);
      sum += s;
      squares += d0 * d0 + d1 * d1 + d2 * d2;
      tileSum[row + Math.floor(x / TILE)] += s;
      if (m > max) max = m;
      if (luma(a.rgb, o) > LIT_LUMA || luma(b.rgb, o) > LIT_LUMA) {
        covered++;
        coveredSum += s;
        for (let k = 0; k < 3; k++) if (m > BEYOND[k]) beyond[k]++;
      }
    }
  }
  let worstTile = 0;
  const worstTileAt: [number, number] = [0, 0];
  for (let j = 0; j < ty; j++) for (let i = 0; i < tx; i++) {
    const w = Math.min(TILE, width - i * TILE), h = Math.min(TILE, height - j * TILE);
    // A sliver of a tile at the frame's edge would turn a few pixels into a whole tile's score.
    if (w * h * 2 < TILE * TILE && tx * ty > 1) continue;
    const v = tileSum[j * tx + i] / (w * h * 3);
    if (v > worstTile) { worstTile = v; worstTileAt[0] = i * TILE; worstTileAt[1] = j * TILE; }
  }
  const rmse = Math.sqrt(squares / (n * 3));
  return {
    mad: sum / (n * 3), rmse, psnr: rmse === 0 ? Infinity : 20 * Math.log10(255 / rmse),
    covered: covered / n, coveredMad: covered ? coveredSum / (covered * 3) : 0,
    beyond: covered ? [beyond[0] / covered, beyond[1] / covered, beyond[2] / covered] : [0, 0, 0],
    worstTile, worstTileAt, max,
  };
}

/** How much the difference image multiplies each channel difference: 64 of 255 and more is white. */
export const DIFFERENCE_GAIN = 4;

/** The picture of |a − b| per channel, amplified so differences of a few steps are visible. */
export function differenceImage(a: Picture, b: Picture): Picture {
  if (a.width !== b.width || a.height !== b.height) throw new Error(`pictures differ in size: ${a.width}x${a.height} and ${b.width}x${b.height}`);
  const rgb = new Uint8Array(a.rgb.length);
  for (let i = 0; i < rgb.length; i++) rgb[i] = Math.min(255, Math.abs(a.rgb[i] - b.rgb[i]) * DIFFERENCE_GAIN);
  return { width: a.width, height: a.height, rgb };
}
