// Small files whose compressed data expands far beyond what their own headers declare, for
// test/pack/decompression-limits.test.ts: a PNG whose image data inflates to hundreds of megabytes for an 8 × 8 image,
// and KTX2 files whose one 4 × 4 level (16 bytes) is supercompressed with zlib or Zstandard into the same flood. The
// streams are written here from RFC 1950, RFC 1951 and RFC 8878, a few hundred kilobytes or less each.
//
// Run as a script, it packs one of them in a fresh process and prints what happened, the CPU time it took (time on a
// busy machine would measure the machine) and how far the process's peak resident memory rose, so that a test can
// hold both to a ceiling:
//   node test/pack/hostile-inputs.ts <case> [own|node]

import { deflateSync } from 'node:zlib';
import { buildPack, type BuildOptions, type PackInput } from '../../src/pack/build.ts';
import { crc32 } from '../../src/asset/pack-format.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from './fixtures.ts';

/** What the floods expand to: 256 MiB, far above any header's size and far below what the machine has. */
export const FLOOD_BYTES = 256 * 1024 * 1024;

/**
 * A zlib stream (RFC 1950) of one dynamic DEFLATE block that inflates to about `bytes` zero bytes: a literal 0, then
 * matches of 258 at distance 1, each coded in 2 bits (RFC 1951's densest), then the end of the block.
 */
export function zlibFlood(bytes: number): Uint8Array {
  const matches = Math.ceil((bytes - 1) / 258), out = 1 + matches * 258;
  const bits: number[] = [];
  const put = (value: number, width: number): void => { for (let i = 0; i < width; i++) bits.push((value >> i) & 1); };
  const code = (value: number, width: number): void => { for (let i = width - 1; i >= 0; i--) bits.push((value >> i) & 1); };
  // Final block, dynamic codes: 286 literal/length codes, 2 distance codes, 18 code length code lengths.
  put(1, 1); put(2, 2); put(29, 5); put(1, 5); put(14, 4);
  // Code length code: symbol 18 in 1 bit, symbols 1 and 2 in 2 bits (in the order 16, 17, 18, 0, 8, …, 2, 14, 1).
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1];
  for (const s of order) put(s === 18 ? 1 : s === 1 || s === 2 ? 2 : 0, 3);
  // Their codes: 18 → 0, 1 → 10, 2 → 11.
  const length = (l: 1 | 2): void => code(l === 1 ? 0b10 : 0b11, 2);
  const zeros = (n: number): void => { code(0, 1); put(n - 11, 7); };
  // Literal/length lengths: 0 → 2, 1..255 → 0, 256 → 2, 257..284 → 0, 285 → 1; distance lengths: 0 → 1, 1 → 1.
  length(2); zeros(138); zeros(117); length(2); zeros(28); length(1); length(1); length(1);
  // Codes: 285 → 0, literal 0 → 10, end of block → 11; distance 0 → 0.
  code(0b10, 2);
  const head = bits.length;
  const body = new Uint8Array(2 + Math.ceil((head + 2 * matches + 2) / 8) + 4);
  body[0] = 0x78; body[1] = 0x9c;
  const set = (at: number, b: number): void => { if (b) body[2 + (at >> 3)] |= 1 << (at & 7); };
  bits.forEach((b, i) => set(i, b));
  // Each match and its distance are 0 0: the bytes stay zero. Then the end code.
  set(head + 2 * matches, 1); set(head + 2 * matches + 1, 1);
  // Adler-32 of `out` zero bytes: the first sum stays 1, the second adds 1 per byte.
  const adler = (((out % 65521) << 16) | 1) >>> 0, end = body.length - 4;
  body[end] = adler >>> 24; body[end + 1] = (adler >>> 16) & 255; body[end + 2] = (adler >>> 8) & 255; body[end + 3] = adler & 255;
  return body;
}

/** A Zstandard frame (RFC 8878 § 3.1.1) of RLE blocks of 128 KiB of zeros, about `bytes` in all, 4 bytes per block. */
export function zstdFlood(bytes: number): Uint8Array {
  const blocks = Math.ceil(bytes / 131_072), out = new Uint8Array(4 + 2 + blocks * 4);
  out.set([0x28, 0xb5, 0x2f, 0xfd]);
  // No content size, no checksum, no dictionary; a window of 2^17 bytes, the largest block.
  out[4] = 0x00; out[5] = (17 - 10) << 3;
  for (let k = 0; k < blocks; k++) {
    const header = (131_072 << 3) | (1 << 1) | (k === blocks - 1 ? 1 : 0), at = 6 + k * 4;
    out[at] = header & 255; out[at + 1] = (header >> 8) & 255; out[at + 2] = (header >> 16) & 255; out[at + 3] = 0;
  }
  return out;
}

