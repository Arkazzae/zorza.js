// Temporal antialiasing (plan 0.6.0): the jitter sequence the projection follows and the resolve, as the shader
// (shaders/taa.wgsl.ts) computes it, written once more on the CPU so tests can check what it does to an image: a cut
// gives the current frame exactly, stationary detail survives, newly uncovered pixels take no trail.
//
// The resolve, per pixel of the render rectangle:
//   1. the 3 × 3 neighbourhood of the current (jittered) colour, in YCoCg, gives a mean and a deviation per channel;
//   2. the velocity is read at the neighbour nearest the camera (reverse-Z: the largest depth), so an edge moves with
//      its foreground; where that neighbour is background (depth 0: nothing drew, the velocity target holds its
//      clear value), the pixel is reprojected through `reproject` (last frame's view-projection times this frame's
//      inverse, both without jitter) instead, so the sky follows the camera;
//   3. history is sampled bilinearly where that velocity says the pixel was last frame; a velocity marked invalid
//      (custom deformation without a previous position), a position outside last frame's rectangle, or a reset
//      takes the current colour as it is;
//   4. the history colour is clipped toward the pixel's own current colour into the box mean ± TAA_GAMMA ·
//      deviation, widened to hold that colour, so what the current neighbourhood cannot show (a trail over newly
//      uncovered pixels) is cut away while history that agrees with the pixel (stationary detail, a one-pixel
//      checker) is not. The clip moves along the segment from the current colour, which the box holds, so the result
//      never lies beyond both (clipped toward the mean, a history off the box in chroma alone was pulled toward a
//      mean that thin dark detail beside the pixel had darkened, and came out darker than both after an object passed);
//   5. history and current are blended with weight TAA_ALPHA on the current colour, each weighted by 1 / (1 + luma)
//      so a lone bright sample cannot dominate (no fireflies).
// Alpha (a transparent canvas's coverage, the colour premultiplied by it) is reprojected with the colour, clamped to
// the neighbourhood's range and blended with the same weights, so colour and coverage stay premultiplied together.
// Velocities are in pixels of the scene target, current minus previous (previous = position − velocity), y down;
// jitter is not in them.
//
// The per-view record (second half of this file) lives here too: the resolve reads it on both backends, camera views
// make one, and a file of its own cost every start that loads either a few hundred bytes.

import * as mat4 from '../core/math/mat4.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { defineStruct, f32Index } from './struct-layout.ts';
import type { Camera } from '../scene-contract/camera.ts';

/**
 * The camera velocity pass's uniform (shaders/taa-velocity.wgsl.ts, shaders/gl/taa-velocity.glsl.ts), written by
 * src/render/taa-frame.ts and src/render/gl/taa.ts.
 */
export const TAA_VELOCITY_PARAMS = defineStruct('VelocityParams', [
  // Render rectangle (width, height), this frame's jitter in NDC (x, y).
  ['rect', 'vec4f'],
  // This frame's unjittered inverse view-projection, then last frame's unjittered view-projection.
  ['invViewProj', 'mat4x4f'],
  ['prevViewProj', 'mat4x4f'],
]);
export const VEL_RECT = f32Index(TAA_VELOCITY_PARAMS, 'rect');
export const VEL_INV_VIEW_PROJ = f32Index(TAA_VELOCITY_PARAMS, 'invViewProj');
export const VEL_PREV_VIEW_PROJ = f32Index(TAA_VELOCITY_PARAMS, 'prevViewProj');

/** The WebGPU movers' view (shaders/taa-velocity-draw.wgsl.ts), written by src/render/taa-frame.ts. */
export const TAA_VELOCITY_VIEW = defineStruct('VelocityView', [
  // The frame's jittered view-projection (where the forward pass drew), and this and last frame's unjittered ones.
  ['jittered', 'mat4x4f'],
  ['current', 'mat4x4f'],
  ['previous', 'mat4x4f'],
  // Render rectangle (width, height).
  ['rect', 'vec4f'],
  // Last frame's copies in prev, in vec4s: transform slots [0, x), joint rows [x, y), morph blocks [y, z).
  ['regions', 'vec4u'],
  // A vertex hook's frame time, material stride and instance fields' stride (the forward's frame.time.x, counts.w, shadowAtlas.z).
  ['hook', 'vec4f'],
]);
export const VV_JITTERED = f32Index(TAA_VELOCITY_VIEW, 'jittered');
export const VV_CURRENT = f32Index(TAA_VELOCITY_VIEW, 'current');
export const VV_PREVIOUS = f32Index(TAA_VELOCITY_VIEW, 'previous');
export const VV_RECT = f32Index(TAA_VELOCITY_VIEW, 'rect');
export const VV_REGIONS = f32Index(TAA_VELOCITY_VIEW, 'regions');
export const VV_HOOK = f32Index(TAA_VELOCITY_VIEW, 'hook');

