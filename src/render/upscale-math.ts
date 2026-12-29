// Temporal upscaling (zorzajs/upscale): the maths of the two compute passes (shaders/upscale.wgsl.ts)
// written once more on the CPU, so tests can check each step against values worked out by hand, and the constants the
// shader is generated from. Written from the plan's prose and the concepts AMD's FSR 2 documentation describes
// (jittered samples accumulated into an output-resolution history, depth-and-motion dilation, a disocclusion mask,
// locks for thin features); no upscaler's source was read.
//
// Coordinates. A raster of rw × rh pixels is drawn through a projection moved by the jitter j (raster pixels, x right,
// y down), so texel k holds the surface that an unjittered camera shows at k + 0.5 − j. An output pixel o of an
// ow × oh image shows the unjittered screen position uv = (o + 0.5) / output, which is p = uv · raster in raster
// pixels. Motion is current minus previous in raster pixels of the current frame, y down, without jitter, so the
// surface was at uv − motion / raster in the last frame, whatever size that frame's raster was.

import { defineStruct, f32Index } from './struct-layout.ts';
import { TAA_INVALID_VELOCITY } from './taa-math.ts';

/** The uniform of both passes (src/render/upscale-webgpu.ts writes it). */
export const UPSCALE_PARAMS = defineStruct('UpscaleParams', [
  // Raster (width, height), output (width, height).
  ['rect', 'vec4f'],
  // Last frame's raster and output.
  ['prev', 'vec4f'],
  // This frame's and last frame's jitter in their raster's pixels.
  ['jitter', 'vec4f'],
  // x the most weight the history keeps, y 1 to start afresh, z the jitter phases, w the scene format's chroma rounding.
  ['blend', 'vec4f'],
  // Last frame's view-projection times this frame's inverse, both unjittered: background reprojection.
  ['reproject', 'mat4x4f'],
]);
export const UP_RECT = f32Index(UPSCALE_PARAMS, 'rect');
export const UP_PREV = f32Index(UPSCALE_PARAMS, 'prev');
export const UP_JITTER = f32Index(UPSCALE_PARAMS, 'jitter');
export const UP_BLEND = f32Index(UPSCALE_PARAMS, 'blend');
export const UP_REPROJECT = f32Index(UPSCALE_PARAMS, 'reproject');

/** Falloff of the sample weight, per squared output pixel: a Gaussian of a one-pixel box's variance (1 / 12). */
export const UPSCALE_KERNEL = 6;
/** Relative reverse-Z difference within which two depths are one surface, and the floor under it. */
export const UPSCALE_DEPTH_TOLERANCE = 0.01;
export const UPSCALE_DEPTH_FLOOR = 1e-6;
/** Deviations either side of the neighbourhood mean the history may stay within. */
export const UPSCALE_GAMMA = 1.0;
/** Deviations added to them for a surface that stands still and is not reactive, less as it moves toward a pixel a frame. */
export const UPSCALE_STILL_GAMMA = 1.0;
/** Output pixels of motion a frame at which the history keeps half its weight. */
export const UPSCALE_SPEED_HALF = 4;
/** Luma difference, as a share of the brighter, under which two samples belong to one feature. */
export const UPSCALE_SIMILAR = 0.05;
/** The sample weight from which a frame saw the output pixel itself: a lock is taken or released only then. */
export const UPSCALE_NEAR = 0.5;
/** Tone-mapped luma difference at which a near sample releases a lock (a shading change). */
export const UPSCALE_LOCK_RELEASE = 0.1;
/** The history weight's range in the packed meta word. */
export const UPSCALE_WEIGHT_RANGE = 32;

/** The sample weight of a raster sample `dx`, `dy` raster pixels from the output pixel's centre, at `sx`, `sy` = output / raster. */
export function sampleWeight(dx: number, dy: number, sx: number, sy: number): number {
  const x = dx * sx, y = dy * sy;
  return Math.exp(-UPSCALE_KERNEL * (x * x + y * y));
}

/**
 * The raster texel nearest to output pixel (ox, oy) and the offsets of its sample from the pixel, into
 * out = [kx, ky, dx, dy]: k = floor(p + j), d = k + 0.5 − j − p.
 */
export function nearestSample(
  ox: number, oy: number, rw: number, rh: number, ow: number, oh: number, jx: number, jy: number, out: Float64Array,
): void {
  const px = (ox + 0.5) / ow * rw, py = (oy + 0.5) / oh * rh;
  const kx = Math.floor(px + jx), ky = Math.floor(py + jy);
  out[0] = kx; out[1] = ky; out[2] = kx + 0.5 - jx - px; out[3] = ky + 0.5 - jy - py;
}

/**
 * Where a surface now at output uv (ux, uy) was, in last frame's output pixels, into `out` = [x, y], from its motion in
 * this frame's raster pixels. Returns false outside the last frame's image, or for an invalid motion.
 */
export function reprojectOutput(
  ux: number, uy: number, vx: number, vy: number, rw: number, rh: number, pow: number, poh: number, out: Float64Array,
): boolean {
  if (vx >= TAA_INVALID_VELOCITY) return false;
  const x = ux - vx / rw, y = uy - vy / rh;
  out[0] = x * pow; out[1] = y * poh;
  return x >= 0 && y >= 0 && x <= 1 && y <= 1;
}

