// A KTX2 writer for tests of the Basis Universal reader (src/pack/basis-ktx2.ts): a UASTC or ETC1S file with the data
// format descriptor, key/value data, supercompression global data and levels a test wants, including ones a writer
// must not produce. Fields follow the KTX File Format Specification 2.0 and the Khronos Data Format Specification.

import { deflateSync, zstdCompressSync } from 'node:zlib';

export interface TestBasisKtx2 {
  /** 166 UASTC, 163 ETC1S (KHR_DF_MODEL_*). */
  model: number;
  /** A channel id per sample. */
  channels: number[];
  width: number;
  height: number;
  /** Each level as the reader decodes it (UASTC blocks; ETC1S slices), largest first. */
  levels: Uint8Array[];
  /** 0 none, 1 BasisLZ, 2 Zstandard, 3 zlib (levels are compressed here for 2 and 3). */
  scheme?: number;
  /** KHR_DF_TRANSFER_*: 1 linear (default), 2 sRGB. */
  transfer?: number;
  primaries?: number;
  flags?: number;
  globalData?: Uint8Array;
  /** Key/value entries: a string value is written with its NUL. */
  kvd?: [string, string | Uint8Array][];
  vkFormat?: number;
  depth?: number;
  layers?: number;
  faces?: number;
  levelCount?: number;
}

export function encodeTestBasisKtx2(t: TestBasisKtx2): Uint8Array {
  const scheme = t.scheme ?? (t.model === 163 ? 1 : 0);
  const stored = t.levels.map((l) => (scheme === 2 ? new Uint8Array(zstdCompressSync(l)) : scheme === 3 ? new Uint8Array(deflateSync(l)) : l));
  const enc = new TextEncoder();
  // Data format descriptor: total size, then one basic block of 24 bytes and 16 per sample.
  const samples = t.channels.length, block = 24 + samples * 16, dfd = new Uint8Array(4 + block), dv0 = new DataView(dfd.buffer);
  dv0.setUint32(0, dfd.length, true);
  dv0.setUint32(4, 0, true); // vendor 0 (Khronos), descriptor type 0 (basic)
  dv0.setUint32(8, 2 | (block << 16), true);
  dfd.set([t.model, t.primaries ?? 1, t.transfer ?? 1, t.flags ?? 0], 12);
  dfd.set([3, 3, 0, 0], 16);
  const plane = t.model === 166 ? 16 : 8;
  dfd.set(t.channels.map(() => plane), 20);
  t.channels.forEach((c, s) => {
    const o = 28 + s * 16, bits = plane * 8;
    dv0.setUint32(o, (s * bits) | ((bits - 1) << 16) | (c << 24), true);
    dv0.setUint32(o + 8, 0, true);
    dv0.setUint32(o + 12, 0xffffffff, true);
  });
  const kvd: number[] = [];
  for (const [key, value] of t.kvd ?? []) {
    const v = typeof value === 'string' ? [...enc.encode(value), 0] : [...value];
    const entry = [...enc.encode(key), 0, ...v];
    kvd.push(...[0, 8, 16, 24].map((s) => (entry.length >>> s) & 255), ...entry);
    while (kvd.length % 4 !== 0) kvd.push(0);
  }
  const sgd = t.globalData ?? new Uint8Array(0);
  const indexEnd = 80 + t.levels.length * 24, dfdOffset = indexEnd, kvdOffset = dfdOffset + dfd.length;
  const sgdOffset = sgd.length > 0 ? Math.ceil((kvdOffset + kvd.length) / 8) * 8 : 0;
  let at = Math.ceil(((sgd.length > 0 ? sgdOffset + sgd.length : kvdOffset + kvd.length)) / 16) * 16;
  const offsets: number[] = new Array(t.levels.length);
  for (let k = t.levels.length - 1; k >= 0; k--) {
    offsets[k] = at;
    at = Math.ceil((at + stored[k].length) / 16) * 16;
  }
  const out = new Uint8Array(at), dv = new DataView(out.buffer);
  out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = [t.vkFormat ?? 0, 1, t.width, t.height, t.depth ?? 0, t.layers ?? 0, t.faces ?? 1, t.levelCount ?? t.levels.length, scheme];
  header.forEach((v, i) => dv.setUint32(12 + i * 4, v, true));
  dv.setUint32(48, dfdOffset, true); dv.setUint32(52, dfd.length, true);
  dv.setUint32(56, kvd.length > 0 ? kvdOffset : 0, true); dv.setUint32(60, kvd.length, true);
  dv.setUint32(64, sgdOffset, true); dv.setUint32(72, sgd.length, true);
  out.set(dfd, dfdOffset);
  out.set(kvd, kvdOffset);
  out.set(sgd, sgdOffset);
  t.levels.forEach((l, k) => {
    const o = 80 + k * 24;
    dv.setUint32(o, offsets[k], true);
    dv.setUint32(o + 8, stored[k].length, true);
    dv.setUint32(o + 16, scheme === 1 ? 0 : l.length, true);
    out.set(stored[k], offsets[k]);
  });
  return out;
}
