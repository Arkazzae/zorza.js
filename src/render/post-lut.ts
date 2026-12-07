// 3D colour LUTs for the output pass. A LUT maps display-encoded (sRGB) colour
// to display-encoded colour; it is applied after tone mapping, before grain
// and dither. Data layout: RGBA8, size³ texels, red fastest, then green, then
// blue (blue selects the slice), which is exactly the 3D texture upload order.
//
// Strip images (the common interchange format, e.g. a 256×16 or 1024×32 PNG)
// hold the slices side by side: x = red + blue · size, y = green, with green
// growing downwards (image row 0 is green 0). A vertical strip (size × size²)
// stacks the slices instead: x = red, y = green + blue · size.

import { fail } from '../core/assert.ts';

export interface ColorLut {
  /** Texels per axis, 2–64. */
  readonly size: number;
  /** size³ × 4 bytes, RGBA8, red fastest, then green, then blue. */
  readonly data: Uint8Array;
}

export const LUT_DEFAULT_SIZE = 32;

/** Byte offset of texel (r, g, b) in ColorLut.data. */
export function lutIndex(size: number, r: number, g: number, b: number): number {
  return ((b * size + g) * size + r) * 4;
}

/** Fails, naming the rule, unless the output pass can take `lut`: an integer size in 2–64 and size³ × 4 bytes. */
export function checkColorLut(lut: ColorLut): void {
  const n = lut.size;
  if (!(Number.isInteger(n) && n >= 2 && n <= 64)) fail('LUT size must be an integer in 2–64');
  if (lut.data.length !== lutIndex(n, 0, 0, n)) fail(`LUT data must be size³ × 4 = ${n * n * n * 4} bytes`);
}

/** Builds a LUT from a function of display-encoded colour; `rgb` is [0, 1]³ in and out. Load time. */
export function generateLut(size: number, transform: (rgb: Float64Array) => void): ColorLut {
  if (!(Number.isInteger(size) && size >= 2 && size <= 64)) fail('LUT size must be an integer in 2–64');
  const data = new Uint8Array(size * size * size * 4);
  const c = new Float64Array(3);
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    c[0] = r / (size - 1); c[1] = g / (size - 1); c[2] = b / (size - 1);
    transform(c);
    const o = lutIndex(size, r, g, b);
    for (let k = 0; k < 3; k++) data[o + k] = Math.round(Math.min(1, Math.max(0, c[k])) * 255);
    data[o + 3] = 255;
  }
  return { size, data };
}

/** The identity LUT. */
export function neutralLut(size = LUT_DEFAULT_SIZE): ColorLut {
  return generateLut(size, () => {});
}

/**
 * Converts strip pixels (RGBA8, row-major, top row first) into a ColorLut.
 * Horizontal (size² × size) and vertical (size × size²) strips are accepted.
 */
export function lutFromStrip(pixels: Uint8Array | Uint8ClampedArray, width: number, height: number): ColorLut {
  if (pixels.length < width * height * 4) fail('LUT strip: pixel data shorter than width × height × 4');
  const horizontal = width === height * height;
  const vertical = height === width * width;
  if (!horizontal && !vertical) fail(`LUT strip ${width}×${height}: expected size² × size or size × size²`);
  const size = horizontal ? height : width;
  if (size < 2 || size > 64) fail('LUT size must be 2–64');
  const data = new Uint8Array(size * size * size * 4);
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const x = horizontal ? r + b * size : r;
    const y = horizontal ? g : g + b * size;
    const src = (y * width + x) * 4, dst = lutIndex(size, r, g, b);
    data[dst] = pixels[src]; data[dst + 1] = pixels[src + 1]; data[dst + 2] = pixels[src + 2]; data[dst + 3] = 255;
  }
  return { size, data };
}

/** The neutral horizontal strip for a size (what an artist grades in an image editor). */
export function neutralStrip(size = LUT_DEFAULT_SIZE): { width: number; height: number; pixels: Uint8Array } {
  const width = size * size, height = size;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 4;
    pixels[o] = Math.round(((x % size) / (size - 1)) * 255);
    pixels[o + 1] = Math.round((y / (size - 1)) * 255);
    pixels[o + 2] = Math.round((Math.floor(x / size) / (size - 1)) * 255);
    pixels[o + 3] = 255;
  }
  return { width, height, pixels };
}

/** Reads a decoded strip image (browser only; load time). */
export function lutFromImage(image: ImageBitmap): ColorLut {
  const canvas = new OffscreenCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) fail('LUT strip: no 2D context to read the image');
  ctx.drawImage(image, 0, 0);
  const pixels = ctx.getImageData(0, 0, image.width, image.height, { colorSpace: 'srgb' }).data;
  return lutFromStrip(pixels, image.width, image.height);
}

/**
 * CPU reference of the shader lookup: trilinear sample at display colour (r, g, b) in [0, 1],
 * with the half-texel mapping uvw = c · (size − 1) / size + 0.5 / size. Writes [0, 1] values.
 */
export function sampleLut(out: Float64Array, lut: ColorLut, r: number, g: number, b: number): Float64Array {
  const n = lut.size;
  const fr = Math.min(Math.max(r, 0), 1) * (n - 1), fg = Math.min(Math.max(g, 0), 1) * (n - 1), fb = Math.min(Math.max(b, 0), 1) * (n - 1);
  const r0 = Math.min(Math.floor(fr), n - 2), g0 = Math.min(Math.floor(fg), n - 2), b0 = Math.min(Math.floor(fb), n - 2);
  const tr = fr - r0, tg = fg - g0, tb = fb - b0;
  for (let k = 0; k < 3; k++) {
    let v = 0;
    for (let i = 0; i < 8; i++) {
      const dr = i & 1, dg = (i >> 1) & 1, db = (i >> 2) & 1;
      const w = (dr ? tr : 1 - tr) * (dg ? tg : 1 - tg) * (db ? tb : 1 - tb);
      v += w * lut.data[lutIndex(n, r0 + dr, g0 + dg, b0 + db) + k];
    }
    out[k] = v / 255;
  }
  return out;
}
