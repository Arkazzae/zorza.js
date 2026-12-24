// Block-compressed textures on WebGPU: texels prepared offline (a pack's texture variants), uploaded as they are with
// their mip chain, or the textures the block encoder of pictures compressed at load fills (render/texture-compress-
// webgpu.ts). They stay compressed in GPU memory; the ledger (resources.ts) counts their block bytes. Only code the
// texture upload (render/texture-upload.ts) loads on request imports this module, so it and the format table
// (block-formats.ts) arrive with a dynamic import and no start downloads them (tools/check-architecture.ts LAZY).

import { BLOCK_FORMAT_INFO, checkCompressedLevels, compressedBytes, type BlockSupport } from './block-formats.ts';
import { COUNT_TEXTURE, checkOpen, record, type GpuMemory } from './resources.ts';
import type { BlockFormat, CompressedLevels, TextureSampledAs } from './texture-levels.ts';

/**
 * What `device` lacks to sample a block format: its family's feature (texture-compression-bc, -astc or -etc2), or null.
 * The engine requests each of them when the adapter offers it (caps.ts OPTIONAL_FEATURES).
 */
export function gpuBlockSupport(device: GPUDevice): BlockSupport {
  return (format) => {
    const feature = `texture-compression-${BLOCK_FORMAT_INFO[format].family}`;
    return device.features.has(feature as GPUFeatureName) ? null : feature;
  };
}

/**
 * A sampled texture of a block format with every level of `src` written (checkCompressedLevels first), each level in
 * whole blocks of the format, a level smaller than a block as the block it occupies. The device must have the
 * format's feature. Counted as an asset texture at its block bytes. Recorded on it (TextureSampledAs): `sampledAs`, the
 * format of the material slot it was uploaded for, and the bytes its levels took.
 */
export function createCompressedTexture(
  device: GPUDevice, mem: GpuMemory, label: string, src: CompressedLevels, sampledAs?: GPUTextureFormat,
): GPUTexture & TextureSampledAs {
  checkCompressedLevels(label, src);
  const f = BLOCK_FORMAT_INFO[src.format];
  const texture = createBlockTexture(device, mem, label, src.format, src.width, src.height, src.levels.length, compressedBytes(src), sampledAs);
  for (let i = 0; i < src.levels.length; i++) {
    // The level's physical size: whole blocks across and down.
    const across = Math.ceil(Math.max(1, src.width >> i) / f.blockWidth), down = Math.ceil(Math.max(1, src.height >> i) / f.blockHeight);
    device.queue.writeTexture(
      { texture, mipLevel: i }, src.levels[i] as Uint8Array<ArrayBuffer>, { bytesPerRow: across * f.blockBytes, rowsPerImage: down },
      [across * f.blockWidth, down * f.blockHeight],
    );
  }
  return texture;
}

/**
 * A sampled texture of a block format with `levels` mip levels and nothing in them yet, counted as an asset texture at
 * the `bytes` of its blocks. Its sides must be whole blocks and the device must have the format's feature.
 * `uploadBytes` is what filling it writes to the device, recorded on it with `sampledAs` (TextureSampledAs).
 */
export function createBlockTexture(
  device: GPUDevice, mem: GpuMemory, label: string, format: BlockFormat, width: number, height: number, levels: number,
  bytes: number, sampledAs?: GPUTextureFormat, uploadBytes = bytes,
): GPUTexture & TextureSampledAs {
  checkOpen(mem, label);
  const texture = device.createTexture({
    label, size: [width, height], format, mipLevelCount: levels, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  Object.assign(texture, { sampledAs, uploadBytes });
  return record(mem, texture, COUNT_TEXTURE, bytes);
}