/** An 8 × 8 RGBA PNG whose image data is `idat` (a zlib stream); the header declares 8 rows of 33 bytes. */
export function pngWith(idat: Uint8Array): Uint8Array {
  const chunk = (name: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, 8); dv.setUint32(4, 8); ihdr[8] = 8; ihdr[9] = 6;
  const parts = [Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** A KTX2 file of one 4 × 4 BC7 sRGB level (16 bytes, as its index says) stored as `stored` with `scheme` (2 or 3). */
export function ktx2With(stored: Uint8Array, scheme: 2 | 3): Uint8Array {
  const out = new Uint8Array(112 + stored.length), dv = new DataView(out.buffer);
  out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
  // vkFormat 146, type size 1, 4 × 4, not 3D, no layers, one face, one level, the scheme.
  [146, 1, 4, 4, 0, 0, 1, 1, scheme].forEach((v, i) => dv.setUint32(12 + i * 4, v, true));
  dv.setUint32(80, 112, true);
  dv.setUint32(88, stored.length, true);
  dv.setUint32(96, 16, true);
  out.set(stored, 112);
  return out;
}

/** A quad whose base colour texture is `png`, as a GLB. */
export function quadWith(png: Uint8Array): Uint8Array {
  const g = new GltfBuilder();
  const material = g.material({ pbrMetallicRoughness: { baseColorTexture: { index: g.texture(g.image(png, 'image/png', 'flood')) } } });
  const mesh = g.mesh({ primitives: [{
    attributes: {
      POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 'VEC3', { minMax: true }),
      TEXCOORD_0: g.accessor([0, 0, 1, 0, 1, 1, 0, 1], 'VEC2'),
    },
    indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }), material,
  }] });
  g.scene([g.node({ name: 'quad', mesh })]);
  return g.glb();
}

/** The quad's texture when the flood is elsewhere: an 8 × 8 PNG whose 264 bytes of rows are all zero. */
const quietPng = (): Uint8Array => pngWith(new Uint8Array(deflateSync(new Uint8Array(264))));

/** The hostile cases: what is packed and with which options. */
export const CASES: Readonly<Record<string, () => { inputs: PackInput[]; options: BuildOptions }>> = {
  // A PNG texture that BuildOptions.compress decodes to make its BC7 variant, that an impostor reads as base colour,
  // and a PNG density sheet.
  png: () => ({ inputs: [{ file: 'quad.glb', bytes: quadWith(pngWith(zlibFlood(FLOOD_BYTES))) }], options: { compress: ['bc'] } }),
  'png-impostor': () => ({ inputs: [{ file: 'quad.glb', bytes: quadWith(pngWith(zlibFlood(FLOOD_BYTES))), impostor: { grid: 2, tile: 8 } }], options: {} }),
  'png-volume': () => ({
    inputs: [{ file: 'quad.glb', bytes: quadWith(quietPng()), volumes: [{ name: 'fog', file: 'fog.png', width: 8, height: 8, depth: 1, bytes: pngWith(zlibFlood(FLOOD_BYTES)) }] }],
    options: {},
  }),
  // The quad's texture with a pre-encoded variant whose level is supercompressed with zlib or Zstandard.
  'ktx2-zlib': () => ({ inputs: [{ file: 'quad.glb', bytes: quadWith(quietPng()), textureVariants: [{ image: 0, file: 'flood.ktx2', bytes: ktx2With(zlibFlood(FLOOD_BYTES), 3) }] }], options: {} }),
  'ktx2-zstd': () => ({ inputs: [{ file: 'quad.glb', bytes: quadWith(quietPng()), textureVariants: [{ image: 0, file: 'flood.ktx2', bytes: ktx2With(zstdFlood(FLOOD_BYTES), 2) }] }], options: {} }),
};

/** What packing a case gave in a fresh process: the error or warnings, the CPU time, and the rise of the peak resident memory. */
export interface CaseRun {
  error: { name: string; message: string } | null;
  warnings: string[];
  cpuMs: number;
  peakRiseMiB: number;
}

/** CPU time of this process so far, user and system, in milliseconds. */
export const cpuMs = (): number => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

if (import.meta.main) {
  const [name, codecs = 'own'] = process.argv.slice(2);
  const { inputs, options } = CASES[name]();
  const before = process.resourceUsage().maxRSS, started = cpuMs();
  let error: CaseRun['error'] = null, warnings: string[] = [];
  try {
    warnings = buildPack(inputs, codecs === 'node' ? { ...options, codecs: nodeCodecs } : options).warnings;
  } catch (e) {
    error = { name: (e as Error).name, message: (e as Error).message };
  }
  const run: CaseRun = { error, warnings, cpuMs: Math.round(cpuMs() - started), peakRiseMiB: Math.round((process.resourceUsage().maxRSS - before) / 1024) };
  process.stdout.write(JSON.stringify(run));
}
