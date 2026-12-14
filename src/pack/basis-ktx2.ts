// The KTX2 container (KTX File Format Specification 2.0) as KHR_texture_basisu uses it: one 2D texture in one of the
// two Basis Universal encodings, BasisLZ/ETC1S or UASTC. This module reads the header, the level index, the data format
// descriptor, the key/value data the packer acts on and the supercompression global data, and gives each level's bytes
// as stored; uastc.ts and etc1s.ts decode them, basis.ts puts the texture together.
//
// What a file may be. vkFormat is VK_FORMAT_UNDEFINED and the descriptor's colour model is KHR_DF_MODEL_UASTC (166)
// or KHR_DF_MODEL_ETC1S (163), with the channel ids the KTX specification lists for each. The texture is 2D: a depth,
// an array of layers, a cube map or an animation (KTXanimData, the ETC1S P-frames of a video) is refused, as the glTF
// extension refuses them. ETC1S is supercompressed with BasisLZ (scheme 1); UASTC is stored whole or with Zstandard or
// zlib (schemes 0, 2 and 3; the glTF extension names 0 and 2), through the packer's codecs.
//
// Every field is checked before it is used: offsets and lengths against the file, a level's size against its block
// count, the descriptor's block sizes against its total, and the texture's size against MAX_BASIS_TEXELS before any
// level is decompressed.
//
// Reference: KTX File Format Specification 2.0 (sections 3 and 4, its BasisLZ appendices), Khronos Data Format
// Specification 1.4 (chapters 4 and 5).

import type { PackCodecs } from './codecs.ts';
import { GlbError } from './glb.ts';

/** The most texels one image may have: 8192 × 8192, so its RGBA8 pixels take at most 256 MiB. */
export const MAX_BASIS_TEXELS = 1 << 26;
/** The longest side one image may have. */
export const MAX_BASIS_SIDE = 16384;

/** KHR_DF_MODEL_ETC1S and KHR_DF_MODEL_UASTC. */
export const MODEL_ETC1S = 163, MODEL_UASTC = 166;
/** KHR_DF_CHANNEL_UASTC_*: RGB, RGBA, RRR, RRRG, RG. */
export const UASTC_RGB = 0, UASTC_RGBA = 3, UASTC_RRR = 4, UASTC_RRRG = 5, UASTC_RG = 6;
/** KHR_DF_CHANNEL_ETC1S_*: RGB, RRR, GGG, AAA. */
export const ETC1S_RGB = 0, ETC1S_RRR = 3, ETC1S_GGG = 4, ETC1S_AAA = 15;

/** Supercompression schemes by number (KTX 2.0 § 3.12.2). */
const SCHEMES = ['none', 'BasisLZ', 'Zstandard', 'zlib'];
const IDENTIFIER = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

export type BasisEncoding = 'uastc' | 'etc1s';

/** One level as the file stores it. */
export interface BasisLevel {
  readonly width: number;
  readonly height: number;
  /** Its bytes: UASTC blocks, supercompressed as the file says; ETC1S slices. */
  readonly bytes: Uint8Array;
  /** The level index's uncompressedByteLength (0 for BasisLZ). */
  readonly uncompressedLength: number;
}

export interface BasisKtx2 {
  readonly encoding: BasisEncoding;
  readonly width: number;
  readonly height: number;
  /** 0 none, 1 BasisLZ, 2 Zstandard, 3 zlib. */
  readonly scheme: number;
  /** The descriptor's transfer function is sRGB (KHR_DF_TRANSFER_SRGB); otherwise linear. */
  readonly srgb: boolean;
  /** The descriptor's colour primaries (KHR_DF_PRIMARIES_*: 0 unspecified, 1 BT.709). */
  readonly primaries: number;
  /** KHR_DF_FLAG_ALPHA_PREMULTIPLIED is set. */
  readonly premultiplied: boolean;
  /** The channel id of each sample: one for UASTC, one or two (one per slice) for ETC1S. */
  readonly channels: readonly number[];
  /** KTXorientation, 'rd' when absent: [rl] then [du]. */
  readonly orientation: string;
  /** KTXswizzle, 'rgba' when absent. */
  readonly swizzle: string;
  /** Levels, largest first. */
  readonly levels: readonly BasisLevel[];
  /** The supercompression global data: BasisLZ's codebooks, tables and image descriptions; empty otherwise. */
  readonly globalData: Uint8Array;
}

const UASTC_CHANNELS = new Set([UASTC_RGB, UASTC_RGBA, UASTC_RRR, UASTC_RRRG, UASTC_RG]);
const ETC1S_CHANNELS = ['0', '0,15', '3', '3,4'];

/** Whether `bytes` starts with the KTX 2 identifier. */
export function isKtx2(bytes: Uint8Array): boolean {
  return bytes.length >= IDENTIFIER.length && IDENTIFIER.every((b, i) => bytes[i] === b);
}

