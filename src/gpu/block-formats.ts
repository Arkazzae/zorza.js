// The block-compressed texture formats the engine uploads and a pack stores (TocTexture.variants), by their WebGPU
// names: what each is (family, block footprint and bytes, colour space), which uses it serves, and the level
// arithmetic that follows from its blocks. Pure: no device and no ledger.
//
// The engine reaches this module only through the texture upload's dynamic imports (texture-sources.ts,
// texture-decode.ts, texture-upload.ts and the scene edit applier), so no start downloads a format name or table
// (tools/check-architecture.ts LAZY). The pack format (src/asset/pack-format.ts), the pack reader and the packer
// read the same table.
//
// Sources: the WebGPU specification, "Packed formats" (block footprints and bytes, the feature each family needs)
// and "Adapter Capability Guarantees" (BC, or both ETC2 and ASTC); the Khronos Data Format Specification's ASTC and
// ETC2 chapters.

import { EngineError } from '../core/assert.ts';
import type { BlockFormat, CompressedLevels } from './texture-levels.ts';

/**
 * A family of block formats, each sampled once the device has its feature (WebGPU's texture-compression-bc, -astc,
 * -etc2; engine.caps.bc, astc, etc2). Preference when a texture has several: BLOCK_FAMILIES' order.
 */
export type BlockFamily = 'bc' | 'astc' | 'etc2';

/** The families in order of preference: BC (desktop), then ASTC, then ETC2 (phones). */
export const BLOCK_FAMILIES: readonly BlockFamily[] = ['bc', 'astc', 'etc2'];

/**
 * What a texture is sampled as: sRGB colour (base colour, emissive, specular), linear data (ORM and the like), or a
 * normal map's X in R and Y in G (the shader rebuilds Z).
 */
export type BlockUse = 'srgb' | 'linear' | 'normal';

/**
 * What the device lacks to sample `format` (a feature or extension name, for the error), or null when it can. Given by
 * the renderer: block-textures-webgpu.ts gpuBlockSupport, block-textures-gl.ts glBlockSupport.
 */
export type BlockSupport = (format: BlockFormat) => string | null;

/** The uncompressed format a slot of each use samples: what a block format serving that use stands in for. */
export const USE_SAMPLES_AS: Readonly<Record<BlockUse, GPUTextureFormat>> = { srgb: 'rgba8unorm-srgb', linear: 'rgba8unorm', normal: 'rg8unorm' };

export interface BlockFormatInfo {
  readonly family: BlockFamily;
  /** Texels a block covers across and down. */
  readonly blockWidth: number;
  readonly blockHeight: number;
  /** Bytes of one block. */
  readonly blockBytes: number;
  /** sRGB-encoded colour (the GPU decodes it to linear when sampling), or linear values. */
  readonly srgb: boolean;
  /** The uses it serves. One astc-*-unorm format serves both linear data and a normal map. */
  readonly uses: readonly BlockUse[];
}

const SRGB: readonly BlockUse[] = ['srgb'], LINEAR: readonly BlockUse[] = ['linear'], NORMAL: readonly BlockUse[] = ['normal'];
const DATA: readonly BlockUse[] = ['linear', 'normal'];

const info = (family: BlockFamily, blockWidth: number, blockHeight: number, blockBytes: number, srgb: boolean, uses: readonly BlockUse[]): BlockFormatInfo =>
  ({ family, blockWidth, blockHeight, blockBytes, srgb, uses });

/** ASTC's 2D footprints, as WebGPU lists them: every one is 16 bytes a block. */
export const ASTC_FOOTPRINTS: readonly (readonly [width: number, height: number])[] = [
  [4, 4], [5, 4], [5, 5], [6, 5], [6, 6], [8, 5], [8, 6], [8, 8], [10, 5], [10, 6], [10, 8], [10, 10], [12, 10], [12, 12],
];

const astc: Record<string, BlockFormatInfo> = {};
for (const [w, h] of ASTC_FOOTPRINTS) {
  astc[`astc-${w}x${h}-unorm`] = info('astc', w, h, 16, false, DATA);
  astc[`astc-${w}x${h}-unorm-srgb`] = info('astc', w, h, 16, true, SRGB);
}

/**
 * Every block format the engine and the pack format take, with what it is. BC7 holds RGBA colour or data, BC5 a
 * normal map's X and Y; ETC2 RGB8 (8 bytes a block, no alpha) and RGBA8 colour or data, EAC RG11 a normal map; ASTC
 * RGBA colour or data in any of its 14 footprints, its linear formats also a normal map's X in R and Y in G. The
 * punch-through, R11 and signed formats serve no texture use here and are not taken.
 */
export const BLOCK_FORMAT_INFO: Readonly<Record<BlockFormat, BlockFormatInfo>> = {
  'bc7-rgba-unorm': info('bc', 4, 4, 16, false, LINEAR),
  'bc7-rgba-unorm-srgb': info('bc', 4, 4, 16, true, SRGB),
  'bc5-rg-unorm': info('bc', 4, 4, 16, false, NORMAL),
  'etc2-rgb8unorm': info('etc2', 4, 4, 8, false, LINEAR),
  'etc2-rgb8unorm-srgb': info('etc2', 4, 4, 8, true, SRGB),
  'etc2-rgba8unorm': info('etc2', 4, 4, 16, false, LINEAR),
  'etc2-rgba8unorm-srgb': info('etc2', 4, 4, 16, true, SRGB),
  'eac-rg11unorm': info('etc2', 4, 4, 16, false, NORMAL),
  ...astc as Record<`astc-${string}`, BlockFormatInfo>,
} as Record<BlockFormat, BlockFormatInfo>;

