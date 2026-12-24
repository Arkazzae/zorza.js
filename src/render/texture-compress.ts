// Pictures compressed into blocks on the device while they load (TextureOptions.compress): which block format each one
// takes, and why one keeps its texels. Both backends' encoders use it (texture-compress-webgpu.ts,
// gl/texture-compress.ts), and like them it loads only for content that asks (tools/check-architecture.ts LAZY).
//
// A picture becomes what the packer would have stored beside it (src/pack/texture-variants.ts): BC7 for colour and
// data, BC5 for a normal map's X and Y; ASTC 4 × 4 on a device that samples it and not BC. ETC2 has no encoder here:
// the devices that offer it without ASTC are few and old, and they keep RGBA8.

import { fail } from '../core/assert.ts';
import type { BlockSupport } from '../gpu/block-formats.ts';
import { mipCount, type GlTexture } from '../gpu/resources.ts';
import type { BlockFormat } from '../gpu/texture-levels.ts';
import type { TexturePixels } from '../scene-contract/content-types.ts';
import type { ResolvedTexture } from './content-defaults.ts';
import { formatFor } from './texture-decode.ts';

/** A WebGL 2 block texture with its format, which a GlTexture does not name. */
export interface GlCompressed { readonly texture: GlTexture; readonly format: BlockFormat }

/** The pictures of one load that are compressed on the device. */
export interface BlockSession<T> {
  /**
   * The empty block texture for a picture sampled as `sample`, which run() fills, or null when it keeps its texels
   * (reported once run() is called): it does not ask, the device has no format for it, or its sides are not whole blocks.
   */
  add(t: ResolvedTexture, source: ImageBitmap | TexturePixels, sample: GPUTextureFormat): T | null;
  /** Uploads and encodes what was added, a slice at a time, and settles once the last slice is with the GPU. */
  run(): Promise<void>;
}

/** Blocks of both families are 4 × 4 texels and 16 bytes. */
export const BLOCK = 4;
export const BLOCK_BYTES = 16;
/**
 * Blocks encoded in one go: 1,024 × 1,024 texels, near 3 ms on an Apple M5 (docs/development/gpu-testing.md). An edit's
 * pictures are encoded while frames are drawn, and a frame waits for the slices before it; a driver stops work that
 * runs for seconds. Larger slices were no faster on WebGPU.
 */
export const SLICE_BLOCKS = 1 << 16;

/** The encoders, by the name of their entry point or program. */
export type BlockKernel = 'bc7' | 'bc5' | 'astc' | 'astcNormal';

/** The block formats a picture of a use may take, in order of preference, with the encoder of each. */
const CHOICES: Readonly<Record<string, readonly (readonly [BlockFormat, BlockKernel])[]>> = {
  'rgba8unorm-srgb': [['bc7-rgba-unorm-srgb', 'bc7'], ['astc-4x4-unorm-srgb', 'astc']],
  'rgba8unorm': [['bc7-rgba-unorm', 'bc7'], ['astc-4x4-unorm', 'astc']],
  'rg8unorm': [['bc5-rg-unorm', 'bc5'], ['astc-4x4-unorm', 'astcNormal']],
};

/** The block format and encoder of a picture sampled as `sample` (texture-decode.ts formatFor), or null on a device without one. */
export function blockChoice(sample: GPUTextureFormat, support: BlockSupport): readonly [BlockFormat, BlockKernel] | null {
  return CHOICES[sample].find(([format]) => support(format) === null) ?? null;
}

/**
 * Checks the pictures of a load that ask to be compressed and returns the encoders they may need. A texture written or
 * drawn later has to stay RGBA8 or float, so one that asks is a mistake to name, not a picture to skip.
 */
export function kernelsFor(descs: readonly ResolvedTexture[], support: BlockSupport): Set<BlockKernel> {
  const kernels = new Set<BlockKernel>();
  for (const t of descs) {
    // Levels given as `compressed` already are.
    if (!t.compress || t.compressed) continue;
    if (t.compress !== true) fail(`texture ${t.name}: compress must be true or false`);
    if (t.target !== undefined) fail(`texture ${t.name}: a view target is drawn into, so it cannot be compressed (TextureOptions.compress)`);
    if ((t as { readonly editable?: boolean }).editable === true) fail(`texture ${t.name}: an editable texture is written as RGBA8, so it cannot be compressed (TextureOptions.compress)`);
    const choice = blockChoice(formatFor(t), support);
    if (choice !== null) kernels.add(choice[1]);
  }
  return kernels;
}

/** Why a picture of width × height keeps its texels, or null when it can be compressed. */
export function keepsTexels(width: number, height: number, choice: readonly [BlockFormat, BlockKernel] | null): string | null {
  if (choice === null) return 'this device samples neither BC nor ASTC textures';
  if (width % BLOCK !== 0 || height % BLOCK !== 0) return `${width} × ${height} is not whole ${BLOCK} × ${BLOCK} blocks`;
  return null;
}

/** Reports the pictures that stay uncompressed though their descriptions ask, in one message for a load. */
export function reportKept(kept: ReadonlyMap<string, readonly string[]>): void {
  for (const [why, names] of kept) {
    const more = names.length > 5 ? ` and ${names.length - 5} more` : '';
    console.warn(`[zorza] TextureOptions.compress: ${names.slice(0, 5).join(', ')}${more} stay${names.length === 1 ? 's' : ''} uncompressed: ${why}`);
  }
}

/** Adds a name to the reasons `reportKept` prints. */
export function keep(kept: Map<string, string[]>, why: string, name: string): null {
  const names = kept.get(why);
  if (names === undefined) kept.set(why, [name]);
  else names.push(name);
  return null;
}

/** One mip level of a picture, in blocks. */
export interface BlockLevel {
  readonly level: number;
  /** Texels. */
  readonly width: number;
  readonly height: number;
  /** Blocks across and down, a block at the edge counted whole. */
  readonly across: number;
  readonly down: number;
  /** Where its blocks start in the encoded chain, and from one row of them to the next, in blocks. */
  readonly offset: number;
  readonly stride: number;
}

/** The levels of a picture's chain laid out one after the other, each row of blocks padded to `rowBlocks`. */
export function blockLevels(width: number, height: number, mipmaps: boolean, rowBlocks: number): BlockLevel[] {
  const out: BlockLevel[] = [];
  const count = mipmaps ? mipCount(width, height) : 1;
  let offset = 0;
  for (let level = 0; level < count; level++) {
    const w = Math.max(1, width >> level), h = Math.max(1, height >> level);
    const across = Math.ceil(w / BLOCK), down = Math.ceil(h / BLOCK), stride = Math.ceil(across / rowBlocks) * rowBlocks;
    out.push({ level, width: w, height: h, across, down, offset, stride });
    offset += stride * down;
  }
  return out;
}

/** Bytes of a chain's blocks alone, as its texture holds them. */
export function chainBytes(levels: readonly BlockLevel[]): number {
  return levels.reduce((sum, l) => sum + l.across * l.down * BLOCK_BYTES, 0);
}

/** Blocks a chain laid out by blockLevels takes, with its padding. */
export function chainBlocks(levels: readonly BlockLevel[]): number {
  const last = levels[levels.length - 1];
  return last.offset + last.stride * last.down;
}