/** Reads a Basis Universal KTX2 file; a refusal is a GlbError whose message starts with `where`. */
export function readBasisKtx2(bytes: Uint8Array, where: string): BasisKtx2 {
  const fail = (message: string): never => {
    throw new GlbError(`${where}: ${message}`);
  };
  if (bytes.length < 80 || !isKtx2(bytes)) fail(`not a KTX2 file (${bytes.length < 80 ? `only ${bytes.length} bytes` : 'bad identifier'})`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (o: number): number => dv.getUint32(o, true);
  /** A 64-bit offset or length; past 4 GiB it cannot be inside the file. */
  const u64 = (o: number, what: string): number => {
    if (u32(o + 4) !== 0) fail(`${what} is past 4 GiB`);
    return u32(o);
  };
  const inFile = (offset: number, length: number, what: string): void => {
    if (offset + length > bytes.length) fail(`${what} (${length} bytes at ${offset}) runs past the end of the file (${bytes.length} bytes)`);
  };
  const vkFormat = u32(12), width = u32(20), height = u32(24), depth = u32(28), layers = u32(32), faces = u32(36);
  const levelCount = Math.max(1, u32(40)), scheme = u32(44);
  if (vkFormat !== 0) fail(`holds vkFormat ${vkFormat}, not a Basis Universal texture (VK_FORMAT_UNDEFINED with BasisLZ/ETC1S or UASTC data)`);
  if (depth !== 0) fail(`is a 3D texture (depth ${depth}); KHR_texture_basisu takes a 2D texture`);
  if (faces !== 1) fail(`is a cube map (${faces} faces); KHR_texture_basisu takes a 2D texture`);
  if (layers !== 0) fail(`is a texture array (${layers} layers); KHR_texture_basisu takes a 2D texture`);
  if (width === 0 || height === 0) fail(`has size ${width} × ${height}`);
  if (width > MAX_BASIS_SIDE || height > MAX_BASIS_SIDE || width * height > MAX_BASIS_TEXELS) {
    fail(`is ${width} × ${height}, more than the packer decodes (sides up to ${MAX_BASIS_SIDE}, ${MAX_BASIS_TEXELS} texels)`);
  }
  const most = 32 - Math.clz32(Math.max(width, height));
  if (levelCount > most) fail(`has ${levelCount} levels; a ${width} × ${height} texture has at most ${most}`);
  if (scheme > 3) fail(`is supercompressed with scheme ${scheme}, which the KTX 2.0 specification does not define`);
  inFile(80, levelCount * 24, 'its level index');

  // Data format descriptor (KDFS chapters 4 and 5): one basic block, its samples 16 bytes each from byte 24.
  const dfdOffset = u32(48), dfdLength = u32(52);
  inFile(dfdOffset, dfdLength, 'its data format descriptor');
  if (dfdLength < 4 + 24 + 16) fail(`its data format descriptor is ${dfdLength} bytes, too short for a descriptor block and a sample`);
  if (u32(dfdOffset) !== dfdLength) fail(`its data format descriptor says it takes ${u32(dfdOffset)} bytes, its index says ${dfdLength}`);
  const block = dfdOffset + 4, word0 = u32(block), word1 = u32(block + 4);
  if ((word0 & 0x1ffff) !== 0 || word0 >>> 17 !== 0) fail('its data format descriptor does not start with a Khronos basic descriptor block');
  const blockSize = word1 >>> 16, samples = (blockSize - 24) / 16;
  if (blockSize < 24 + 16 || !Number.isInteger(samples) || 4 + blockSize > dfdLength) fail(`its descriptor block size ${blockSize} does not fit its descriptor of ${dfdLength} bytes`);
  const model = bytes[block + 8], primaries = bytes[block + 9], transfer = bytes[block + 10], flags = bytes[block + 11];
  const channels: number[] = [];
  for (let s = 0; s < samples; s++) channels.push((u32(block + 24 + s * 16) >>> 24) & 15);
  let encoding: BasisEncoding;
  if (model === MODEL_UASTC) {
    encoding = 'uastc';
    if (channels.length !== 1 || !UASTC_CHANNELS.has(channels[0])) fail(`a UASTC texture with channel ids ${channels.join(', ')}; it takes one of RGB (0), RGBA (3), RRR (4), RRRG (5) or RG (6)`);
    if (scheme === 1) fail('a UASTC texture supercompressed with BasisLZ, which only ETC1S data uses');
  } else if (model === MODEL_ETC1S) {
    encoding = 'etc1s';
    if (!ETC1S_CHANNELS.includes(channels.join(','))) fail(`an ETC1S texture with channel ids ${channels.join(', ')}; it takes RGB (0), RGB and AAA (0, 15), RRR (3), or RRR and GGG (3, 4)`);
    if (scheme !== 1) fail(`an ETC1S texture supercompressed with ${SCHEMES[scheme]}; ETC1S data takes BasisLZ`);
  } else {
    return fail(`has colour model ${model}, not UASTC (${MODEL_UASTC}) or ETC1S (${MODEL_ETC1S})`);
  }
  // The transfer function: sRGB (2) or linear (1); any other is read as linear.
  const srgb = transfer === 2;

  // Key/value data: KTXorientation, KTXswizzle and KTXanimData matter here.
  const kvdOffset = u32(56), kvdLength = u32(60);
  inFile(kvdOffset, kvdLength, 'its key/value data');
  let orientation = 'rd', swizzle = 'rgba';
  for (let o = kvdOffset; o + 4 <= kvdOffset + kvdLength;) {
    const n = u32(o);
    if (n === 0 || o + 4 + n > kvdOffset + kvdLength) fail(`a key/value entry at byte ${o} of ${n} bytes runs past the key/value data`);
    const entry = bytes.subarray(o + 4, o + 4 + n), nul = entry.indexOf(0);
    const key = new TextDecoder().decode(entry.subarray(0, nul < 0 ? n : nul));
    const value = nul < 0 ? '' : new TextDecoder().decode(entry.subarray(nul + 1)).replace(/\0+$/, '');
    if (key === 'KTXanimData') fail('is an animation (KTXanimData); KHR_texture_basisu takes one image');
    if (key === 'KTXorientation') {
      if (!/^[rl][du]$/.test(value)) fail(`its KTXorientation '${value}' is not a 2D orientation ([rl][du])`);
      orientation = value;
    }
    if (key === 'KTXswizzle') {
      if (!/^[rgba01]{4}$/.test(value)) fail(`its KTXswizzle '${value}' is not four of r, g, b, a, 0 and 1`);
      swizzle = value;
    }
    o += 4 + n + ((4 - (n % 4)) % 4);
  }

  const sgdOffset = u64(64, 'its supercompression global data'), sgdLength = u64(72, 'its supercompression global data');
  inFile(sgdOffset, sgdLength, 'its supercompression global data');
  if ((encoding === 'etc1s') !== (sgdLength > 0)) fail(encoding === 'etc1s' ? 'an ETC1S texture without BasisLZ global data' : 'a UASTC texture with supercompression global data');

  const levels: BasisLevel[] = [];
  for (let k = 0; k < levelCount; k++) {
    const at = 80 + k * 24;
    const offset = u64(at, `level ${k}'s offset`), length = u64(at + 8, `level ${k}'s length`), uncompressed = u64(at + 16, `level ${k}'s uncompressed length`);
    inFile(offset, length, `level ${k}`);
    levels.push({ width: Math.max(1, width >> k), height: Math.max(1, height >> k), bytes: bytes.subarray(offset, offset + length), uncompressedLength: uncompressed });
  }
  return {
    encoding, width, height, scheme, srgb, primaries, premultiplied: (flags & 1) !== 0, channels, orientation, swizzle, levels,
    globalData: bytes.subarray(sgdOffset, sgdOffset + sgdLength),
  };
}

/** The UASTC blocks of `level` (16 bytes per 4 × 4 block, rows top to bottom), decompressed through `codecs` as the file asks. */
export function uastcBlocks(k: BasisKtx2, level: number, codecs: PackCodecs, where: string): Uint8Array {
  const fail = (message: string): never => {
    throw new GlbError(`${where}: ${message}`);
  };
  const l = k.levels[level];
  const want = Math.ceil(l.width / 4) * Math.ceil(l.height / 4) * 16;
  if (k.scheme === 0) {
    if (l.bytes.length !== want) fail(`level ${level} holds ${l.bytes.length} bytes; ${l.width} × ${l.height} UASTC texels take ${want}`);
    return l.bytes;
  }
  // Checked before decompressing: the level index must give the size the blocks take.
  if (l.uncompressedLength !== want) fail(`level ${level}'s uncompressed length is ${l.uncompressedLength}; ${l.width} × ${l.height} UASTC texels take ${want}`);
  // The codec is told the size and may not produce more.
  const name = k.scheme === 2 ? 'zstdDecompress' : 'inflate';
  const decompress = codecs[name];
  if (decompress === undefined) return fail(`level ${level} is ${SCHEMES[k.scheme]}-supercompressed and there is no ${name} codec`);
  let blocks: Uint8Array;
  try {
    blocks = decompress(l.bytes, want);
  } catch (e) {
    return fail(`level ${level} (${l.bytes.length} bytes) does not decompress to the ${want} bytes its index gives (${SCHEMES[k.scheme]}: ${(e as Error).message})`);
  }
  if (blocks.length !== want) fail(`level ${level} decompresses to ${blocks.length} bytes; ${l.width} × ${l.height} UASTC texels take ${want}`);
  return blocks;
}
