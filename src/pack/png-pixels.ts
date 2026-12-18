// PNG to RGBA8 for the packer's compressed texture variants: every colour type and bit depth of the PNG
// specification, Adam7 interlacing and tRNS transparency, with the image data inflated by the inflate codec. The bytes
// come out as a browser decodes them for the engine (createImageBitmap with colorSpaceConversion 'none'): no gamma or
// colour profile is applied, 16-bit samples are scaled to 8 bits (v · 255 / 65535, rounded) and samples of 1 to 4 bits
// are scaled up to the full 8-bit range.
//
// The header is checked before anything is decoded: IHDR first and once, 13 bytes, and an image of at most
// MAX_PNG_SIDE texels on a side and MAX_PNG_TEXELS in all (an 8,192 × 8,192 image; its RGBA8 is 256 MiB). Larger images
// are refused rather than decoded: no texture a pack is meant for needs more, and the size bounds what decoding costs.
//
// Reference: PNG (Third Edition), W3C, chapters 7 to 11.

import type { Inflate } from './codecs.ts';
import { GlbError, MAX_PNG_SIDE, MAX_PNG_TEXELS } from './limits.ts';

export interface RgbaPixels {
  readonly width: number;
  readonly height: number;
  /** 4 bytes per texel (R, G, B, A, alpha not premultiplied), rows top to bottom. */
  readonly rgba: Uint8Array;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// The largest image the packer decodes, in limits.ts so the pack workers' client reads it without this decoder.
export { MAX_PNG_SIDE, MAX_PNG_TEXELS } from './limits.ts';
/** Channels per colour type: 0 grey, 2 RGB, 3 palette, 4 grey and alpha, 6 RGBA. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS: Record<number, readonly number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
/** Adam7 passes: first column, first row, column step, row step. */
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

/** The texels of a PNG file; throws a GlbError naming what it could not read (the caller adds the file). */
export function decodePngPixels(png: Uint8Array, inflate: Inflate): RgbaPixels {
  if (png.length < 8 || SIGNATURE.some((b, i) => png[i] !== b)) throw new GlbError('png: not a PNG file (bad signature)');
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let width = 0, height = 0, depth = 0, type = -1, interlace = 0;
  let palette: Uint8Array | null = null, trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  for (let o = 8; ; ) {
    if (o + 8 > png.length) throw new GlbError('png: the file ends before its IEND chunk');
    const length = dv.getUint32(o), name = String.fromCharCode(png[o + 4], png[o + 5], png[o + 6], png[o + 7]);
    if (o + 12 + length > png.length) throw new GlbError(`png: chunk ${name} runs past the end of the file`);
    const data = png.subarray(o + 8, o + 8 + length);
    // PNG § 5.6: IHDR shall be first, and appears once.
    if ((o === 8) !== (name === 'IHDR')) throw new GlbError(o === 8 ? `png: its first chunk is ${name}, not IHDR` : 'png: a second IHDR chunk');
    if (name === 'IHDR') {
      if (length !== 13) throw new GlbError(`png: its IHDR chunk holds ${length} bytes, not 13`);
      width = dv.getUint32(o + 8); height = dv.getUint32(o + 12);
      depth = data[8]; type = data[9]; interlace = data[12];
      if (CHANNELS[type] === undefined) throw new GlbError(`png: unknown colour type ${type}`);
      if (!DEPTHS[type].includes(depth)) throw new GlbError(`png: bit depth ${depth} is not allowed for colour type ${type}`);
      if (data[10] !== 0 || data[11] !== 0 || interlace > 1) throw new GlbError('png: unknown compression, filter or interlace method');
      if (width === 0 || height === 0) throw new GlbError(`png: size ${width} × ${height}`);
      if (width > MAX_PNG_SIDE || height > MAX_PNG_SIDE || width * height > MAX_PNG_TEXELS) {
        throw new GlbError(`png: ${width} × ${height} is larger than the packer decodes (${MAX_PNG_SIDE} texels on a side, ${MAX_PNG_TEXELS} in all)`);
      }
    } else if (name === 'PLTE') palette = data;
    else if (name === 'tRNS') trns = data;
    else if (name === 'IDAT') idat.push(data);
    else if (name === 'IEND') break;
    o += 12 + length;
  }
  if (type < 0) throw new GlbError('png: no IHDR chunk');
  if (type === 3 && palette === null) throw new GlbError('png: a palette image without a PLTE chunk');
  // The IDAT chunks' data, in order, is one zlib stream. It "decompresses to filtered image data" (PNG § 10.2): every
  // non-empty pass's rows, each a filter byte and its packed samples (§ 7.3, § 9.1). That is exactly what the header
  // gives, so the stream is inflated into that many bytes and no more: longer data is refused, and so is shorter.
  // (The "unused trailing bytes at the end of the final IDAT chunk", which "a decoder should ignore" (§ 11.2.3), follow
  // the zlib stream and are not inflated.)
  const stream = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  let filled = 0;
  for (const d of idat) { stream.set(d, filled); filled += d.length; }
  const channels = CHANNELS[type], bitsPerPixel = channels * depth, bpp = Math.max(1, bitsPerPixel >> 3);
  const passes = interlace === 1 ? ADAM7 : [[0, 0, 1, 1]];
  let expected = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((width - x0) / dx), ph = Math.ceil((height - y0) / dy);
    if (pw > 0 && ph > 0) expected += ph * (1 + Math.ceil((pw * bitsPerPixel) / 8));
  }
  let raw: Uint8Array;
  try {
    raw = inflate(stream, expected);
  } catch (e) {
    throw new GlbError(`png: its image data (${stream.length} bytes) for ${width} × ${height} texels does not inflate to the ${expected} bytes they take (${(e as Error).message})`);
  }
  if (raw.length !== expected) {
    throw new GlbError(`png: its image data (${stream.length} bytes) for ${width} × ${height} texels inflates to ${raw.length} bytes; they take ${expected}`);
  }

