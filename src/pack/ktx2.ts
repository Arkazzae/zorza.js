// Pre-encoded texture variants (PackInput.textureVariants): the block-compressed mip chain of one 2D texture from a
// KTX2 file, as an encoder such as Compressonator, the NVIDIA Texture Tools or the KTX tools writes it. The formats a
// pack stores (texture-variant-formats.ts TEXTURE_BLOCK_FORMATS) are taken, in sRGB or linear: BC7 and BC5, ETC2 RGB8 and RGBA8 and EAC RG11,
// and ASTC LDR in its 14 footprints; each level whole or supercompressed with Zstandard or zlib (through the
// zstdDecompress and inflate codecs). Basis Universal files (BasisLZ, UASTC) need transcoding, which the packer does
// not do. Vulkan format numbers are vk.xml's.
//
// Texels run left to right and rows top to bottom, as glTF images do (KTX2's default orientation, 'rd'); a file whose
// KTXorientation says otherwise is refused, since mirroring or flipping block-compressed texels would mean decoding them.
//
// Reference: the Khronos KTX File Format Specification, version 2.0.

import { textureLevelCount, type TextureBlockFormat } from '../asset/pack-format.ts';
import { BLOCK_FORMAT_INFO, textureLevelBytes } from '../asset/texture-variant-formats.ts';
import type { PackCodecs } from './codecs.ts';
import { GlbError } from './glb.ts';

export interface Ktx2Texture {
  readonly format: TextureBlockFormat;
  readonly width: number;
  readonly height: number;
  /** Blocks of each level, largest first. */
  readonly levels: Uint8Array[];
}

const IDENTIFIER = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

/** ASTC's 2D footprints in Vulkan's order: VK_FORMAT_ASTC_<W>x<H>_UNORM_BLOCK is 157 + 2i, its _SRGB_BLOCK one more. */
const ASTC_VK = ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'] as const;

/** Vulkan format numbers of the formats a pack stores, and the names of a few others for messages. */
const FORMATS: Readonly<Record<number, TextureBlockFormat>> = {
  141: 'bc5-rg-unorm',
  145: 'bc7-rgba-unorm',
  146: 'bc7-rgba-unorm-srgb',
  147: 'etc2-rgb8unorm',
  148: 'etc2-rgb8unorm-srgb',
  151: 'etc2-rgba8unorm',
  152: 'etc2-rgba8unorm-srgb',
  155: 'eac-rg11unorm',
  ...Object.fromEntries(ASTC_VK.flatMap((fp, i) => [[157 + 2 * i, `astc-${fp}-unorm`], [158 + 2 * i, `astc-${fp}-unorm-srgb`]])),
};
const OTHER_FORMATS: Readonly<Record<number, string>> = {
  0: 'undefined (Basis Universal)', 131: 'BC1 RGB', 132: 'BC1 RGB sRGB', 133: 'BC1 RGBA', 134: 'BC1 RGBA sRGB', 135: 'BC2',
  136: 'BC2 sRGB', 137: 'BC3', 138: 'BC3 sRGB', 139: 'BC4', 140: 'BC4 signed', 142: 'BC5 signed', 143: 'BC6H unsigned',
  144: 'BC6H signed', 37: 'RGBA8', 43: 'RGBA8 sRGB', 149: 'ETC2 RGB8 with punch-through alpha', 150: 'ETC2 RGB8 with punch-through alpha sRGB',
  153: 'EAC R11', 154: 'EAC R11 signed', 156: 'EAC RG11 signed',
  ...Object.fromEntries(ASTC_VK.map((fp, i) => [1000066000 + i, `ASTC ${fp} HDR`])),
};
/** Supercompression schemes by number (KTX 2.0 § 3.12.2). */
export const SCHEMES: readonly string[] = ['none', 'BasisLZ', 'Zstandard', 'zlib'];

/** The supercompression scheme a KTX2 file declares (0 none, 1 BasisLZ, 2 Zstandard, 3 zlib), or -1 for no KTX2 file. */
export function ktx2Supercompression(bytes: Uint8Array): number {
  if (bytes.length < 80 || IDENTIFIER.some((b, i) => bytes[i] !== b)) return -1;
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(44, true);
}

/** The codec each supercompression scheme decompresses with. */
export const SUPERCOMPRESSION_CODEC: Readonly<Record<number, 'zstdDecompress' | 'inflate'>> = { 2: 'zstdDecompress', 3: 'inflate' };

