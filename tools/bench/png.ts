// PNG without dependencies, for the benchmark driver: it reads Chrome screenshots, writes difference images
// and encodes the textures of the load benchmark.
// Only what those two need: 8-bit RGB and RGBA, non-interlaced, in; 8-bit RGB or RGBA out.
import * as zlib from 'node:zlib';
import { crc32 as portableCrc32 } from '../../src/asset/pack-format.ts';

// Node releases without zlib.crc32 take the pack format's portable CRC-32. The packer does not use this file: it
// writes its PNGs with src/pack/png-write.ts and decodes them with src/pack/png-pixels.ts.
const { deflateSync, inflateSync, crc32 = portableCrc32 } = zlib;

export interface Rgb8 {
  width: number;
  height: number;
  /** 3 bytes per pixel, rows top to bottom. */
  rgb: Uint8Array;
}

export function decodePng(png: Buffer): Rgb8 {
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const depth = png[24], type = png[25];
  if (depth !== 8 || (type !== 2 && type !== 6)) throw new Error(`png: unsupported depth ${depth} type ${type}`);
  const bpp = type === 6 ? 4 : 3;
  const idat: Buffer[] = [];
  for (let o = 8; o < png.length;) {
    const len = png.readUInt32BE(o), name = png.toString('latin1', o + 4, o + 8);
    if (name === 'IDAT') idat.push(png.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const stride = width * bpp;
  // The rows, each a filter byte and its samples, are all the image data holds: inflate no further.
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: Math.max(1, (stride + 1) * height) });
  const cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = v & 255;
    }
    for (let x = 0; x < width; x++) for (let k = 0; k < 3; k++) rgb[(y * width + x) * 3 + k] = cur[x * bpp + k];
    prev.set(cur);
  }
  return { width, height, rgb };
}

function chunk(name: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(name, 4, 'latin1');
  out.set(data, 8);
  // The checksum covers the chunk name and its data, not the length.
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(left: number, above: number, diagonal: number): number {
  const predicted = left + above - diagonal;
  const dl = Math.abs(predicted - left), da = Math.abs(predicted - above), dd = Math.abs(predicted - diagonal);
  return dl <= da && dl <= dd ? left : da <= dd ? above : diagonal;
}

/** Adaptive chooses the standard filter with the smallest signed residual sum for each row. */
export function encodePng(image: Rgb8 | { width: number; height: number; rgba: Uint8Array } | { width: number; height: number; gray: Uint8Array }, filter: 'none' | 'up' | 'adaptive' = 'none', level = -1): Buffer {
  const { width, height } = image;
  const pixels = 'gray' in image ? image.gray : 'rgba' in image ? image.rgba : image.rgb;
  const bpp = 'gray' in image ? 1 : 'rgba' in image ? 4 : 3;
  const stride = width * bpp;
  if (pixels.length !== stride * height) throw new Error(`png: ${pixels.length} bytes for ${width}x${height}`);
  const raw = new Uint8Array((stride + 1) * height);
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const start = y * stride;
    const offset = y * (stride + 1);
    raw.set(pixels.subarray(start, start + stride), offset + 1);
    if (filter === 'up') {
      raw[offset] = 2;
      if (y > 0) for (let x = 0; x < stride; x++) raw[offset + 1 + x] -= pixels[start - stride + x];
    } else if (filter === 'adaptive') {
      let lowest = Infinity;
      for (let kind = 0; kind < 5; kind++) {
        let score = 0;
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? pixels[start + x - bpp] : 0;
          const above = y > 0 ? pixels[start + x - stride] : 0;
          const diagonal = y > 0 && x >= bpp ? pixels[start + x - stride - bpp] : 0;
          const prediction = kind === 0 ? 0 : kind === 1 ? left : kind === 2 ? above
            : kind === 3 ? (left + above) >> 1 : paeth(left, above, diagonal);
          const residual = (pixels[start + x] - prediction) & 255;
          row[x] = residual;
          score += Math.min(residual, 256 - residual);
        }
        if (score < lowest) {
          lowest = score;
          raw[offset] = kind;
          raw.set(row, offset + 1);
        }
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 'gray' in image ? 0 : 'rgba' in image ? 6 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level })), chunk('IEND', new Uint8Array(0)),
  ]);
}