/**
 * The WebGL 2 movers' view (shaders/gl/taa-movers.glsl.ts), written by src/render/gl/taa.ts: VelocityView's matrices
 * and rectangle, then the copies' extents as texel counts (floats) where WebGPU has its regions.
 */
export const TAA_MOVERS_VIEW = defineStruct('MoversView', [
  ['jittered', 'mat4x4f'],
  ['current', 'mat4x4f'],
  ['previous', 'mat4x4f'],
  // Render rectangle (width, height).
  ['rect', 'vec4f'],
  // Texels of the previous transforms and joints copies; the stretch region's first texel now and in the copy.
  ['counts', 'vec4f'],
  // Texels of the previous morph blocks copy.
  ['blocks', 'vec4f'],
  // A vertex hook's frame time, material stride and instance fields' stride.
  ['hook', 'vec4f'],
]);
export const MV_JITTERED = f32Index(TAA_MOVERS_VIEW, 'jittered');
export const MV_CURRENT = f32Index(TAA_MOVERS_VIEW, 'current');
export const MV_PREVIOUS = f32Index(TAA_MOVERS_VIEW, 'previous');
export const MV_RECT = f32Index(TAA_MOVERS_VIEW, 'rect');
export const MV_COUNTS = f32Index(TAA_MOVERS_VIEW, 'counts');
export const MV_BLOCKS = f32Index(TAA_MOVERS_VIEW, 'blocks');
export const MV_HOOK = f32Index(TAA_MOVERS_VIEW, 'hook');

/** The resolve's uniform (shaders/taa.wgsl.ts, shaders/gl/taa.glsl.ts), written by src/render/taa.ts. */
export const TAA_PARAMS = defineStruct('TaaParams', [
  // Render rectangle (width, height), then the target's allocated size.
  ['rect', 'vec4f'],
  // Last frame's render rectangle (width, height), the current frame's weight, 1 to take the current colour.
  ['prev', 'vec4f'],
  // Last frame's view-projection times this frame's inverse, both unjittered: background reprojection.
  ['reproject', 'mat4x4f'],
  // Optional lower-resolution input (width, height) and its projection jitter in top-down pixels.
  ['source', 'vec4f'],
]);
export const TP_SOURCE = f32Index(TAA_PARAMS, 'source');
export const TP_RECT = f32Index(TAA_PARAMS, 'rect');
export const TP_PREV = f32Index(TAA_PARAMS, 'prev');
export const TP_REPROJECT = f32Index(TAA_PARAMS, 'reproject');

/**
 * View scale 0 denotes the engine's single-camera path. Only fixed sub-native texture views
 * offset their sample footprint. Source dimensions identify any view with a depth history.
 */
export function taaSource(data: Float32Array, clock: TaaClock, width: number, height: number, upscale: boolean): void {
  data[TP_SOURCE] = width; data[TP_SOURCE + 1] = height;
  data[TP_SOURCE + 2] = upscale ? clock.jitterX : 0; data[TP_SOURCE + 3] = upscale ? clock.jitterY : 0;
}

