// CPU oracle for the S6 common filter. Inputs and output are linear HDR.
// Each adapter still has to supply its own resolved color and eye-space depth.
import { POST_BLOOM, POST_BLOOM_SCENE_WEIGHT, POST_FOCUS, POST_MAX_BLUR, postBlurPixels, type PostEffects } from './post-scene.ts';

export const OPTICAL_BLOOM_DOWNSAMPLE = 4;
const BLOOM_SIGMA_AT_1080 = 18;
const APERTURE_TAPS = 24;
const GOLDEN_ANGLE = 2.399963229728653;

const clamp = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x));

export function referenceBloomWeights(height: number): number[] {
  const sigma = BLOOM_SIGMA_AT_1080 * height / 1080 / OPTICAL_BLOOM_DOWNSAMPLE;
  const radius = Math.ceil(3 * sigma);
  const weight = Array.from({ length: 1 + radius * 2 }, (_, tap) => Math.exp(-0.5 * ((tap - radius) / sigma) ** 2));
  const sum = weight.reduce((a, b) => a + b, 0);
  return weight.map(w => w / sum);
}

export function referenceCoC(depthMetres: number, height: number): number {
  const limit = POST_MAX_BLUR * height;
  return clamp(postBlurPixels(height) * (1 - POST_FOCUS / Math.max(0.001, depthMetres)), -limit, limit);
}

export const OPTICAL_APERTURE = Array.from({ length: APERTURE_TAPS }, (_, tap) => {
  const radius = Math.sqrt((tap + 0.5) / APERTURE_TAPS);
  const angle = tap * GOLDEN_ANGLE;
  return [radius * Math.cos(angle), radius * Math.sin(angle)] as const;
});

function boxReduce(rgb: Float32Array, width: number, height: number, outWidth: number, outHeight: number): Float32Array {
  const out = new Float32Array(outWidth * outHeight * 3);
  for (let y = 0; y < outHeight; y++) for (let x = 0; x < outWidth; x++) {
    const dst = (y * outWidth + x) * 3;
    const right = Math.min(width, (x + 1) * OPTICAL_BLOOM_DOWNSAMPLE);
    const bottom = Math.min(height, (y + 1) * OPTICAL_BLOOM_DOWNSAMPLE);
    const left = x * OPTICAL_BLOOM_DOWNSAMPLE, top = y * OPTICAL_BLOOM_DOWNSAMPLE;
    const count = (right - left) * (bottom - top);
    for (let sy = top; sy < bottom; sy++) for (let sx = left; sx < right; sx++) {
      const src = (sy * width + sx) * 3;
      for (let c = 0; c < 3; c++) out[dst + c] += rgb[src + c] / count;
    }
  }
  return out;
}

function blurAxis(rgb: Float32Array, width: number, height: number, weights: readonly number[], horizontal: boolean): Float32Array {
  const out = new Float32Array(rgb.length), radius = (weights.length - 1) / 2;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const dst = (y * width + x) * 3;
    for (let tap = -radius; tap <= radius; tap++) {
      const sx = horizontal ? clamp(x + tap, 0, width - 1) : x;
      const sy = horizontal ? y : clamp(y + tap, 0, height - 1);
      const src = (sy * width + sx) * 3;
      for (let c = 0; c < 3; c++) out[dst + c] += rgb[src + c] * weights[tap + radius];
    }
  }
  return out;
}

function sampleRgb(rgb: Float32Array, width: number, height: number, x: number, y: number, out: Float32Array): void {
  const sx = clamp(x, 0, width - 1), sy = clamp(y, 0, height - 1);
  const ix = Math.floor(sx), iy = Math.floor(sy), dx = sx - ix, dy = sy - iy;
  const i = (iy * width + ix) * 3;
  const right = ix < width - 1 ? 3 : 0, down = iy < height - 1 ? width * 3 : 0;
  for (let c = 0; c < 3; c++) {
    const offset = i + c;
    out[c] = (rgb[offset] * (1 - dx) + rgb[offset + right] * dx) * (1 - dy)
      + (rgb[offset + down] * (1 - dx) + rgb[offset + down + right] * dx) * dy;
  }
}

export function applyReferenceOptics(
  rgb: Float32Array, depth: Float32Array, width: number, height: number, effects: PostEffects,
): Float32Array {
  const pixels = width * height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
    || rgb.length !== pixels * 3 || depth.length !== pixels) {
    throw new Error('S6 reference optics needs linear RGB and eye depth at the same positive dimensions');
  }
  const out = rgb.slice();
  const sample = new Float32Array(3);
  if (effects.dof) {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const p = y * width + x, i = p * 3;
      const centre = depth[p], radius = Math.abs(referenceCoC(centre, height));
      if (radius < 0.5) continue;
      let accepted = 1;
      for (const [dx, dy] of OPTICAL_APERTURE) {
        const sx = x + radius * dx, sy = y + radius * dy;
        const nearest = clamp(Math.round(sy), 0, height - 1) * width + clamp(Math.round(sx), 0, width - 1);
        // Avoid pulling a foreground silhouette across a substantially different depth plane.
        if (depth[nearest] < centre * 0.95) continue;
        sampleRgb(rgb, width, height, sx, sy, sample);
        for (let c = 0; c < 3; c++) out[i + c] += sample[c];
        accepted++;
      }
      for (let c = 0; c < 3; c++) out[i + c] /= accepted;
    }
  }
  if (effects.bloom) {
    const size = OPTICAL_BLOOM_DOWNSAMPLE;
    const lowWidth = Math.ceil(width / size), lowHeight = Math.ceil(height / size);
    const reduced = boxReduce(rgb, width, height, lowWidth, lowHeight);
    const weights = referenceBloomWeights(height);
    const blur = blurAxis(blurAxis(reduced, lowWidth, lowHeight, weights, true), lowWidth, lowHeight, weights, false);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      sampleRgb(blur, lowWidth, lowHeight, (x + 0.5) / size - 0.5, (y + 0.5) / size - 0.5, sample);
      const i = (y * width + x) * 3;
      for (let c = 0; c < 3; c++) out[i + c] = out[i + c] * POST_BLOOM_SCENE_WEIGHT + sample[c] * POST_BLOOM;
    }
  }
  return out;
}