/** Every block format, in BLOCK_FORMAT_INFO's order. */
export const BLOCK_FORMATS: readonly BlockFormat[] = Object.keys(BLOCK_FORMAT_INFO) as BlockFormat[];

/** The format's description, or undefined for a name that is not a block format. */
export function blockFormatInfo(format: string): BlockFormatInfo | undefined {
  return Object.hasOwn(BLOCK_FORMAT_INFO, format) ? BLOCK_FORMAT_INFO[format as BlockFormat] : undefined;
}

/**
 * The formats of `family` that serve `use`, for messages: BC and ETC2 by name, ASTC's 14 footprints as one pattern
 * (astc-<W>x<H>-unorm-srgb, astc-<W>x<H>-unorm).
 */
export function formatsServing(family: BlockFamily, use: BlockUse): string[] {
  if (family === 'astc') return [use === 'srgb' ? 'astc-<W>x<H>-unorm-srgb' : 'astc-<W>x<H>-unorm'];
  return BLOCK_FORMATS.filter((f) => BLOCK_FORMAT_INFO[f].family === family && BLOCK_FORMAT_INFO[f].uses.includes(use));
}

/**
 * Bytes of a w × h level of `format`: whole blocks across and down, a block at an edge or larger than the level counted
 * whole (WebGPU's physical miplevel-specific texture extent).
 */
export function blockLevelBytes(format: BlockFormat, width: number, height: number): number {
  const f = BLOCK_FORMAT_INFO[format];
  return Math.ceil(width / f.blockWidth) * Math.ceil(height / f.blockHeight) * f.blockBytes;
}

/** Bytes compressed levels take: the sum of their levels. */
export function compressedBytes(src: CompressedLevels): number {
  let bytes = 0;
  for (const level of src.levels) bytes += level.byteLength;
  return bytes;
}

/** Levels of a full mip chain from width × height down to 1 × 1. */
function chainLength(width: number, height: number): number {
  return 32 - Math.clz32(Math.max(width, height));
}

/**
 * Checks a compressed texture before anything is created from it: a known format, a level 0 whose sides are whole
 * blocks of the format (WebGPU asks that of a block-compressed texture without the texture-compression-unaligned
 * feature, which the engine does not use, and WebGL 2 of a texture its levels can be written to), no more levels than
 * its mip chain has, and every level exactly the bytes its size takes, smaller levels padded to whole blocks. Throws
 * an EngineError naming `label` and the first problem.
 */
export function checkCompressedLevels(label: string, src: CompressedLevels): void {
  const f = blockFormatInfo(src.format);
  // The formats written out in the message, which a production build replaces with its code.
  if (f === undefined) {
    throw new EngineError(`${label}: unknown block format ${String(src.format)} (expected bc7-rgba-unorm, bc7-rgba-unorm-srgb, bc5-rg-unorm, `
      + 'etc2-rgb8unorm, etc2-rgb8unorm-srgb, etc2-rgba8unorm, etc2-rgba8unorm-srgb, eac-rg11unorm, or astc-<W>x<H>-unorm and '
      + 'astc-<W>x<H>-unorm-srgb for the footprints 4x4, 5x4, 5x5, 6x5, 6x6, 8x5, 8x6, 8x8, 10x5, 10x6, 10x8, 10x10, 12x10, 12x12)');
  }
  const { width, height, levels } = src, bw = f.blockWidth, bh = f.blockHeight;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < bw || height < bh || width % bw !== 0 || height % bh !== 0) {
    throw new EngineError(`${label}: a ${src.format} texture must be a whole number of ${bw} × ${bh} blocks, got ${width} × ${height}`);
  }
  const most = chainLength(width, height);
  if (levels.length < 1 || levels.length > most) throw new EngineError(`${label}: ${levels.length} mip levels; a ${width} × ${height} texture has 1 to ${most}`);
  for (let i = 0; i < levels.length; i++) {
    const w = Math.max(1, width >> i), h = Math.max(1, height >> i), want = blockLevelBytes(src.format, w, h);
    if (levels[i].byteLength !== want) {
      throw new EngineError(`${label}: mip level ${i} (${w} × ${h}) holds ${levels[i].byteLength} bytes; ${src.format} needs ${want}`);
    }
  }
}

/**
 * The chain from its first level no larger than `maxSize` (the tier's texture size) whose sides are still whole
 * blocks of its format: the levels above it are left out, as an image is downsized to that size before upload. When
 * halving would leave a side that is not whole blocks first, the chain starts at the last level that is.
 */
export function fitCompressedLevels(src: CompressedLevels, maxSize: number): CompressedLevels {
  const f = BLOCK_FORMAT_INFO[src.format];
  let first = 0, w = src.width, h = src.height;
  while (Math.max(w, h) > maxSize && first + 1 < src.levels.length) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
    if (nw % f.blockWidth !== 0 || nh % f.blockHeight !== 0) break;
    first++; w = nw; h = nh;
  }
  return first === 0 ? src : { format: src.format, width: w, height: h, levels: src.levels.slice(first) };
}
