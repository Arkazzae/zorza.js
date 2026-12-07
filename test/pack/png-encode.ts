// A PNG writer for tests of tools/pack/png-pixels.ts: any colour type and bit depth, Adam7 interlacing, a chosen
// filter per row, PLTE and tRNS, and the image data split over several IDAT chunks. Samples are given at the
// image's own bit depth; what they decode to is the test's to say.

import { crc32, deflateSync } from 'node:zlib';

export interface TestPng {
  width: number;
  height: number;
  /** 0 grey, 2 RGB, 3 palette, 4 grey and alpha, 6 RGBA. */
  type: 0 | 2 | 3 | 4 | 6;
  depth: 1 | 2 | 4 | 8 | 16;
  interlace?: boolean;
  /** Palette entries as R, G, B bytes. */
  palette?: number[];
  trns?: number[];
  /** The samples of pixel (x, y), at `depth` bits each: 1, 3, 1 (index), 2 or 4 of them. */
  pixel(x: number, y: number): number[];
  /** The filter of row `y` of a pass (default: y mod 5, every filter in turn). */
  filter?(y: number): number;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as const;
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

function chunk(name: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export function encodeTestPng(p: TestPng): Uint8Array {
  const channels = CHANNELS[p.type], bits = channels * p.depth, bpp = Math.max(1, bits >> 3);
  const passes = p.interlace ? ADAM7 : [[0, 0, 1, 1]];
  const raw: number[] = [];
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((p.width - x0) / dx), ph = Math.ceil((p.height - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    const stride = Math.ceil((pw * bits) / 8);
    let prev = new Uint8Array(stride);
    for (let y = 0; y < ph; y++) {
      const row = new Uint8Array(stride);
      let bit = 0;
      for (let x = 0; x < pw; x++) {
        for (const v of p.pixel(x0 + x * dx, y0 + y * dy)) {
          if (p.depth === 16) { row[bit >> 3] = v >> 8; row[(bit >> 3) + 1] = v & 255; }
          else if (p.depth === 8) row[bit >> 3] = v;
          else row[bit >> 3] |= v << (8 - p.depth - (bit & 7));
          bit += p.depth;
        }
      }
      const f = p.filter ? p.filter(y) : y % 5;
      raw.push(f);
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        let predict = 0;
        if (f === 1) predict = a;
        else if (f === 2) predict = b;
        else if (f === 3) predict = (a + b) >> 1;
        else if (f === 4) {
          const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c);
          predict = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        raw.push((row[i] - predict) & 255);
      }
      prev = row;
    }
  }
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, p.width); dv.setUint32(4, p.height);
  ihdr.set([p.depth, p.type, 0, 0, p.interlace ? 1 : 0], 8);
  const data = new Uint8Array(deflateSync(new Uint8Array(raw)));
  const half = data.length >> 1;
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(p.palette ? [chunk('PLTE', new Uint8Array(p.palette))] : []),
    ...(p.trns ? [chunk('tRNS', new Uint8Array(p.trns))] : []),
    chunk('IDAT', data.subarray(0, half)),
    chunk('IDAT', data.subarray(half)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of parts) { out.set(c, at); at += c.length; }
  return out;
}

/** An 8-bit RGBA PNG of `rgba` (4 bytes per texel). */
export function rgbaPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  return encodeTestPng({ width, height, type: 6, depth: 8, pixel: (x, y) => [...rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)] });
}
