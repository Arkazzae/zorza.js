// Reference decoders for the blocks src/pack/bc.ts writes, written from the Khronos Data Format Specification
// (BC7: § 21, BC4/BC5: § 20) rather than from the encoder, so a test or a GPU check (bench/gen/compressed-check.ts)
// reads its blocks the way a device does.
// BC7 decodes modes 4, 5 and 6 only, the three the encoder uses, and rejects the others.

import { fail } from '../core/assert.ts';

const W4 = [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64];
const W2 = [0, 21, 43, 64];

class Bits {
  private pos = 0;
  private readonly bytes: Uint8Array;
  private readonly base: number;
  constructor(bytes: Uint8Array, base: number) { this.bytes = bytes; this.base = base; }
  read(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++, this.pos++) v |= ((this.bytes[this.base + (this.pos >> 3)] >> (this.pos & 7)) & 1) << i;
    return v;
  }
}

/** A `bits`-bit endpoint widened to 8 bits by repeating its top bits. */
function expand(q: number, bits: number): number {
  return bits === 8 ? q : (q << (8 - bits)) | (q >> (2 * bits - 8));
}

function interpolate(e0: number, e1: number, w: number): number {
  return ((64 - w) * e0 + w * e1 + 32) >> 6;
}

/** RGBA8 texels of a w × h level from its BC7 blocks. */
export function decodeBc7(blocks: Uint8Array, width: number, height: number): Uint8Array {
  const bw = Math.ceil(width / 4), bh = Math.ceil(height / 4);
  if (blocks.length !== bw * bh * 16) fail(`decodeBc7: expected ${bw * bh * 16} bytes, got ${blocks.length}`);
  const out = new Uint8Array(width * height * 4);
  const texel = new Uint8Array(64);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const b = new Bits(blocks, (by * bw + bx) * 16);
      let mode = 0;
      while (mode < 8 && b.read(1) === 0) mode++;
      if (mode === 6) {
        const e = [0, 0, 0, 0, 0, 0, 0, 0];
        for (let c = 0; c < 4; c++) { e[c] = b.read(7) << 1; e[4 + c] = b.read(7) << 1; }
        const p0 = b.read(1), p1 = b.read(1);
        for (let c = 0; c < 4; c++) { e[c] |= p0; e[4 + c] |= p1; }
        for (let i = 0; i < 16; i++) {
          const k = b.read(i === 0 ? 3 : 4);
          for (let c = 0; c < 4; c++) texel[i * 4 + c] = interpolate(e[c], e[4 + c], W4[k]);
        }
      } else if (mode === 5 || mode === 4) {
        // Mode 5: 7-bit colour, 8-bit alpha, 2-bit indices for both. Mode 4: 5-bit colour, 6-bit alpha, a 2-bit and
        // a 3-bit index set; the index selection bit gives the 2-bit set to colour (0) or to alpha (1).
        const rotation = b.read(2), indexMode = mode === 4 ? b.read(1) : 0;
        const cb = mode === 5 ? 7 : 5, ab = mode === 5 ? 8 : 6;
        const e = [0, 0, 0, 0, 0, 0, 0, 0];
        for (let c = 0; c < 3; c++) { e[c] = expand(b.read(cb), cb); e[4 + c] = expand(b.read(cb), cb); }
        e[3] = expand(b.read(ab), ab); e[7] = expand(b.read(ab), ab);
        const first: number[] = [], second: number[] = [], secondBits = mode === 5 ? 2 : 3;
        for (let i = 0; i < 16; i++) first.push(b.read(i === 0 ? 1 : 2));
        for (let i = 0; i < 16; i++) second.push(b.read(i === 0 ? secondBits - 1 : secondBits));
        const W3 = [0, 9, 18, 27, 37, 46, 55, 64], ws = mode === 5 ? W2 : W3;
        const [ci, cw, ai, aw] = indexMode === 0 ? [first, W2, second, ws] : [second, ws, first, W2];
        for (let i = 0; i < 16; i++) {
          const t = [0, 0, 0, 0];
          for (let c = 0; c < 3; c++) t[c] = interpolate(e[c], e[4 + c], cw[ci[i]]);
          t[3] = interpolate(e[3], e[7], aw[ai[i]]);
          if (rotation !== 0) { const r = rotation - 1, s = t[3]; t[3] = t[r]; t[r] = s; }
          for (let c = 0; c < 4; c++) texel[i * 4 + c] = t[c];
        }
      } else {
        fail(`decodeBc7: block (${bx}, ${by}) uses mode ${mode}; this decoder reads modes 4, 5 and 6`);
      }
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const ox = bx * 4 + x, oy = by * 4 + y;
          if (ox >= width || oy >= height) continue;
          out.set(texel.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4), (oy * width + ox) * 4);
        }
      }
    }
  }
  return out;
}

/** One BC4 channel's 16 values (exact, before any rounding) from 8 bytes at `o`. */
function decodeBc4(blocks: Uint8Array, o: number): number[] {
  const e0 = blocks[o], e1 = blocks[o + 1];
  const pal = [e0, e1];
  if (e0 > e1) for (let k = 1; k <= 6; k++) pal.push(((7 - k) * e0 + k * e1) / 7);
  else { for (let k = 1; k <= 4; k++) pal.push(((5 - k) * e0 + k * e1) / 5); pal.push(0, 255); }
  const b = new Bits(blocks, o + 2);
  const v: number[] = [];
  for (let i = 0; i < 16; i++) v.push(pal[b.read(3)]);
  return v;
}

/** R and G of a w × h level from its BC5 blocks, as exact values in 0..255, two per texel. */
export function decodeBc5(blocks: Uint8Array, width: number, height: number): Float64Array {
  const bw = Math.ceil(width / 4), bh = Math.ceil(height / 4);
  if (blocks.length !== bw * bh * 16) fail(`decodeBc5: expected ${bw * bh * 16} bytes, got ${blocks.length}`);
  const out = new Float64Array(width * height * 2);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const o = (by * bw + bx) * 16;
      const r = decodeBc4(blocks, o), g = decodeBc4(blocks, o + 8);
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const ox = bx * 4 + x, oy = by * 4 + y;
          if (ox >= width || oy >= height) continue;
          out[(oy * width + ox) * 2] = r[y * 4 + x];
          out[(oy * width + ox) * 2 + 1] = g[y * 4 + x];
        }
      }
    }
  }
  return out;
}
