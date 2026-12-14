// Texture level arithmetic that every start may load: the mip chain of a size, and the types of block-compressed
// texels (a pack's texture variants). What a block format is, the bytes of its levels, the checks before upload and
// the fit to a tier's size are block-formats.ts, which only the texture upload's dynamic imports reach; content types
// and the starts use this module's types alone.

/** Levels of a full mip chain from width × height down to 1 × 1. */
export function mipCount(width: number, height: number): number {
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

/** An ASTC footprint, block width × height in texels (block-formats.ts ASTC_FOOTPRINTS). */
export type AstcFootprint = '4x4' | '5x4' | '5x5' | '6x5' | '6x6' | '8x5' | '8x6' | '8x8' | '10x5' | '10x6' | '10x8' | '10x10' | '12x10' | '12x12';

/**
 * The block formats the engine uploads, by WebGPU's names (block-formats.ts BLOCK_FORMAT_INFO): BC7 for RGBA colour or
 * data and BC5 for a normal map's X and Y (engine.caps.bc); ASTC in any footprint for colour or data, its linear
 * formats also for a normal map (engine.caps.astc); ETC2 RGB8 or RGBA8 for colour or data and EAC RG11 for a normal
 * map (engine.caps.etc2).
 */
export type BlockFormat =
  | 'bc7-rgba-unorm' | 'bc7-rgba-unorm-srgb' | 'bc5-rg-unorm'
  | `astc-${AstcFootprint}-unorm` | `astc-${AstcFootprint}-unorm-srgb`
  | 'etc2-rgb8unorm' | 'etc2-rgb8unorm-srgb' | 'etc2-rgba8unorm' | 'etc2-rgba8unorm-srgb' | 'eac-rg11unorm';

/** Block-compressed texels and their mip chain. */
export interface CompressedLevels {
  readonly format: BlockFormat;
  /** Size of levels[0] in texels: whole blocks of the format (multiples of 4 for BC and ETC2, of the footprint for ASTC). */
  readonly width: number;
  readonly height: number;
  /**
   * The blocks of each level, largest first: level i covers max(1, width >> i) × max(1, height >> i) texels in whole
   * blocks of the format, rows of blocks top to bottom (block-formats.ts blockLevelBytes). One level, or a chain that
   * stops early.
   */
  readonly levels: readonly Uint8Array[];
}

/**
 * What the texture upload records on a block-compressed texture it makes (a GPUTexture, or a GlTexture), so that code
 * which must not carry the block formats (the starts, the scene edit applier) reads it instead of a format table.
 * Absent on other textures.
 */
export interface TextureSampledAs {
  /**
   * The format a material slot of its use samples (rgba8unorm-srgb for colour, rgba8unorm for data, rg8unorm for a
   * normal map), which the slot checks read in place of the texture's own format. One linear ASTC format serves the
   * data and the normal use, so what it samples as comes from the use it was uploaded for, not from its format.
   */
  readonly sampledAs?: GPUTextureFormat;
  /** The bytes its levels took to write: every level, as given (EditReport.uploadBytes). */
  readonly uploadBytes?: number;
}
