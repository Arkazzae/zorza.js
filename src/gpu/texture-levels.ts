// Texture level arithmetic that needs no device: the mip chain of a size, and block-compressed texels (a pack's texture
// variants, tools/pack/bc.ts): their formats, the bytes of a level, the checks before upload and the fit to a tier's
// size. Uploads are resources.ts (createCompressedTexture, createGlCompressedTexture); content types and the pack
// reader use this module without the ledger or WebGPU's globals.

import { EngineError } from '../core/assert.ts';

/** Levels of a full mip chain from width × height down to 1 × 1. */
export function mipCount(width: number, height: number): number {
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

/** The block formats the engine uploads (WebGPU's names): BC7 for RGBA colour or data, BC5 for a normal map's X and Y. */
export type BlockFormat = 'bc7-rgba-unorm' | 'bc7-rgba-unorm-srgb' | 'bc5-rg-unorm';

export const BLOCK_FORMATS: readonly BlockFormat[] = ['bc7-rgba-unorm', 'bc7-rgba-unorm-srgb', 'bc5-rg-unorm'];

/** Block-compressed texels and their mip chain. */
export interface CompressedLevels {
  readonly format: BlockFormat;
  /** Size of levels[0] in texels: both multiples of 4, the block size. */
  readonly width: number;
  readonly height: number;
  /**
   * The blocks of each level, largest first: level i covers max(1, width >> i) × max(1, height >> i) texels in
   * 4 × 4 blocks of 16 bytes, rows of blocks top to bottom (blockBytes). One level, or a chain that stops early.
   */
  readonly levels: readonly Uint8Array[];
}

/** Bytes of a w × h level of a block format: every block is 4 × 4 texels in 16 bytes, those at an edge included. */
export function blockBytes(width: number, height: number): number {
  return Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
}

/**
 * Checks a compressed texture before anything is created from it: a known format, a level 0 whose sides are whole
 * blocks (WebGPU and WebGL 2 both ask that of a block-compressed texture), no more levels than its mip chain has,
 * and every level exactly the bytes its size takes. Throws an EngineError naming `label` and the first problem.
 */
export function checkCompressedLevels(label: string, src: CompressedLevels): void {
  if (!BLOCK_FORMATS.includes(src.format)) throw new EngineError(`${label}: unknown block format ${String(src.format)} (expected ${BLOCK_FORMATS.join(', ')})`);
  const { width, height, levels } = src;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 4 || height < 4 || width % 4 !== 0 || height % 4 !== 0) {
    throw new EngineError(`${label}: a ${src.format} texture must be a whole number of 4 × 4 blocks, got ${width} × ${height}`);
  }
  const most = mipCount(width, height);
  if (levels.length < 1 || levels.length > most) throw new EngineError(`${label}: ${levels.length} mip levels; a ${width} × ${height} texture has 1 to ${most}`);
  for (let i = 0; i < levels.length; i++) {
    const w = Math.max(1, width >> i), h = Math.max(1, height >> i), want = blockBytes(w, h);
    if (levels[i].byteLength !== want) {
      throw new EngineError(`${label}: mip level ${i} (${w} × ${h}) holds ${levels[i].byteLength} bytes; ${src.format} needs ${want}`);
    }
  }
}

/**
 * The chain from its first level no larger than `maxSize` (the tier's texture size) whose sides are still whole
 * blocks: the levels above it are left out, as an image is downsized to that size before upload. When halving would
 * leave a side that is not a multiple of 4 first, the chain starts at the last level that is.
 */
export function fitCompressedLevels(src: CompressedLevels, maxSize: number): CompressedLevels {
  let first = 0, w = src.width, h = src.height;
  while (Math.max(w, h) > maxSize && first + 1 < src.levels.length) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
    if (nw % 4 !== 0 || nh % 4 !== 0) break;
    first++; w = nw; h = nh;
  }
  return first === 0 ? src : { format: src.format, width: w, height: h, levels: src.levels.slice(first) };
}
