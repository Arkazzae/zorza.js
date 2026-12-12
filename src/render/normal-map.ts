// Normal maps from height maps, on the CPU at load: the engine's equivalent of a bump map (three.js bumpMap and
// bumpScale). The height is differentiated once, here, into the tangent-space normal map the forward shaders already
// read, rather than per pixel in a shader of its own; a material with it is an ordinary normal-mapped material.
//
// Convention: the engine's and glTF's (ARCHITECTURE §2). +X (red) along increasing u, +Y (green) towards decreasing
// v, the top of the image, since the vertex bitangent is −∂P/∂v (src/asset/vertex-streams.ts), and z reconstructed.
// For a surface raised by d(x, row) along its normal, with x the column and row the image row, both in texels:
//   n = normalize(−∂d/∂x, +∂d/∂row, 1)
// so a bump's upper side (smaller rows, where the height rises with the row) tilts green up.
//
// Derivative: the 3×3 Sobel operator, divided by 8. On a linear ramp it is exact, as central differences are, and
// both are second-order accurate on smooth heights; the Sobel's [1, 2, 1] weighting across the derivative makes the
// gradient's direction much closer to isotropic (a diagonal edge reads as an axis-aligned one does) and averages the
// rounding of 8-bit heights over three rows, the usual noise of a height drawn on a canvas. Cost: eight reads a texel
// instead of four, at load.
//
// Edges: 'repeat' reads across to the opposite edge, so a tiling height gives a tiling normal map with no seam.
// 'clamp' extends the height linearly past the edge (2·h(0) − h(1)), which makes the derivative there one-sided: a
// ramp stays exact up to the border, where repeating the edge texel (what a clamping sampler would show) halves it.

import { fail } from '../core/assert.ts';
import type { TexturePixels } from '../scene-contract/content-types.ts';

/**
 * A height map in memory: `width` × `height` values, rows top to bottom. One value per texel (`data.length` =
 * width × height): floats used as they are, bytes divided by 255. Or four bytes per texel (RGBA, ImageData's
 * layout), of which NormalMapOptions.channel holds the height, divided by 255.
 */
export interface HeightPixels {
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array | Uint8Array | Uint8ClampedArray;
}

/**
 * Where a height can come from: pixels in memory (HeightPixels, ImageData), or a canvas or ImageBitmap, which is read
 * through a 2D canvas (browser only). A 2D canvas stores premultiplied colour, so a height in RGB is exact only where
 * alpha is 255; keep the image opaque, put the height in alpha, or pass the pixels themselves.
 */
export type HeightSource = HeightPixels | ImageData | HTMLCanvasElement | OffscreenCanvas | ImageBitmap;

export interface NormalMapOptions {
  /**
   * Depth of the relief: how far height 1 stands above height 0, as a fraction of the texture's width (its u
   * extent; texels are taken to be square). A texture that covers 2 m of a surface with strength 0.01 has
   * bumps 2 cm deep. It does not depend on the resolution, so the same height drawn at 512 or 2048 texels gives
   * the same normals. Negative values turn bumps into dents. three.js's bumpScale tilts the normal by bumpScale ×
   * the height difference across one screen pixel, so the two agree where a texel covers one pixel when
   * strength = bumpScale / width in texels (docs/guides/materials-and-textures.md, procedural textures).
   */
  readonly strength: number;
  /** 'repeat' (default, as a material samples): edges read across to the opposite edge, for a tiling texture. 'clamp': one-sided at the edges. */
  readonly wrap?: 'repeat' | 'clamp';
  /** The channel of an RGBA source that holds the height (default 'r'). Ignored for one value per texel. */
  readonly channel?: 'r' | 'g' | 'b' | 'a';
  /** Store green towards increasing v (the DirectX convention), for use outside the engine. Default false: green up, as the engine and glTF read it. */
  readonly invertY?: boolean;
}

const CHANNELS: readonly string[] = ['r', 'g', 'b', 'a'];

/**
 * A tangent-space normal map from a height map, ready for a TextureDesc of usage 'normal' (colorSpace 'linear'):
 * RGBA bytes, R and G the normal's x and y as (n + 1) / 2 × 255 (the engine reads these two), B its z the same way,
 * A 255. Pure CPU, at load; allocates the result and one float per texel (plus a border) while it runs.
 */