/** The nearest depth of the 3 × 3 around (x, y) (reverse-Z: the largest), and the index of that texel. */
export function dilate(depth: ArrayLike<number>, width: number, height: number, x: number, y: number): { depth: number; index: number } {
  let best = -1, index = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const i = Math.min(Math.max(y + dy, 0), height - 1) * width + Math.min(Math.max(x + dx, 0), width - 1);
      if (depth[i] > best) { best = depth[i]; index = i; }
    }
  }
  return { depth: best, index };
}

/**
 * The step a slope takes across one pixel: on each axis where depth runs through the centre, the smaller step to a
 * neighbour; 0 at a ridge or a silhouette (taa.wgsl.ts). `neighbours` = [left, right, up, down].
 */
export function depthSlope(centre: number, neighbours: ArrayLike<number>): number {
  let slope = 0;
  for (let axis = 0; axis < 4; axis += 2) {
    const a = neighbours[axis] - centre, b = neighbours[axis + 1] - centre;
    if (a * b < 0) slope += Math.min(Math.abs(a), Math.abs(b));
  }
  return slope;
}

/**
 * Whether the surface expected at depth `expected` in last frame's camera (0 the background) is missing from the
 * dilated depths around where it was: none of `previous` is it.
 */
export function disoccluded(expected: number, previous: ArrayLike<number>, slope: number): boolean {
  for (let i = 0; i < previous.length; i++) {
    const d = previous[i];
    if (Math.abs(d - expected) <= Math.max(UPSCALE_DEPTH_FLOOR, UPSCALE_DEPTH_TOLERANCE * Math.max(d, expected)) + slope) return false;
  }
  return true;
}

/**
 * `history` (YCoCg) moved toward the current colour until it is inside mean ± (gamma + still · stillGamma) · deviation
 * widened to hold that colour (`still` 1 for a surface that stands, 0 for one that moves or is reactive), after taking
 * back what the rg11b10ufloat rounding of blue explains (taa-math.ts TAA_RG11B10_CHROMA).
 */
export function clipHistory(
  history: ArrayLike<number>, mean: ArrayLike<number>, deviation: ArrayLike<number>, current: ArrayLike<number>,
  chroma: number, out: Float64Array, still = 0,
): void {
  const lo = [0, 0, 0], hi = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const reach = (UPSCALE_GAMMA + UPSCALE_STILL_GAMMA * still) * deviation[k];
    lo[k] = Math.min(mean[k] - reach, current[k]);
    hi[k] = Math.max(mean[k] + reach, current[k]);
  }
  const past = (k: number): number => history[k] - Math.min(Math.max(history[k], lo[k]), hi[k]);
  const spare = chroma * Math.max(history[0], 0), back = Math.min(Math.max(0.8 * past(1) + 0.4 * past(2), -spare), spare);
  const h = [history[0], history[1] - back, history[2] - back * 0.5];
  let t = 1;
  for (let k = 0; k < 3; k++) {
    const d = h[k] - current[k];
    if (d > 0 && h[k] > hi[k] + 1e-6) t = Math.min(t, (hi[k] + 1e-6 - current[k]) / d);
    else if (d < 0 && h[k] < lo[k] - 1e-6) t = Math.min(t, (lo[k] - 1e-6 - current[k]) / d);
  }
  for (let k = 0; k < 3; k++) out[k] = current[k] + (h[k] - current[k]) * t;
}

/** The most weight the history keeps: the settled ratio of history to current at weight `alpha` (PostSettings.taaBlend). */
export function historyLimit(alpha: number): number {
  const a = alpha > 0 && alpha <= 1 ? alpha : 0.1;
  return Math.min((1 - a) / a, UPSCALE_WEIGHT_RANGE - 4);
}

/**
 * The history weight this frame may use: the stored weight, at most `limit` slowed by `speed` output pixels of motion,
 * less the share the rectification took off (`clipped`, 0 to 1).
 */
export function historyConfidence(weight: number, limit: number, speed: number, clipped: number): number {
  return Math.min(weight, limit / (1 + speed / UPSCALE_SPEED_HALF)) * (1 - Math.min(Math.max(clipped, 0), 1));
}

/**
 * Whether the 3 × 3 lumas (row by row, centre 4) show a thin feature at the centre: it is brighter or darker than
 * every sample unlike it, and no 2 × 2 block holding the centre is all like it (a one-pixel line or dot, not the edge
 * of an area).
 */
export function thinFeature(lumas: ArrayLike<number>): boolean {
  const c = lumas[4];
  let above = true, below = true, like = 0;
  for (let i = 0; i < 9; i++) {
    const l = lumas[i];
    if (Math.abs(l - c) <= UPSCALE_SIMILAR * Math.max(l, c)) like |= 1 << i;
    else if (l > c) above = false;
    else below = false;
  }
  if (!above && !below) return false;
  // The four 2 × 2 blocks through the centre.
  for (const block of [0b000011011, 0b000110110, 0b011011000, 0b110110000]) if ((like & block) === block) return false;
  return like !== 0x1ff;
}

/** The history meta word: the weight (16 bits), the lock's life (8 bits, 0 to 1) and its tone-mapped luma (8 bits). */
export function packMeta(weight: number, life: number, luma: number): number {
  const q = (v: number, max: number): number => Math.round(Math.min(Math.max(v, 0), 1) * max);
  return (q(weight / UPSCALE_WEIGHT_RANGE, 65535) | (q(life, 255) << 16) | (q(luma, 255) << 24)) >>> 0;
}

export function unpackMeta(word: number): [weight: number, life: number, luma: number] {
  return [(word & 0xffff) / 65535 * UPSCALE_WEIGHT_RANGE, ((word >>> 16) & 255) / 255, (word >>> 24) / 255];
}