/** Weight of the current frame in the blend. */
export const TAA_ALPHA = 0.1;
/** Deviations either side of the mean the history may stay within. */
export const TAA_GAMMA = 1.0;
/**
 * The scene colour format's rounding of blue apart from red and green, as Co per unit of the history's luma, that the
 * clip takes back before it tests the box. Over a neighbourhood of exact greys the box has no chroma width, and the
 * clip cut a history of rounded greys away entirely, leaving the current colour alone at a still edge. A tint off the
 * line below (red against green) is clipped as before. Formats that round every channel alike (rgba16float and WebGL
 * 2's) keep a grey grey and take back none.
 *
 * The bound, for a grey g in the binade [2^e, 2^(e+1)) stored once in rg11b10ufloat, rounded to nearest or toward
 * zero (the GPU's conversion may do either; taa-velocity.wgsl.ts): red and green keep 6 mantissa bits and land on the
 * grid of step 2^(e-6), equal; blue keeps 5 and lands on the grid of step 2^(e-5), every point of which is on red's.
 * Rounded the same way, red and blue end less than one blue step apart, so R - B is 0 or 2^(e-6), and chroma moves
 * only along Co = 2 · Cg (Co = (R - B) / 2, Cg = Co / 2 when R = G). With every channel at least 2^e the luma is too,
 * so Co ≤ 2^(e-7) ≤ 2⁻⁷ · luma. The worst grey, B = 2^e and R = G = 2^e + 2^(e-6), reaches 2⁻⁷ · 256 / 259. History
 * holds blends of such texels (the blend over frames, a bilinear tap), and a blend with positive
 * weights keeps Co within 2⁻⁷ of its luma, both being linear. The copy back into the scene colour (fs_copy_rg11b10)
 * rounds again, but nothing reads it into history: the next frame draws its scene colour afresh, and the resolve
 * reads its own rgba16float history.
 *
 * Past the bound, and not taken back (the clip handles the excess as for any colour): an MSAA pixel whose samples
 * differ, stored once per sample and again by the multisample resolve (about 2⁻⁶ rounding to nearest, more toward
 * zero); Catmull-Rom's negative lobes; the rgba16float history's own steps. examples/flight-check's still edge (4×
 * MSAA, Catmull-Rom at 50%) holds with 2⁻⁷.
 */
export const TAA_RG11B10_CHROMA = 2 ** -7;
/**
 * A history is made a half float before it is stored: how a device converts an f32 to a half float is not fixed (WebGPU
 * on Vulkan and WebGL 2 allow cutting off), and a blend cut off in every frame drifts down and stops up to one step over
 * its weight short of the current colour. Rounded here, it is kept by any conversion. The bits added are half a half
 * float's step, the bits kept its sign, exponent and ten bits of mantissa. Below 2⁻¹⁴ the step stays 2⁻²⁴.
 */
export const HALF_MAX = 65504, HALF_ROUND = 0x1000, HALF_BITS = 0xffffe000;
/** A velocity x at or above this marks a pixel without a valid previous position. */
export const TAA_INVALID_VELOCITY = 1e4;
/**
 * The motion buffer's reserved X value for a stationary opaque panel. Both backends
 * cap actual X velocities at INVALID, already outside the usable history range.
 * The marker is exact in rg16float and decodes to zero motion in the resolve.
 */
export const TAA_PANEL = 32768;
/** Length of the jitter sequence at native size, where the resolve outputs as many pixels as it rasterizes. */
export const TAA_JITTER_LENGTH = 8;

/**
 * A native receiver samples a view target without jitter. Let it see two complete
 * cycles before comparing the two images. During startup a single phase on a thin
 * rail can otherwise look like a coherent change across several neighbouring texels.
 */
export function trackPanels(view: { readonly viewScale: number; readonly frames: number }): boolean {
  return view.viewScale === 1 && view.frames >= 2 * TAA_JITTER_LENGTH;
}

/**
 * Length of the jitter sequence for a resolve that rasterizes `render` pixels across and outputs `display`:
 * ceil(8 × (display / render)²), so every output pixel still sees about eight sample phases (8 at native size, 18 at
 * 1.5×, 32 at 2×). The ratio is the widths' only, the same on both backends. Whole pixel counts keep the result exact
 * where the ratio is a whole or half number. Never below 8.
 */
export function taaJitterLength(display: number, render: number): number {
  if (!(render > 0) || !(display > render)) return TAA_JITTER_LENGTH;
  return Math.ceil(TAA_JITTER_LENGTH * display * display / (render * render));
}

function halton(index: number, base: number): number {
  let f = 1, r = 0;
  for (let i = index; i > 0; i = Math.floor(i / base)) {
    f /= base;
    r += f * (i % base);
  }
  return r;
}

/**
 * The sub-pixel offset of frame `frame` of a sequence `length` long (taaJitterLength), in pixels within (−0.5, 0.5),
 * into out[0..2): Halton (2, 3), from its second point. A longer sequence starts with the same points.
 */
export function taaJitter(frame: number, out: Float32Array | Float64Array, length = TAA_JITTER_LENGTH): void {
  const i = (frame % length) + 1;
  out[0] = halton(i, 2) - 0.5;
  out[1] = halton(i, 3) - 0.5;
}

/**
 * What a frame's start keeps for temporal antialiasing on either backend (taa-frame.ts on WebGPU, gl/taa.ts on WebGL 2):
 * frames since the history started afresh, what the history was made of, the jitter, the jittered matrices and the
 * reprojection.
 */