export function normalMapFromHeight(source: HeightSource, options: NormalMapOptions): TexturePixels & { readonly data: Uint8Array } {
  const where = 'normalMapFromHeight';
  if (options === null || typeof options !== 'object') fail(`${where}: needs options with a strength`);
  const { strength, wrap = 'repeat', channel = 'r', invertY = false } = options;
  if (typeof strength !== 'number' || !Number.isFinite(strength)) fail(`${where}: strength must be a finite number (got ${String(strength)})`);
  if (wrap !== 'repeat' && wrap !== 'clamp') fail(`${where}: wrap must be 'repeat' or 'clamp' (got ${String(wrap)})`);
  const offset = CHANNELS.indexOf(channel);
  if (offset < 0) fail(`${where}: channel must be 'r', 'g', 'b' or 'a' (got ${String(channel)})`);
  const { width: w, height: h, data, stride } = heightPixels(source, where);

  // Heights with a one-texel border, filled by the edge rule, so the stencil below reads no index out of range.
  const pw = w + 2, ph = h + 2;
  const p = new Float32Array(pw * ph);
  const scale = data instanceof Float32Array ? 1 : 1 / 255;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) p[(y + 1) * pw + x + 1] = data[(y * w + x) * stride + (stride === 4 ? offset : 0)] * scale;
  }
  const repeat = wrap === 'repeat';
  for (let y = 1; y <= h; y++) {
    const r = y * pw;
    p[r] = repeat ? p[r + w] : w > 1 ? 2 * p[r + 1] - p[r + 2] : p[r + 1];
    p[r + w + 1] = repeat ? p[r + 1] : w > 1 ? 2 * p[r + w] - p[r + w - 1] : p[r + w];
  }
  // The border rows last, from rows that already have their border columns: the corners follow the same rule.
  for (let x = 0; x < pw; x++) {
    p[x] = repeat ? p[h * pw + x] : h > 1 ? 2 * p[pw + x] - p[2 * pw + x] : p[pw + x];
    p[(h + 1) * pw + x] = repeat ? p[pw + x] : h > 1 ? 2 * p[h * pw + x] - p[(h - 1) * pw + x] : p[h * pw + x];
  }

  // Slope = strength × width × (height change per texel); the Sobel sums below are 8 × that change.
  const k = (strength * w) / 8, ky = invertY ? -k : k;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const r0 = y * pw, r1 = r0 + pw, r2 = r1 + pw;
    for (let x = 0; x < w; x++) {
      const gx = (p[r0 + x + 2] - p[r0 + x]) + 2 * (p[r1 + x + 2] - p[r1 + x]) + (p[r2 + x + 2] - p[r2 + x]);
      const gy = (p[r2 + x] - p[r0 + x]) + 2 * (p[r2 + x + 1] - p[r0 + x + 1]) + (p[r2 + x + 2] - p[r0 + x + 2]);
      const nx = -k * gx, ny = ky * gy;
      const inv = 127.5 / Math.sqrt(nx * nx + ny * ny + 1);
      const o = (y * w + x) * 4;
      out[o] = Math.round(nx * inv + 127.5);
      out[o + 1] = Math.round(ny * inv + 127.5);
      out[o + 2] = Math.round(inv + 127.5);
      out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

/** The height's pixels, checked: from memory as given, or read from a canvas or bitmap through a 2D canvas. */
function heightPixels(source: HeightSource, where: string): { width: number; height: number; data: HeightPixels['data']; stride: number } {
  if (source === null || typeof source !== 'object') fail(`${where}: the height must be pixels in memory, ImageData, a canvas or an ImageBitmap`);
  const { width: w, height: h } = source;
  if (!(Number.isInteger(w) && w >= 1 && Number.isInteger(h) && h >= 1)) fail(`${where}: width and height must be whole numbers of at least 1 (got ${String(w)} × ${String(h)})`);
  if ('data' in source) {
    const data: unknown = source.data;
    const float = data instanceof Float32Array;
    if (!(float || data instanceof Uint8Array || data instanceof Uint8ClampedArray)) fail(`${where}: data must be a Float32Array, Uint8Array or Uint8ClampedArray`);
    const n = w * h;
    const stride = data.length === n ? 1 : !float && data.length === n * 4 ? 4 : 0;
    if (stride === 0) fail(`${where}: data holds ${data.length} values; ${w} × ${h} needs ${n} (one per texel)${float ? '' : ` or ${n * 4} (RGBA)`}`);
    if (float) for (let i = 0; i < n; i++) if (!Number.isFinite(data[i])) fail(`${where}: height ${i} is not a finite number`);
    return { width: w, height: h, data, stride };
  }
  if (typeof OffscreenCanvas === 'undefined') fail(`${where}: reading a canvas or an ImageBitmap needs a browser (OffscreenCanvas); pass the pixels instead`);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (ctx === null) fail(`${where}: no 2D canvas to read the height through`);
  ctx.drawImage(source, 0, 0);
  return { width: w, height: h, data: ctx.getImageData(0, 0, w, h, { colorSpace: 'srgb' }).data, stride: 4 };
}
