// A KTX2 writer for tests of tools/pack/ktx2.ts: one texture's levels as an encoder writes them, whole or
// supercompressed with Zstandard or zlib, with the header fields and key/value data a test wants to vary.

import { deflateSync, zstdCompressSync } from 'node:zlib';

export interface TestKtx2 {
  vkFormat: number;
  width: number;
  height: number;
  /** Blocks of each level, largest first. */
  levels: Uint8Array[];
  /** 0 none, 1 BasisLZ, 2 Zstandard, 3 zlib. */
  scheme?: number;
  /** The KTXorientation value, written when given. */
  orientation?: string;
  depth?: number;
  layers?: number;
  faces?: number;
  /** The header's levelCount, when it should differ from levels.length (0: "make the mips at load"). */
  levelCount?: number;
}

export function encodeTestKtx2(t: TestKtx2): Uint8Array {
  const scheme = t.scheme ?? 0;
  const stored = t.levels.map((l) => (scheme === 2 ? new Uint8Array(zstdCompressSync(l)) : scheme === 3 ? new Uint8Array(deflateSync(l)) : l));
  const kvd: number[] = [];
  if (t.orientation !== undefined) {
    const entry = [...new TextEncoder().encode('KTXorientation'), 0, ...new TextEncoder().encode(t.orientation), 0];
    kvd.push(entry.length & 255, (entry.length >> 8) & 255, 0, 0, ...entry);
    while (kvd.length % 4 !== 0) kvd.push(0);
  }
  const indexEnd = 80 + t.levels.length * 24, kvdOffset = indexEnd;
  // Level data after the key/value data, smallest level first, each 16-byte aligned.
  let at = Math.ceil((kvdOffset + kvd.length) / 16) * 16;
  const offsets: number[] = new Array(t.levels.length);
  for (let k = t.levels.length - 1; k >= 0; k--) {
    offsets[k] = at;
    at = Math.ceil((at + stored[k].length) / 16) * 16;
  }
  const out = new Uint8Array(at), dv = new DataView(out.buffer);
  out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = [t.vkFormat, 1, t.width, t.height, t.depth ?? 0, t.layers ?? 0, t.faces ?? 1, t.levelCount ?? t.levels.length, scheme];
  header.forEach((v, i) => dv.setUint32(12 + i * 4, v, true));
  // No data format descriptor: the reader takes the format from vkFormat.
  dv.setUint32(48, 0, true); dv.setUint32(52, 0, true);
  dv.setUint32(56, kvd.length > 0 ? kvdOffset : 0, true); dv.setUint32(60, kvd.length, true);
  out.set(kvd, kvdOffset);
  t.levels.forEach((l, k) => {
    const o = 80 + k * 24;
    dv.setUint32(o, offsets[k], true);
    dv.setUint32(o + 8, stored[k].length, true);
    dv.setUint32(o + 16, l.length, true);
    out.set(stored[k], offsets[k]);
  });
  return out;
}