export interface TaaClock {
  /** Frames since the history started afresh (0 on a reset frame); indexes the jitter. */
  frames: number;
  /** Start afresh at this frame (Engine.cut, targets remade). The view's record says so for everything else. */
  reset: boolean;
  /**
   * Width of the image the resolve reconstructs when it is wider than the render rectangle (a texture view below full
   * scale: views-webgpu.ts and gl/views-gl.ts set it each frame); 0 or absent, the render rectangle's. Sets the jitter
   * sequence's length (taaJitterLength).
   */
  outputWidth?: number;
  readonly jitter: Float32Array;
  /** This frame's jitter in pixels. */
  jitterX: number;
  jitterY: number;
  /** This frame's jittered projection, view-projection and inverse. */
  readonly proj: Float32Array;
  readonly viewProj: Float32Array;
  readonly invViewProj: Float32Array;
  /** The inverse of this frame's unjittered view-projection. */
  readonly scratch: Float32Array;
  /** Last frame's unjittered view-projection, from the view's record. */
  readonly prevViewProj: Float32Array;
  /** Last frame's unjittered view-projection × this frame's inverse: the resolve's and the velocity's reprojection. */
  readonly reproject: Float32Array;
}

/** The camera fields a frame's start reads. */
export interface TaaCamera {
  readonly proj: Float32Array;
  readonly view: Float32Array;
  readonly viewProj: Float32Array;
}

/**
 * A frame's start, after the view's record was written for it (taa-math.ts): the history starts afresh when the
 * record calls the colour history invalid (and on `reset`), this frame's jitter (from a sequence
 * taaJitterLength(outputWidth, rw) long) goes into the record, then the jittered projection, view-projection and
 * inverse (a translation of NDC by the jitter after the projection) and the reprojection from this frame's unjittered
 * NDC to last frame's. The Camera is not changed. Allocation-free.
 */
export function taaBeginFrame(c: TaaClock, record: ViewRecordWriter, camera: TaaCamera): void {
  const proj = camera.proj, viewProj = camera.viewProj, rw = record.raster[2], rh = record.raster[3];
  if (!record.colorValid) c.reset = true;
  else if (c.reset) record.dropColor();
  if (c.reset) c.frames = 0;
  taaJitter(c.frames, c.jitter, taaJitterLength(c.outputWidth || rw, rw));
  c.jitterX = c.jitter[0]; c.jitterY = c.jitter[1];
  record.setJitter(c.jitterX, c.jitterY);
  const jx = 2 * c.jitterX / rw, jy = -2 * c.jitterY / rh, out = c.proj;
  out.set(proj);
  for (let k = 0; k < 4; k++) { out[k * 4] += jx * proj[k * 4 + 3]; out[k * 4 + 1] += jy * proj[k * 4 + 3]; }
  mat4.mul(c.viewProj, out, camera.view);
  mat4.invert(c.invViewProj, c.viewProj);
  mat4.invert(c.scratch, viewProj);
  c.prevViewProj.set(c.reset ? viewProj : record.previousViewProj);
  mat4.mul(c.reproject, c.prevViewProj, c.scratch);
}

/** One frame's images for the CPU resolve: RGBA floats, depth, velocity (xy) per pixel of a `width` × `height` target. */
export interface TaaFrame {
  readonly width: number;
  readonly height: number;
  /** The render rectangle this frame, from the top left (the rest of the target is not read). */
  readonly renderWidth: number;
  readonly renderHeight: number;
  readonly color: Float32Array;
  readonly depth: Float32Array;
  readonly velocity: Float32Array;
  /** Last frame's view-projection times this frame's inverse view-projection, both without jitter (column-major). */
  readonly reproject: ArrayLike<number>;
  /** The scene colour format's rounding of blue: TAA_RG11B10_CHROMA for rg11b10ufloat, else 0 (the default). */
  readonly chroma?: number;
}

export interface TaaHistory {
  readonly color: Float32Array;
  /** Last frame's render rectangle. */
  readonly renderWidth: number;
  readonly renderHeight: number;
}

const luma = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * The resolve of `frame` against `history` (null, or `reset`: the current colour as it is) into `out` (RGBA per
 * pixel of the target; outside the render rectangle it is left alone). The shader computes the same in float32.
 */
