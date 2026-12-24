// The engine's side of block-compressed textures (TextureDesc.compressed): the checks of a description's levels, its
// format against its usage and the device, the fit of its chain to a tier's size, and each backend's upload. Loaded
// with the block-format table (gpu/block-formats.ts) only for content that has a block-compressed texture: the
// renderers request it beside the texture upload when a description gives compressed levels (renderer.ts,
// gl/scene.ts), so content without one downloads none of this (tools/check-architecture.ts LAZY). The block encoder of
// pictures compressed at load (texture-compress-webgpu.ts, gl/texture-compress.ts) takes its textures from here too.
// One module for both backends keeps a start's list of what to preload with it to one file.

import { fail } from '../core/assert.ts';
import { BLOCK_FORMAT_INFO, checkCompressedLevels, fitCompressedLevels, type BlockSupport, type BlockUse } from '../gpu/block-formats.ts';
import { glBlockSupport } from '../gpu/block-textures-gl.ts';
import { gpuBlockSupport } from '../gpu/block-textures-webgpu.ts';
import type { GlCaps } from '../gpu/gl.ts';
import type { CompressedLevels } from '../gpu/texture-levels.ts';
import type { ResolvedTexture } from './content-defaults.ts';

/** What decodeTextures (texture-decode.ts) asks of block-compressed descriptions, for one device. */
export interface BlockKit {
  /** Checks a description's levels (checkCompressedLevels), naming the texture. */
  check(t: ResolvedTexture): void;
  /** Its block format, checked against its usage, which samples `wanted` (formatFor), and the device (blockFormatFor). */
  format(t: ResolvedTexture, wanted: GPUTextureFormat): GPUTextureFormat;
  /** Its levels from the first that fits the tier's and the device's size (fitBlocks). */
  fit(t: ResolvedTexture, maxSize: number, deviceMax: number): CompressedLevels;
}

export { createBlockTexture, createCompressedTexture, gpuBlockSupport } from '../gpu/block-textures-webgpu.ts';
export { createGlBlockTexture, createGlCompressedTexture, glBlockFormat, glBlockSupport } from '../gpu/block-textures-gl.ts';

/** The checks and the fit of block-compressed descriptions on a WebGPU `device` (its texture-compression features). */
export function webGpuBlockKit(device: GPUDevice): BlockKit {
  return blockKit(gpuBlockSupport(device));
}

/** The checks and the fit of block-compressed descriptions on a WebGL 2 context of `caps` (its compressed texture extensions). */
export function glBlockKit(caps: GlCaps): BlockKit {
  return blockKit(glBlockSupport(caps));
}

/** The checks and the fit of block-compressed descriptions on a device that samples what `support` allows. */
export function blockKit(support: BlockSupport): BlockKit {
  return {
    check: (t) => checkCompressedLevels(`texture ${t.name}`, t.compressed!),
    format: (t, wanted) => blockFormatFor(t, wanted, support),
    fit: fitBlocks,
  };
}

/**
 * The block format of a compressed texture (TextureDesc.compressed): checked against its usage, whose use (sRGB colour,
 * linear data or a normal map, sampled as `wanted`, texture-decode.ts formatFor's format) the format must serve
 * (block-formats.ts), and against what the device offers. Load time.
 */
export function blockFormatFor(t: ResolvedTexture, wanted: GPUTextureFormat, blocks: BlockSupport): GPUTextureFormat {
  const block = t.compressed!.format;
  const use: BlockUse = wanted === 'rg8unorm' ? 'normal' : wanted === 'rgba8unorm-srgb' ? 'srgb' : 'linear';
  // The formats that serve each use written out (block-formats.ts formatsServing), as a production build drops them.
  if (!BLOCK_FORMAT_INFO[block].uses.includes(use)) {
    if (use === 'srgb') {
      fail(`texture ${t.name}: ${t.usage} (${t.colorSpace}) needs bc7-rgba-unorm-srgb, astc-<W>x<H>-unorm-srgb, etc2-rgb8unorm-srgb or etc2-rgba8unorm-srgb blocks, got ${block}`);
    }
    if (use === 'linear') fail(`texture ${t.name}: ${t.usage} (${t.colorSpace}) needs bc7-rgba-unorm, astc-<W>x<H>-unorm, etc2-rgb8unorm or etc2-rgba8unorm blocks, got ${block}`);
    fail(`texture ${t.name}: ${t.usage} (${t.colorSpace}) needs bc5-rg-unorm, astc-<W>x<H>-unorm or eac-rg11unorm blocks, got ${block}`);
  }
  const missing = blocks(block);
  if (missing !== null) {
    fail(`texture ${t.name}: ${block} needs ${missing}, which this device does not offer; give the image instead (a pack reader picks it when told engine.caps)`);
  }
  return block;
}

/**
 * A texture's block-compressed levels from the first that fits both sizes (fitCompressedLevels). The chain stops early
 * when it runs out of levels or the next one is not whole blocks: past the tier's size it uploads as it is, but past
 * the device's limit it fails here, where a decoded image would have shrunk, rather than leave a texture the device
 * refuses (an error after the fact on WebGPU, none at all on WebGL 2).
 */
function fitBlocks(t: ResolvedTexture, maxSize: number, deviceMax: number): CompressedLevels {
  const src = t.compressed!, fit = fitCompressedLevels(src, Math.min(maxSize, deviceMax));
  if (Math.max(fit.width, fit.height) > deviceMax) {
    const f = BLOCK_FORMAT_INFO[src.format];
    fail(`texture ${t.name}: its ${src.format} levels cannot start below ${fit.width} × ${fit.height} (the next level is missing or not `
      + `whole ${f.blockWidth} × ${f.blockHeight} blocks), and this device's textures are at most ${deviceMax} texels a side`);
  }
  return fit;
}
