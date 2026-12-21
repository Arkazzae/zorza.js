// PIZ decompression of an OpenEXR chunk, written from the file format's description (OpenEXR "Technical Introduction",
// PIZ, and the layout of its Huffman stream): a table of the 16-bit values in use, a canonical Huffman code over them
// with a run-length symbol, and a 2D wavelet transform per channel. The result is the chunk in the uncompressed
// layout: scanline by scanline, each channel's samples in the header's channel order.

import { fail } from '../core/assert.ts';

/** One channel's share of a chunk: samples per row, rows with samples, and 16-bit words per sample (half 1, else 2). */
export interface PizPlane {
  readonly nx: number;
  readonly ny: number;
  readonly words: number;
  /** Whether the channel has a sample in the chunk's row `row` (subsampled channels skip rows). */
  readonly has: (row: number) => boolean;
}

const SYMBOLS = 65537; // 65536 values and the run-length symbol
const BITMAP_BYTES = 8192;
const LONG_ZERO_RUN = 63;
const SHORT_ZERO_RUN = 59;
const FAST_BITS = 14;

/** Code lengths of symbols `first .. last`: 6 bits each, with runs of zeros. Returns the bytes consumed. */
function readLengths(data: Uint8Array, first: number, last: number, lengths: Uint8Array): number {
  let pos = 0, bits = 0, count = 0;
  const take = (n: number): number => {
    while (count < n) {
      if (pos >= data.length) fail('EXR: PIZ code table ends early');
      bits = ((bits << 8) | data[pos++]) & 0xffffff;
      count += 8;
    }
    count -= n;
    return (bits >>> count) & ((1 << n) - 1);
  };
  for (let s = first; s <= last; s++) {
    const l = take(6);
    if (l === LONG_ZERO_RUN || l >= SHORT_ZERO_RUN) {
      const run = l === LONG_ZERO_RUN ? take(8) + 6 : l - SHORT_ZERO_RUN + 2;
      if (s + run > last + 1) fail('EXR: PIZ code table runs past its last symbol');
      s += run - 1;
    } else {
      lengths[s] = l;
    }
  }
  return pos;
}

/** Decodes `out.length` values from the Huffman block `data` (a 20-byte header, the code lengths, then the codes). */
function huffman(data: Uint8Array, out: Uint16Array): void {
  if (data.length < 20) fail('EXR: PIZ Huffman block is shorter than its header');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const first = view.getUint32(0, true), rlc = view.getUint32(4, true), dataBits = view.getUint32(12, true);
  if (first >= SYMBOLS || rlc >= SYMBOLS || first > rlc) fail('EXR: PIZ Huffman symbol range is invalid');
  const lengths = new Uint8Array(SYMBOLS);
  const start = 20 + readLengths(data.subarray(20), first, rlc, lengths);
  if (Math.ceil(dataBits / 8) > data.length - start) fail('EXR: PIZ Huffman data is shorter than its bit count');

  // Canonical codes: codes of one length are consecutive in symbol order, and longer codes come first in value.
  const perLength = new Float64Array(59), base = new Float64Array(59), offset = new Int32Array(59);
  for (let s = first; s <= rlc; s++) perLength[lengths[s]]++;
  for (let l = 58, code = 0; l > 0; l--) {
    base[l] = code;
    code = Math.floor((code + perLength[l]) / 2);
  }
  let used = 0;
  for (let l = 1; l <= 58; l++) {
    offset[l] = used;
    used += perLength[l];
  }
  const symbols = new Int32Array(used), next = offset.slice();
  const fast = new Int32Array(1 << FAST_BITS); // (symbol << 6) | length, 0 where the code is longer
  for (let s = first; s <= rlc; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    const code = base[l] + next[l] - offset[l];
    symbols[next[l]++] = s;
    if (l > FAST_BITS) continue;
    if (code >= 2 ** l) fail('EXR: PIZ Huffman code lengths are over-subscribed');
    fast.fill((s << 6) | l, code << (FAST_BITS - l), (code + 1) << (FAST_BITS - l));
  }

  const end = start + Math.ceil(dataBits / 8);
  let pos = start, buffer = 0, count = 0, left = dataBits, at = 0;
  const fill = (): void => {
    // At most 24 bits are held, so the shifts stay within 32-bit integers.
    while (count <= 16 && pos < end) {
      buffer = ((buffer << 8) | data[pos++]) & 0xffffff;
      count += 8;
    }
  };
  const consume = (n: number): void => {
    if (n > left) fail('EXR: PIZ Huffman data ends inside a code');
    left -= n;
    count -= n;
  };
  while (at < out.length) {
    fill();
    const peek = count >= FAST_BITS ? buffer >>> (count - FAST_BITS) : buffer << (FAST_BITS - count);
    const entry = fast[peek & ((1 << FAST_BITS) - 1)];
    let symbol = entry >> 6;
    if (entry !== 0) {
      consume(entry & 63);
    } else {
      let code = 0, l = 0;
      for (;;) {
        if (++l > 58) fail('EXR: PIZ Huffman data holds an undefined code');
        fill();
        if (count < 1) fail('EXR: PIZ Huffman data ends inside a code');
        code = code * 2 + ((buffer >>> (count - 1)) & 1);
        consume(1);
        if (perLength[l] > 0 && code >= base[l] && code < base[l] + perLength[l]) break;
      }
      symbol = symbols[offset[l] + code - base[l]];
    }
    if (symbol === rlc) {
      fill();
      if (count < 8) fail('EXR: PIZ Huffman data ends inside a run');
      const run = (buffer >>> (count - 8)) & 255;
      consume(8);
      if (at === 0 || run > out.length - at) fail('EXR: PIZ Huffman run does not fit the chunk');
      out.fill(out[at - 1], at, at + run);
      at += run;
    } else {
      out[at++] = symbol;
    }
  }
}