export function taaResolve(frame: TaaFrame, history: TaaHistory | null, reset: boolean, out: Float32Array): void {
  const { width, renderWidth: rw, renderHeight: rh, color, depth, velocity, reproject: m } = frame;
  const at = (x: number, y: number): number => (Math.min(Math.max(y, 0), rh - 1) * width + Math.min(Math.max(x, 0), rw - 1));
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const o = (y * width + x) * 4;
      const cr = color[o], cg = color[o + 1], cb = color[o + 2], ca = color[o + 3];
      if (history === null || reset) {
        out[o] = cr; out[o + 1] = cg; out[o + 2] = cb; out[o + 3] = ca;
        continue;
      }
      // 1–2: neighbourhood moments in YCoCg, alpha range, the nearest neighbour's velocity.
      const m1 = [0, 0, 0], m2 = [0, 0, 0];
      let amin = Infinity, amax = -Infinity, nearest = -Infinity, vx = 0, vy = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const i = at(x + dx, y + dy), c = i * 4;
          const yc = toYCoCg(color[c], color[c + 1], color[c + 2]);
          for (let k = 0; k < 3; k++) { m1[k] += yc[k]; m2[k] += yc[k] * yc[k]; }
          amin = Math.min(amin, color[c + 3]); amax = Math.max(amax, color[c + 3]);
          if (depth[i] > nearest) { nearest = depth[i]; vx = velocity[i * 2]; vy = velocity[i * 2 + 1]; }
        }
      }
      if (nearest <= 0) {
        // Background: through the camera's own motion, the point at infinity this pixel shows.
        const nx = (x + 0.5) / rw * 2 - 1, ny = 1 - (y + 0.5) / rh * 2;
        const cx = m[0] * nx + m[4] * ny + m[12], cy = m[1] * nx + m[5] * ny + m[13], cw = m[3] * nx + m[7] * ny + m[15];
        if (cw <= 0) { vx = TAA_INVALID_VELOCITY; vy = 0; }
        else { vx = x + 0.5 - (cx / cw * 0.5 + 0.5) * rw; vy = y + 0.5 - (0.5 - cy / cw * 0.5) * rh; }
      }
      // 3: where the pixel was, and whether history holds it.
      const px = x + 0.5 - vx, py = y + 0.5 - vy;
      if (vx >= TAA_INVALID_VELOCITY || px < 0 || py < 0 || px > history.renderWidth || py > history.renderHeight) {
        out[o] = cr; out[o + 1] = cg; out[o + 2] = cb; out[o + 3] = ca;
        continue;
      }
      const h = bilinear(history.color, width, history.renderWidth, history.renderHeight, px, py);
      // 4: clip toward the current colour.
      const mean = m1.map((s) => s / 9), dev = m2.map((s, k) => Math.sqrt(Math.max(s / 9 - mean[k] * mean[k], 0)));
      const hy = clipToBox(toYCoCg(h[0], h[1], h[2]), mean, dev, toYCoCg(cr, cg, cb), frame.chroma ?? 0);
      const hc = fromYCoCg(hy[0], hy[1], hy[2]);
      const ha = Math.min(Math.max(h[3], amin), amax);
      // 5: blend, each side weighted by 1 / (1 + luma).
      const wc = TAA_ALPHA / (1 + luma(cr, cg, cb)), wh = (1 - TAA_ALPHA) / (1 + luma(hc[0], hc[1], hc[2]));
      const s = 1 / (wc + wh);
      out[o] = (cr * wc + hc[0] * wh) * s;
      out[o + 1] = (cg * wc + hc[1] * wh) * s;
      out[o + 2] = (cb * wc + hc[2] * wh) * s;
      out[o + 3] = (ca * wc + ha * wh) * s;
    }
  }
}

function toYCoCg(r: number, g: number, b: number): [number, number, number] {
  return [0.25 * r + 0.5 * g + 0.25 * b, 0.5 * r - 0.5 * b, -0.25 * r + 0.5 * g - 0.25 * b];
}

function fromYCoCg(y: number, co: number, cg: number): [number, number, number] {
  return [y + co - cg, y + cg, y - co - cg];
}

/**
 * `h` moved along the segment to the current colour `c` until it is inside the box mean ± TAA_GAMMA · dev widened to
 * hold `c` (per channel; `c` is inside by construction, so the segment always meets the box), after its chroma past the
 * box along Co = 2 · Cg is taken back by up to `chroma` of its luma (TAA_RG11B10_CHROMA).
 */
