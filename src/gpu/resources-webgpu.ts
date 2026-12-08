// The WebGPU objects of resources.ts's memory scopes that only WebGPU code makes: buffers with initial data, query
// sets, textures and block-compressed textures. Apart from resources.ts, which both backends share (scopes, counting,
// the GL objects), so a WebGL 2 start does not download them (tools/check-architecture.ts). createBuffer and
// replaceBuffer stay in resources.ts while dynamic-draws.ts, which both starts load, makes its WebGPU stores with them.

import { checkCompressedLevels, type CompressedLevels } from './texture-levels.ts';
import {
  COUNT_BUFFER, COUNT_NONE, COUNT_TARGET, COUNT_TEXTURE, align4, checkOpen, compressedBytes, record, textureBytes, type GpuMemory,
} from './resources.ts';

/** Buffer initialised from bytes through mappedAtCreation (no staging copy). */
export function createBufferWithData(
  device: GPUDevice, mem: GpuMemory, label: string, data: ArrayBufferView, usage: GPUBufferUsageFlags,
): GPUBuffer {
  checkOpen(mem, label);
  const bytes = Math.max(16, align4(data.byteLength));
  const buffer = device.createBuffer({ label, size: bytes, usage, mappedAtCreation: true });
  new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  buffer.unmap();
  return record(mem, buffer, COUNT_BUFFER, bytes);
}

/** A query set (no bytes counted: the stats count buffer and texture memory). */
export function createQuerySet(device: GPUDevice, mem: GpuMemory, desc: GPUQuerySetDescriptor): GPUQuerySet {
  checkOpen(mem, desc.label ?? 'query set');
  return record(mem, device.createQuerySet(desc), COUNT_NONE, 0);
}

/** A texture; `target` counts it as a render target (size-dependent) rather than an asset texture. */
export function createTexture(device: GPUDevice, mem: GpuMemory, desc: GPUTextureDescriptor, target = false): GPUTexture {
  checkOpen(mem, desc.label ?? 'texture');
  return record(mem, device.createTexture(desc), target ? COUNT_TARGET : COUNT_TEXTURE, textureBytes(desc));
}

// ---- Block-compressed textures ----
// Texels prepared offline (a pack's texture variants, tools/pack/bc.ts), uploaded as they are with their mip chain:
// they stay compressed in GPU memory, and the ledger counts their block bytes. Their formats and checks are
// texture-levels.ts, which content types and the pack reader use without this ledger.

/**
 * A sampled texture of a block format with every level of `src` written (checkCompressedLevels first). The device
 * must have the format's feature (texture-compression-bc). Counted as an asset texture at its block bytes.
 */
export function createCompressedTexture(device: GPUDevice, mem: GpuMemory, label: string, src: CompressedLevels): GPUTexture {
  checkOpen(mem, label);
  checkCompressedLevels(label, src);
  const texture = device.createTexture({
    label, size: [src.width, src.height], format: src.format, mipLevelCount: src.levels.length,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  for (let i = 0; i < src.levels.length; i++) {
    // A level smaller than a block is copied as the whole block it occupies.
    const bw = Math.ceil(Math.max(1, src.width >> i) / 4), bh = Math.ceil(Math.max(1, src.height >> i) / 4);
    device.queue.writeTexture(
      { texture, mipLevel: i }, src.levels[i] as Uint8Array<ArrayBuffer>, { bytesPerRow: bw * 16, rowsPerImage: bh }, [bw * 4, bh * 4],
    );
  }
  return record(mem, texture, COUNT_TEXTURE, compressedBytes(src));
}
