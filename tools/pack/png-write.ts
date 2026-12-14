// PNG files of pixels the packer makes itself (impostor atlases): 8-bit RGBA, one IDAT, every row unfiltered. The
// image data is a zlib stream (RFC 1950) at zlib's default level: its two-byte header, raw DEFLATE from the
// deflateRaw codec at that level, and the Adler-32 of the filtered rows. With Node's zlib as the codec the file is the
// one tools/bench/png.ts encodePng writes, byte for byte, so an atlas and the hash the TOC keeps of it stay the same.
//
// Reference: PNG (Third Edition), W3C, chapters 5, 7 and 11; RFC 1950.

import { crc32 } from '../../src/asset/pack-format.ts';
import { fail } from '../../src/core/assert.ts';
import type { DeflateSettings, PackCodecs } from './codecs.ts';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** zlib's default compression (Z_DEFAULT_COMPRESSION) and memory level, which the zlib header below declares. */
const DEFAULT_DEFLATE: DeflateSettings = { level: 6, memLevel: 8 };
/** CMF: deflate with a 32 KiB window; FLG: the default level, no dictionary, and the check bits (RFC 1950 § 2.2). */
const ZLIB_HEADER = [0x78, 0x9c];

/** RFC 1950 § 8: two sums modulo 65521, folded at most every 5552 bytes so they stay exact in 32 bits. */
function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let o = 0; o < bytes.length;) {
    const end = Math.min(bytes.length, o + 5552);
    for (; o < end; o++) { a += bytes[o]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function u32(out: Uint8Array, at: number, v: number): void {
  out[at] = v >>> 24; out[at + 1] = v >>> 16; out[at + 2] = v >>> 8; out[at + 3] = v;
}

/** A PNG file of `width` × `height` RGBA8 texels (rows top to bottom, alpha not premultiplied). */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array, deflateRaw: NonNullable<PackCodecs['deflateRaw']>): Uint8Array {
  const stride = width * 4;
  if (rgba.length !== stride * height) fail(`png: ${rgba.length} bytes for ${width}x${height}`);
  // Filter type 0 (None) before each row.
  const rows = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) rows.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const body = deflateRaw(rows, DEFAULT_DEFLATE);
  const idat = new Uint8Array(ZLIB_HEADER.length + body.length + 4);
  idat.set(ZLIB_HEADER);
  idat.set(body, ZLIB_HEADER.length);
  u32(idat, idat.length - 4, adler32(rows));
  const ihdr = new Uint8Array(13);
  u32(ihdr, 0, width);
  u32(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGB and alpha
  const chunks: [string, Uint8Array][] = [['IHDR', ihdr], ['IDAT', idat], ['IEND', new Uint8Array(0)]];
  const out = new Uint8Array(SIGNATURE.length + chunks.reduce((n, [, data]) => n + 12 + data.length, 0));
  out.set(SIGNATURE);
  let at = SIGNATURE.length;
  for (const [name, data] of chunks) {
    u32(out, at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = name.charCodeAt(i);
    out.set(data, at + 8);
    // The checksum covers the chunk's name and data, not its length.
    u32(out, at + 8 + data.length, crc32(out.subarray(at + 4, at + 8 + data.length)));
    at += 12 + data.length;
  }
  return out;
}