function clipToBox(y: number[], mean: number[], dev: number[], c: number[], chroma: number): number[] {
  let t = 1;
  const rangeLo = [0, 1, 2].map((k) => Math.min(mean[k] - TAA_GAMMA * dev[k], c[k]));
  const rangeHi = [0, 1, 2].map((k) => Math.max(mean[k] + TAA_GAMMA * dev[k], c[k]));
  const lo = rangeLo.map((v) => v - 1e-6), hi = rangeHi.map((v) => v + 1e-6);
  const past = (k: number): number => y[k] - Math.min(Math.max(y[k], rangeLo[k]), rangeHi[k]);
  const spare = chroma * Math.max(y[0], 0), back = Math.min(Math.max(0.8 * past(1) + 0.4 * past(2), -spare), spare);
  const h = [y[0], y[1] - back, y[2] - back * 0.5];
  for (let k = 0; k < 3; k++) {
    const d = h[k] - c[k];
    if (d > 0 && h[k] > hi[k]) t = Math.min(t, (hi[k] - c[k]) / d);
    else if (d < 0 && h[k] < lo[k]) t = Math.min(t, (lo[k] - c[k]) / d);
  }
  return [c[0] + (h[0] - c[0]) * t, c[1] + (h[1] - c[1]) * t, c[2] + (h[2] - c[2]) * t];
}

/** Bilinear RGBA at pixel position (px, py) (centres at +0.5), clamped to the rectangle, as a sampler with clamp does. */
function bilinear(img: Float32Array, width: number, rw: number, rh: number, px: number, py: number): number[] {
  const fx = px - 0.5, fy = py - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  const out = [0, 0, 0, 0];
  for (const [dx, dy, w] of [[0, 0, (1 - tx) * (1 - ty)], [1, 0, tx * (1 - ty)], [0, 1, (1 - tx) * ty], [1, 1, tx * ty]] as const) {
    const xx = Math.min(Math.max(x0 + dx, 0), rw - 1), yy = Math.min(Math.max(y0 + dy, 0), rh - 1), o = (yy * width + xx) * 4;
    for (let k = 0; k < 4; k++) out[k] += img[o + k] * w;
  }
  return out;
}

/**
 * The transform slots that took a new instance since last frame. Their place in the previous transforms holds the slot's
 * last instance (or nothing), so the passes zero it: a rotation of all zeros, which no instance has, is the movers
 * shader's mark for no previous transform, and it writes TAA_INVALID_VELOCITY there.
 */
export interface TaaBornSlots {
  set: DynamicSet | null;
  /** The handle each slot held when last looked at. */
  seen: Int32Array;
  /** The first `count` entries are this frame's new slots. */
  list: Int32Array;
  count: number;
}

/** An empty TaaBornSlots. */
export function createTaaBornSlots(): TaaBornSlots {
  return { set: null, seen: new Int32Array(0), list: new Int32Array(0), count: 0 };
}

/**
 * Fills `born` from the slots written since the last upload. Call it before prepareDynamic. The first look at a set
 * finds none: a history starts there. A set that grew since the last look uploaded its present transforms as it did,
 * over last frame's, so then every written slot is listed. Allocates only when the set is new or grew.
 */
export function findBornSlots(born: TaaBornSlots, set: DynamicSet): void {
  const grew = born.set === set && born.seen.length < set.capacity;
  if (born.set !== set || grew) {
    const seen = new Int32Array(set.capacity);
    seen.set(born.set === set ? born.seen : set.handles.subarray(0, set.capacity));
    born.seen = seen;
    born.list = new Int32Array(set.capacity);
    born.set = set;
  }
  born.count = 0;
  for (let k = 0; k < set.dirtyCount; k++) noteSlot(born, set, set.dirtyList[k], grew);
  // A slot of the dirty list is not listed twice.
  for (let h = set.rangeFirst; h < set.rangeEnd; h++) if (!grew || set.dirty[h] === 0) noteSlot(born, set, h, grew);
}

function noteSlot(born: TaaBornSlots, set: DynamicSet, slot: number, grew: boolean): void {
  const handle = set.handles[slot];
  if (!grew && born.seen[slot] === handle) return;
  born.seen[slot] = handle;
  born.list[born.count++] = slot;
}

// One record per view (a single-camera frame is one view), written each frame before culling and read by what keeps
// history across frames: the temporal resolve today, visibility history later. It holds this frame's and the last
// frame's raster and output rectangles, unjittered matrices and jitter, how many frames each history reaches back,
// whether each history is usable and why it last stopped being, and the planes culling uses.
//
// The record is made by the lazy modules that need one (camera views, the temporal resolve), so a start without them
// loads none of this; the renderer calls its methods. The camera is never jittered: LOD and picking read it as it is. Only the culling planes are widened, by the most a
// jitter can move the projection (half a pixel of the raster either way), so nothing the jittered raster covers is
// culled. Written per frame without allocating.

