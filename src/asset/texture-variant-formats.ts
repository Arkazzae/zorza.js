// The block formats of a pack's texture variants (TocTexture.variants), as the pack format's validator, the reader's
// choice and the packer use them: the table of src/gpu/block-formats.ts and the level bytes it gives. The reader loads
// this module only for a pack whose TOC has variants (pack-reader.ts loadVariantFormats), so an application that
// opens packs without them downloads none of it; the packer imports it as it is (tools/check-architecture.ts LAZY).

import { BLOCK_FORMATS, blockLevelBytes } from '../gpu/block-formats.ts';
import type { BlockFormat } from '../gpu/texture-levels.ts';

export {
  BLOCK_FAMILIES, BLOCK_FORMAT_INFO, BLOCK_FORMATS, formatsServing, type BlockFamily, type BlockFormatInfo, type BlockUse,
} from '../gpu/block-formats.ts';

/** Every format a texture variant may have (pack-format.ts TextureBlockFormat). */
export const TEXTURE_BLOCK_FORMATS: readonly BlockFormat[] = BLOCK_FORMATS;

/**
 * Bytes of a w × h level of a block format: whole blocks of its footprint (4 × 4 for BC and ETC2, up to 12 × 12 for
 * ASTC), a block at an edge or larger than the level counted whole.
 */
export function textureLevelBytes(format: BlockFormat, width: number, height: number): number {
  return blockLevelBytes(format, width, height);
}
