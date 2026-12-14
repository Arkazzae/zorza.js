// The WebGPU objects of resources.ts's memory scopes that only WebGPU code makes: buffers with initial data, query
// sets and textures. Apart from resources.ts, which both backends share (scopes, counting, the GL objects), so a WebGL 2
// start does not download them (tools/check-architecture.ts). createBuffer and replaceBuffer stay in resources.ts while
// dynamic-draws.ts, which both starts load, makes its WebGPU stores with them. Block-compressed textures are
// block-textures-webgpu.ts, which arrives with the texture upload.

import {
  COUNT_BUFFER, COUNT_NONE, COUNT_TARGET, COUNT_TEXTURE, align4, checkOpen, record, textureBytes, type GpuMemory,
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