/** The texture a KTX2 file holds; `file` names it in messages. Throws a GlbError that says what is wrong with it. */
export function readKtx2(bytes: Uint8Array, file: string, codecs: PackCodecs = {}, charge?: (bytes: number) => void): Ktx2Texture {
  const fail = (message: string): never => {
    throw new GlbError(`${file}: ${message}`);
  };
  if (bytes.length < 80 || IDENTIFIER.some((b, i) => bytes[i] !== b)) fail('not a KTX2 file (bad identifier)');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (o: number): number => dv.getUint32(o, true);
  const u64 = (o: number): number => {
    const hi = dv.getUint32(o + 4, true);
    if (hi !== 0) fail(`an offset or length at byte ${o} is past 4 GiB`);
    return dv.getUint32(o, true);
  };
  const vkFormat = u32(12), width = u32(20), height = u32(24), depth = u32(28), layers = u32(32), faces = u32(36);
  const levelCount = Math.max(1, u32(40)), scheme = u32(44);
  const format = FORMATS[vkFormat];
  if (format === undefined) {
    const name = OTHER_FORMATS[vkFormat];
    fail(`holds vkFormat ${vkFormat}${name ? ` (${name})` : ''}; a pack takes BC7 (VK_FORMAT_BC7_SRGB_BLOCK 146 or BC7_UNORM_BLOCK 145) or BC5 `
      + '(BC5_UNORM_BLOCK 141), ETC2 RGB8 or RGBA8 (ETC2_R8G8B8_UNORM_BLOCK 147, _SRGB_BLOCK 148, ETC2_R8G8B8A8_UNORM_BLOCK 151, _SRGB_BLOCK 152), '
      + 'EAC RG11 (EAC_R11G11_UNORM_BLOCK 155) or ASTC LDR (ASTC_4x4_UNORM_BLOCK 157 to ASTC_12x12_SRGB_BLOCK 184)');
  }
  if (depth !== 0 || layers > 1 || faces !== 1) {
    fail(`holds a ${depth !== 0 ? '3D texture' : faces !== 1 ? 'cube map' : 'texture array'}; a pack takes one 2D texture`);
  }
  if (scheme !== 0 && scheme !== 2 && scheme !== 3) {
    fail(`is supercompressed with ${SCHEMES[scheme] ?? `scheme ${scheme}`}, which needs transcoding; give its levels whole, or Zstandard or zlib`);
  }
  // The pack format's limit, checked before any level's size is worked out from the header's (a side of 2^31 would
  // turn negative under >>).
  if (width > 65536 || height > 65536) fail(`level 0 is ${width} × ${height}; a pack takes textures of at most 65536 texels on a side`);
  const bw = BLOCK_FORMAT_INFO[format!].blockWidth, bh = BLOCK_FORMAT_INFO[format!].blockHeight;
  if (width < bw || height < bh || width % bw !== 0 || height % bh !== 0) fail(`level 0 is ${width} × ${height}, not a whole number of ${bw} × ${bh} blocks`);
  const most = textureLevelCount(width, height);
  if (levelCount > most) fail(`has ${levelCount} levels; a ${width} × ${height} texture has at most ${most}`);
  if (80 + levelCount * 24 > bytes.length) fail('ends inside its level index');

  // The data format descriptor, when the file has one (KTX 2.0 § 3.10): inside the file, its total size the length its
  // index gives, a basic descriptor block first (Khronos Data Format 1.3 § 5), and a transfer function that is sRGB
  // exactly when the format is an sRGB one (§ 5.8: 2 is KHR_DF_TRANSFER_SRGB). A descriptor that disagrees with the
  // format would have the texture shown in other colours than the file means.
  const dfdOffset = u32(48), dfdLength = u32(52);
  if (dfdOffset + dfdLength > bytes.length) fail(`its data format descriptor, ${dfdLength} bytes at byte ${dfdOffset}, runs past the end of the file`);
  if (dfdLength > 0) {
    if (dfdLength < 28) fail(`its data format descriptor holds ${dfdLength} bytes, too few for a basic descriptor block`);
    if (u32(dfdOffset) !== dfdLength) fail(`its data format descriptor says it holds ${u32(dfdOffset)} bytes; its index says ${dfdLength}`);
    const block = dfdOffset + 4, vendorAndType = u32(block), blockSize = u32(block + 4) >>> 16;
    if (vendorAndType !== 0) fail(`its data format descriptor starts with a block of vendor ${vendorAndType & 0x1ffff} and type ${vendorAndType >>> 17}, not a basic descriptor block`);
    if (blockSize < 24 || 4 + blockSize > dfdLength) fail(`its basic descriptor block says it holds ${blockSize} bytes, in a descriptor of ${dfdLength}`);
    const transfer = bytes[block + 10], srgb = (format as TextureBlockFormat).endsWith('-srgb');
    if (srgb && transfer !== 2) fail(`its data format descriptor gives transfer function ${transfer} for ${format}, an sRGB format, which takes sRGB (2)`);
    if (!srgb && transfer === 2) fail(`its data format descriptor gives the sRGB transfer function (2) for ${format}, which is not an sRGB format`);
  }
  if (u64(64) + u64(72) > bytes.length) fail(`its supercompression global data, ${u64(72)} bytes at byte ${u64(64)}, runs past the end of the file`);

  // Key/value data: KTXorientation says which way rows run.
  const kvdOffset = u32(56), kvdLength = u32(60);
  if (kvdOffset + kvdLength > bytes.length) fail('its key/value data runs past the end of the file');
  for (let o = kvdOffset; o + 4 <= kvdOffset + kvdLength;) {
    const n = u32(o);
    if (n === 0 || o + 4 + n > kvdOffset + kvdLength) break;
    const entry = bytes.subarray(o + 4, o + 4 + n), nul = entry.indexOf(0);
    const key = new TextDecoder().decode(entry.subarray(0, nul < 0 ? n : nul));
    if (key === 'KTXorientation' && nul >= 0) {
      const value = new TextDecoder().decode(entry.subarray(nul + 1)).replace(/\0+$/, '');
      // 'rd' only: texels left to right ('l' would mirror each row) and rows top to bottom ('u' would flip them).
      if (value !== 'rd') fail(`its KTXorientation is '${value}'; a pack takes 'rd', texels left to right and rows top to bottom, as glTF images run`);
    }
    o += 4 + n + ((4 - (n % 4)) % 4);
  }

  // Level data lies after the header and level index, the data format descriptor, the key/value data and the
  // supercompression global data (KTX 2.0 § 3, File Structure), and no two levels share a byte.
  const dataStart = Math.max(80 + levelCount * 24, u32(48) + u32(52), kvdOffset + kvdLength, u64(64) + u64(72));
  const taken: { from: number; to: number; level: number }[] = [];
  const levels: Uint8Array[] = [];
  for (let k = 0; k < levelCount; k++) {
    const at = 80 + k * 24, offset = u64(at), length = u64(at + 8), unpacked = u64(at + 16);
    const w = Math.max(1, width >> k), h = Math.max(1, height >> k), want = textureLevelBytes(format, w, h);
    if (offset < dataStart) fail(`level ${k} starts at byte ${offset}, inside the header, index and descriptors, which end at byte ${dataStart}`);
    if (offset + length > bytes.length) fail(`level ${k} runs past the end of the file`);
    for (const t of taken) {
      if (offset < t.to && t.from < offset + length) fail(`levels ${t.level} and ${k} share bytes ${Math.max(t.from, offset)} to ${Math.min(t.to, offset + length) - 1}`);
    }
    taken.push({ from: offset, to: offset + length, level: k });
    const stored = bytes.subarray(offset, offset + length);
    let level: Uint8Array;
    if (scheme === 0) level = stored;
    else {
      const name = SUPERCOMPRESSION_CODEC[scheme];
      const decompress = codecs[name];
      if (!decompress) return fail(`uses ${SCHEMES[scheme]} supercompression, which needs the ${name} codec (BuildOptions.codecs.${name}); without it, give its levels whole`);
      // The length the index declares is checked before anything is decompressed.
      if (unpacked !== want) fail(`level ${k}'s index says ${unpacked} bytes; a ${w} × ${h} level of ${format} takes ${want}`);
      charge?.(want);
      try {
        level = decompress(stored, want);
      } catch (e) {
        // Whatever the codec throws, the packer's own or the caller's (Node's limit is a RangeError).
        return fail(`level ${k} (${length} bytes of ${SCHEMES[scheme]} data) does not decompress to its ${want} bytes (${(e as Error).message})`);
      }
      if (level.length !== unpacked) fail(`level ${k} decompresses to ${level.length} bytes; its index says ${unpacked}`);
    }
    if (level.length !== want) fail(`level ${k} holds ${level.length} bytes; a ${w} × ${h} level of ${format} takes ${want}`);
    levels.push(level);
  }
  return { format: format as TextureBlockFormat, width, height, levels };
}