/**
 * Why a view's history stopped being usable. 'first': the view has drawn nothing before. 'cut': the game cut it.
 * 'resize': the raster or output rectangle changed size. 'camera': another camera. 'scene': another scene.
 * 'projection': the lens changed, or perspective swapped with orthographic. 'continuity': frames were drawn without
 * this camera view. 'resolve': the temporal resolve did not run last frame. 'released': the view's list was released.
 * 'none': no invalidation yet.
 */
export type ViewInvalidation =
  | 'none' | 'first' | 'cut' | 'resize' | 'camera' | 'scene' | 'projection' | 'continuity' | 'resolve' | 'released';

/**
 * One view's per-frame record (ViewList.record). Live: the arrays and fields are rewritten by each frame that draws the
 * view. Matrices are column-major and unjittered. Rectangles are (x, y, width, height): the raster one in pixels of
 * the view's own targets, the output one in pixels of its destination from the top left. While a history is invalid the
 * previous values equal the current ones.
 */
export interface ViewRecord {
  readonly raster: Int32Array;
  readonly previousRaster: Int32Array;
  readonly output: Int32Array;
  readonly previousOutput: Int32Array;
  readonly view: Float32Array;
  readonly proj: Float32Array;
  readonly viewProj: Float32Array;
  readonly previousView: Float32Array;
  readonly previousProj: Float32Array;
  readonly previousViewProj: Float32Array;
  /** The sub-pixel jitter in raster pixels, 0 without a temporal resolve. */
  readonly jitter: Float32Array;
  readonly previousJitter: Float32Array;
  /** Planes culling uses: the camera's, widened by the jitter envelope when a resolve runs. */
  readonly planes: Float32Array;
  /** Engine frame the record was last written in (0 before the first). */
  frame: number;
  /** Frames of this view before this one that colour and visibility history reach back (0 when invalid). */
  colorAge: number;
  visibilityAge: number;
  /** Whether last frame's colour, or visibility result, of this view may be used. */
  colorValid: boolean;
  visibilityValid: boolean;
  /** Why the last invalidation happened; it stays until the next one. */
  reason: ViewInvalidation;
}

/** The record as the engine writes it. Methods, so that the renderer's start does not import this module. */
export interface ViewRecordWriter extends ViewRecord {
  /**
   * Writes the record for a frame that draws `camera` (updated for this frame) into a `rasterWidth` × `rasterHeight`
   * raster and the output rectangle. `resolve` says a temporal resolve runs; `view` that a camera view draws, whose
   * histories end when a frame is drawn without it (the shared poses moved on) and whose colour history restarts on a
   * changed projection matrix (an off-axis portal lens is not reprojected). A single camera keeps both, as frames of a
   * view list between its own leave its shot continuous (the game cuts it when it is not). The jitter is written
   * afterwards by the resolve (setJitter).
   */
  write(
    scene: object, camera: Camera, frame: number, rasterWidth: number, rasterHeight: number,
    outputX: number, outputY: number, outputWidth: number, outputHeight: number, resolve: boolean, view: boolean,
  ): void;
  /** Makes the next frame of the view start both histories afresh, for `reason`; 'released' does so at once. */
  invalidate(reason: ViewInvalidation): void;
  /** A shared record can outlive its last scene, even on a frame without a temporal resolve. */
  releaseScene(scene: object): void;
  /** The resolve's jitter for the frame written, in raster pixels. */
  setJitter(x: number, y: number): void;
  /** The resolve starts afresh on a frame the record calls valid (its targets were remade). */
  dropColor(): void;
  /** The resolve's history is at output size (the upscaler's): a change of raster alone keeps the colour history. */
  outputHistory: boolean;
}

interface ViewRecordState extends ViewRecordWriter {
  /** Set by invalidate until the next frame takes it. */
  pending: ViewInvalidation;
  scene: object | null;
  camera: object | null;
  ortho: boolean;
  /** Whether last frame resolved. */
  resolved: boolean;
}

/** The camera's view-projection scaled for widening, reused. */
const widened = mat4.create();

export function createViewRecord(): ViewRecordWriter {
  const record: ViewRecordState = {
    raster: new Int32Array(4), previousRaster: new Int32Array(4), output: new Int32Array(4), previousOutput: new Int32Array(4),
    view: mat4.create(), proj: mat4.create(), viewProj: mat4.create(), previousView: mat4.create(), previousProj: mat4.create(), previousViewProj: mat4.create(),
    jitter: new Float32Array(2), previousJitter: new Float32Array(2), planes: new Float32Array(24), outputHistory: false,
    frame: 0, colorAge: 0, visibilityAge: 0, colorValid: false, visibilityValid: false, reason: 'none',
    pending: 'first', scene: null, camera: null, ortho: false, resolved: false,
    write, invalidate, setJitter, dropColor,
    releaseScene(scene) { if (this.scene === scene) this.invalidate('released'); },
  };
  return record;
}

