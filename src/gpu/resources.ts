// Resource helpers with byte accounting for the stats record. Load-time code:
// these allocate descriptors freely.

export interface GpuMemory {
  bufferBytes: number;
  /** Asset textures (material, environment, lightmaps). */
  textureBytes: number;
  /** Size-dependent render targets (MSAA colour, depth, scene colour). */
  targetBytes: number;
}

export function createMemory(): GpuMemory {
  return { bufferBytes: 0, textureBytes: 0, targetBytes: 0 };
}

const align4 = (n: number): number => (n + 3) & ~3;

export function createBuffer(device: GPUDevice, mem: GpuMemory, label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
  const bytes = Math.max(16, align4(size));
  mem.bufferBytes += bytes;
  return device.createBuffer({ label, size: bytes, usage });
}

/** Buffer initialised from bytes through mappedAtCreation (no staging copy). */
export function createBufferWithData(
  device: GPUDevice, mem: GpuMemory, label: string, data: ArrayBufferView, usage: GPUBufferUsageFlags,
): GPUBuffer {
  const bytes = Math.max(16, align4(data.byteLength));
  mem.bufferBytes += bytes;
  const buffer = device.createBuffer({ label, size: bytes, usage, mappedAtCreation: true });
  new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  buffer.unmap();
  return buffer;
}

const BYTES_PER_TEXEL: Partial<Record<GPUTextureFormat, number>> = {
  'r8unorm': 1, 'rg8unorm': 2, 'rgba8unorm': 4, 'rgba8unorm-srgb': 4, 'bgra8unorm': 4,
  'rg11b10ufloat': 4, 'rgba16float': 8, 'depth32float': 4, 'r32float': 4, 'rgba32float': 16,
};

export function mipCount(width: number, height: number): number {
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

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

export function createTexture(device: GPUDevice, mem: GpuMemory, desc: GPUTextureDescriptor, target = false): GPUTexture {
  if (target) mem.targetBytes += textureBytes(desc); else mem.textureBytes += textureBytes(desc);
  return device.createTexture(desc);
}

export function releaseTexture(mem: GpuMemory, texture: GPUTexture | null, desc: GPUTextureDescriptor | null, target = false): void {
  if (!texture || !desc) return;
  if (target) mem.targetBytes -= textureBytes(desc); else mem.textureBytes -= textureBytes(desc);
  texture.destroy();
}

/** IEEE 754 binary16 from a float (round to nearest even), for rgba16float uploads. */
export function toHalf(value: number): number {
  f32[0] = value;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  let e = exp - 127 + 15;
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant = (mant | 0x800000) >>> (1 - e);
    if (mant & 0x1000) mant += 0x2000;
    return sign | (mant >>> 13);
  }
  if (mant & 0x1000) {
    mant += 0x2000;
    if (mant & 0x800000) { mant = 0; e++; if (e >= 0x1f) return sign | 0x7c00; }
  }
  return sign | (e << 10) | (mant >>> 13);
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