  const rgba = new Uint8Array(width * height * 4);
  let at = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((width - x0) / dx), ph = Math.ceil((height - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    const stride = Math.ceil((pw * bitsPerPixel) / 8);
    let prev = new Uint8Array(stride), row = new Uint8Array(stride);
    for (let y = 0; y < ph; y++) {
      const filter = raw[at];
      row.set(raw.subarray(at + 1, at + 1 + stride));
      at += stride + 1;
      unfilter(filter, row, prev, bpp);
      for (let x = 0; x < pw; x++) texel(row, x, (((y0 + y * dy) * width) + x0 + x * dx) * 4);
      [prev, row] = [row, prev];
    }
  }
  return { width, height, rgba };

  /** Sample `c` of pixel `x` in an unfiltered row, at the image's bit depth. */
  function sample(row: Uint8Array, x: number, c: number): number {
    if (depth === 8) return row[x * channels + c];
    if (depth === 16) return (row[(x * channels + c) * 2] << 8) | row[(x * channels + c) * 2 + 1];
    const bit = (x * channels + c) * depth;
    return (row[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
  }

  function to8(v: number): number {
    return depth === 8 ? v : depth === 16 ? Math.round((v * 255) / 65535) : Math.round((v * 255) / ((1 << depth) - 1));
  }

  function texel(row: Uint8Array, x: number, o: number): void {
    if (type === 3) {
      const i = sample(row, x, 0);
      if (i * 3 + 2 >= palette!.length) throw new GlbError(`png: palette index ${i} past its ${palette!.length / 3} entries`);
      rgba[o] = palette![i * 3]; rgba[o + 1] = palette![i * 3 + 1]; rgba[o + 2] = palette![i * 3 + 2];
      rgba[o + 3] = trns !== null && i < trns.length ? trns[i] : 255;
    } else if (type === 0 || type === 4) {
      const g = sample(row, x, 0), v = to8(g);
      rgba[o] = rgba[o + 1] = rgba[o + 2] = v;
      rgba[o + 3] = type === 4 ? to8(sample(row, x, 1)) : trns !== null && trns.length >= 2 && g === ((trns[0] << 8) | trns[1]) ? 0 : 255;
    } else {
      const r = sample(row, x, 0), g = sample(row, x, 1), b = sample(row, x, 2);
      rgba[o] = to8(r); rgba[o + 1] = to8(g); rgba[o + 2] = to8(b);
      if (type === 6) rgba[o + 3] = to8(sample(row, x, 3));
      else {
        const key = trns !== null && trns.length >= 6;
        rgba[o + 3] = key && r === ((trns![0] << 8) | trns![1]) && g === ((trns![2] << 8) | trns![3]) && b === ((trns![4] << 8) | trns![5]) ? 0 : 255;
      }
    }
  }
}

/** Undoes one scanline's filter in place (PNG § 9). */
function unfilter(filter: number, row: Uint8Array, prev: Uint8Array, bpp: number): void {
  const n = row.length;
  switch (filter) {
    case 0: return;
    case 1: for (let i = bpp; i < n; i++) row[i] = (row[i] + row[i - bpp]) & 255; return;
    case 2: for (let i = 0; i < n; i++) row[i] = (row[i] + prev[i]) & 255; return;
    case 3: for (let i = 0; i < n; i++) row[i] = (row[i] + (((i >= bpp ? row[i - bpp] : 0) + prev[i]) >> 1)) & 255; return;
    case 4:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? row[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        row[i] = (row[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      return;
    default: throw new GlbError(`png: unknown row filter ${filter}`);
  }
}