function invalidate(this: ViewRecordState, reason: ViewInvalidation): void {
  // A first frame stays a first frame: there is nothing older to lose.
  if (this.pending !== 'first') this.pending = reason;
  if (reason === 'released') {
    this.scene = this.camera = null;
    this.colorValid = this.visibilityValid = false;
    this.colorAge = this.visibilityAge = 0;
    this.reason = reason;
  }
}

function setJitter(this: ViewRecordState, x: number, y: number): void {
  this.jitter[0] = x; this.jitter[1] = y;
}

function dropColor(this: ViewRecordState): void {
  this.colorValid = false;
  this.colorAge = 0;
  this.reason = 'resolve';
}

function write(
  this: ViewRecordState, scene: object, camera: Camera, frame: number, rasterWidth: number, rasterHeight: number,
  outputX: number, outputY: number, outputWidth: number, outputHeight: number, resolve: boolean, view: boolean,
): void {
  const r = this;
  const ortho = camera.proj[15] !== 0, raster = r.raster, output = r.output;
  let both: ViewInvalidation = r.pending, color: ViewInvalidation = 'none';
  // Another raster loses what was kept at raster size; an output history keeps its colour and last frame's matrices.
  const scaled = raster[2] !== rasterWidth || raster[3] !== rasterHeight;
  if (both === 'none') {
    if (r.scene !== scene) both = 'scene';
    else if (r.camera !== camera) both = 'camera';
    else if (view && frame !== r.frame + 1 && frame !== r.frame) both = 'continuity';
    else if (scaled && !r.outputHistory || output[2] !== outputWidth || output[3] !== outputHeight) both = 'resize';
    else if (r.ortho !== ortho) both = 'projection';
  }
  if (both === 'none' && resolve) {
    if (!r.resolved) color = 'resolve';
    else if (view) {
      const proj = camera.proj, last = r.proj;
      for (let k = 0; k < 16; k++) if (last[k] !== proj[k]) { color = 'projection'; break; }
    }
  }
  const kept = both === 'none', visibilityValid = kept && !scaled, colorValid = resolve && kept && color === 'none';
  if (kept) {
    r.previousRaster.set(raster); r.previousOutput.set(output);
    r.previousView.set(r.view); r.previousProj.set(r.proj); r.previousViewProj.set(r.viewProj);
    r.previousJitter.set(r.jitter);
  }
  raster[2] = rasterWidth; raster[3] = rasterHeight;
  output[0] = outputX; output[1] = outputY; output[2] = outputWidth; output[3] = outputHeight;
  r.view.set(camera.view); r.proj.set(camera.proj); r.viewProj.set(camera.viewProj);
  r.jitter[0] = r.jitter[1] = 0;
  if (!kept) {
    r.previousRaster.set(raster); r.previousOutput.set(output);
    r.previousView.set(r.view); r.previousProj.set(r.proj); r.previousViewProj.set(r.viewProj);
    r.previousJitter.set(r.jitter);
  }
  r.visibilityAge = visibilityValid ? r.visibilityAge + 1 : 0;
  r.colorAge = colorValid ? r.colorAge + 1 : 0;
  r.visibilityValid = visibilityValid;
  r.colorValid = colorValid;
  if (!kept) r.reason = both;
  else if (scaled) r.reason = 'resize';
  else if (color !== 'none') r.reason = color;
  r.pending = 'none';
  r.scene = scene; r.camera = camera; r.ortho = ortho; r.frame = frame; r.resolved = resolve;
  if (!resolve) {
    r.planes.set(camera.planes);
    return;
  }
  // The jitter moves NDC by under 1 / rasterWidth and 1 / rasterHeight: scale x and y of clip space down by that much
  // and the frustum of the result holds every jittered frustum.
  const m = camera.viewProj, sx = rasterWidth / (rasterWidth + 1), sy = rasterHeight / (rasterHeight + 1);
  widened.set(m);
  for (let k = 0; k < 16; k += 4) { widened[k] = m[k] * sx; widened[k + 1] = m[k + 1] * sy; }
  mat4.frustumPlanes(r.planes, widened);
}
