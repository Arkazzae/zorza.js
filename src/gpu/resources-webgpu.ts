// The WebGPU objects of resources.ts's memory scopes: buffers, query sets and textures, and the bytes a texture
// counts. Apart from resources.ts, which both backends share (scopes, counting, the GL objects' descriptions), so a
// WebGL 2 start does not download them (tools/check-architecture.ts). Block-compressed textures are
// block-textures-webgpu.ts, which arrives with the texture upload.

import {
  COUNT_BUFFER, COUNT_NONE, COUNT_TARGET, COUNT_TEXTURE, align4, checkOpen, record, release, type GpuMemory,
} from './resources.ts';

export function createBuffer(device: GPUDevice, mem: GpuMemory, label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
  checkOpen(mem, label);
  const bytes = Math.max(16, align4(size));
  return record(mem, device.createBuffer({ label, size: bytes, usage }), COUNT_BUFFER, bytes);
}

/** A new buffer in place of `old` (released): storage that grows. Load and spawn time, never per frame. */
export function replaceBuffer(
  device: GPUDevice, mem: GpuMemory, old: GPUBuffer | null, label: string, size: number, usage: GPUBufferUsageFlags,
): GPUBuffer {
  release(mem, old);
  return createBuffer(device, mem, label, size, usage);
}

const BYTES_PER_TEXEL: Partial<Record<GPUTextureFormat, number>> = {
  'r8unorm': 1, 'rg8unorm': 2, 'r16uint': 2, 'rgba8unorm': 4, 'rgba8unorm-srgb': 4, 'bgra8unorm': 4,
  'rg11b10ufloat': 4, 'rgba16float': 8, 'rgba16uint': 8, 'depth32float': 4, 'r32float': 4, 'rgba32float': 16,
};

/** Bytes of a texture including its mip chain and samples. */
export function textureBytes(desc: GPUTextureDescriptor): number {
  const s = desc.size;
  const dims = Array.isArray(s)
    ? [s[0], s[1] ?? 1, s[2] ?? 1]
    : [(s as GPUExtent3DDict).width, (s as GPUExtent3DDict).height ?? 1, (s as GPUExtent3DDict).depthOrArrayLayers ?? 1];
  const bpp = BYTES_PER_TEXEL[desc.format] ?? 4;
  const layers = dims[2];
  let w = dims[0], h = dims[1], total = 0;
  const levels = desc.mipLevelCount ?? 1;
  for (let l = 0; l < levels; l++) {
    total += w * h * bpp;
    w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
  }
  return total * layers * (desc.sampleCount ?? 1);
}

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