/** The inverse 2D wavelet of one plane: `nx` by `ny` samples `ox` apart in a row and `oy` between rows. */
function wavelet(v: Uint16Array, start: number, nx: number, ox: number, ny: number, oy: number, maxValue: number): void {
  const narrow = maxValue < 1 << 14;
  let a = 0, b = 0;
  const decode = (low: number, high: number): void => {
    if (narrow) {
      const l = (low << 16) >> 16, h = (high << 16) >> 16;
      a = l + (h & 1) + (h >> 1);
      b = a - h;
    } else {
      b = (low - (high >> 1)) & 0xffff;
      a = (high + b - 0x8000) & 0xffff;
    }
  };
  const n = Math.min(nx, ny);
  let p = 1;
  while (p <= n) p *= 2;
  p >>= 1;
  let p2 = p;
  p >>= 1;
  while (p >= 1) {
    const ox1 = ox * p, ox2 = ox * p2, oy1 = oy * p, oy2 = oy * p2;
    let py = start;
    for (; py <= start + oy * (ny - p2); py += oy2) {
      let px = py;
      for (; px <= py + ox * (nx - p2); px += ox2) {
        const p01 = px + ox1, p10 = px + oy1, p11 = p10 + ox1;
        decode(v[px], v[p10]);
        const i00 = a, i10 = b;
        decode(v[p01], v[p11]);
        const i01 = a, i11 = b;
        decode(i00, i01);
        v[px] = a; v[p01] = b;
        decode(i10, i11);
        v[p10] = a; v[p11] = b;
      }
      if (nx & p) {
        const p10 = px + oy1;
        decode(v[px], v[p10]);
        v[p10] = b;
        v[px] = a;
      }
    }
    if (ny & p) {
      for (let px = py; px <= py + ox * (nx - p2); px += ox2) {
        const p01 = px + ox1;
        decode(v[px], v[p01]);
        v[p01] = b;
        v[px] = a;
      }
    }
    p2 = p;
    p >>= 1;
  }
}

/** Decompresses a PIZ chunk of `rows` scanlines whose channels are `planes` into `out` (the uncompressed layout). */
export function unpiz(data: Uint8Array, planes: readonly PizPlane[], rows: number, out: Uint8Array): void {
  if (data.length < 4) fail('EXR: PIZ chunk is too short');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const min = view.getUint16(0, true), max = view.getUint16(2, true);
  const bitmap = new Uint8Array(BITMAP_BYTES);
  let pos = 4;
  if (min <= max) {
    if (max >= BITMAP_BYTES || pos + max - min + 1 > data.length) fail('EXR: PIZ value bitmap is out of range');
    bitmap.set(data.subarray(pos, pos + max - min + 1), min);
    pos += max - min + 1;
  }
  const table = new Uint16Array(65536);
  let used = 0;
  for (let i = 0; i < 65536; i++) if (i === 0 || bitmap[i >> 3] & (1 << (i & 7))) table[used++] = i;
  const maxValue = used - 1;

  if (pos + 4 > data.length) fail('EXR: PIZ chunk ends before its Huffman data');
  const length = view.getInt32(pos, true);
  pos += 4;
  if (length < 0 || pos + length > data.length) fail('EXR: PIZ Huffman length is out of range');
  const words = new Uint16Array(out.length / 2);
  huffman(data.subarray(pos, pos + length), words);

  const starts: number[] = [];
  let start = 0;
  for (const plane of planes) {
    starts.push(start);
    for (let j = 0; j < plane.words; j++) {
      wavelet(words, start + j, plane.nx, plane.words, plane.ny, plane.nx * plane.words, maxValue);
    }
    start += plane.nx * plane.ny * plane.words;
  }
  let at = 0;
  for (let row = 0; row < rows; row++) {
    for (let c = 0; c < planes.length; c++) {
      const plane = planes[c];
      if (!plane.has(row)) continue;
      for (let i = 0, from = starts[c]; i < plane.nx * plane.words; i++, from++) {
        const value = table[words[from]];
        out[at++] = value & 255;
        out[at++] = value >> 8;
      }
      starts[c] += plane.nx * plane.words;
    }
  }
}
