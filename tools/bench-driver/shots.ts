// Screenshot statistics: the mean luminance, lit fraction and a small luminance thumbnail of a captured frame, and the
// comparison of two thumbnails (PNG decoding: tools/bench/png.ts).
import { decodePng } from '../bench/png.ts';
import { mean, round } from '../bench/stats.ts';

export interface ShotStats { meanLuma: number; litFraction: number; thumb: number[] }

/** Mean luminance (0–255), fraction of pixels brighter than 12/255, and a 64×36 luminance thumbnail for comparisons. */
export function shotStats(png: Buffer): ShotStats {
  const { width, height, rgb } = decodePng(png);
  let sum = 0, lit = 0;
  const TW = 64, TH = 36, thumb = new Float64Array(TW * TH), cnt = new Float64Array(TW * TH);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 3;
    const l = 0.2126 * rgb[o] + 0.7152 * rgb[o + 1] + 0.0722 * rgb[o + 2];
    sum += l; if (l > 12) lit++;
    const t = Math.min(TH - 1, Math.floor((y / height) * TH)) * TW + Math.min(TW - 1, Math.floor((x / width) * TW));
    thumb[t] += l; cnt[t]++;
  }
  const n = width * height;
  return { meanLuma: round(sum / n, 2), litFraction: round(lit / n, 4), thumb: Array.from(thumb, (v, i) => round(v / Math.max(1, cnt[i]), 1)) };
}

/** Mean absolute thumbnail difference and Pearson correlation against a reference shot. */
export function compareThumbs(a: number[], b: number[]): { mad: number; corr: number } {
  const ma = mean(a), mb = mean(b);
  let mad = 0, sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < a.length; i++) {
    mad += Math.abs(a[i] - b[i]);
    sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2;
  }
  return { mad: round(mad / a.length, 2), corr: round(sab / Math.sqrt(saa * sbb || 1), 3) };
}
