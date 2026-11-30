// Resource helpers with byte accounting for the stats record, and the ledger
// that makes ownership of GPU memory explicit. Load-time code: these allocate
// descriptors freely.
//
// Every GPU object that holds memory and has a destroy() (buffers, textures,
// query sets) is created here and nowhere else (a test scans the sources), each
// into a GpuMemory scope that records it with the bytes it added. The engine
// has the root scope; each scene has a child scope, whose bytes also count in
// the root. releaseScope destroys what a scope still holds and takes its bytes
// back out of every counter, so a released scene leaves the counters exactly
// as they were before it, and nothing the engine shares is touched: shared
// objects were never recorded in the scene's scope. Objects without memory of
// their own (views, samplers, bind groups, bundles, pipelines) need no
// destroy(): they are collected once nothing references them.

import { EngineError } from '../core/assert.ts';

/** What can be destroyed: the objects a scope records. */
export type OwnedGpuObject = GPUBuffer | GPUTexture | GPUQuerySet;

const COUNT_BUFFER = 0;
const COUNT_TEXTURE = 1;
const COUNT_TARGET = 2;
const COUNT_NONE = 3;

interface Owned {
  readonly bytes: number;
  readonly counter: number;
}

export interface GpuMemory {
  /** Bytes of the buffers this scope and its children hold. */
  bufferBytes: number;
  /** Asset textures (material, environment, lightmaps). */
  textureBytes: number;
  /** Size-dependent render targets (MSAA colour, depth, scene colour). */
  targetBytes: number;
  /** The scope whose counters include this one's (the engine's, for a scene's), or null. */
  readonly parent: GpuMemory | null;
  /** Every buffer, texture and query set created through this scope and not yet released, with its bytes. */
  readonly owned: Map<OwnedGpuObject, Owned>;
  /** Set by releaseScope: creating through the scope is then an error. */
  released: boolean;
}

/** A root scope (parent null: the engine's), or a child whose bytes also count in `parent`. */
export function createMemory(parent: GpuMemory | null = null): GpuMemory {
  return { bufferBytes: 0, textureBytes: 0, targetBytes: 0, parent, owned: new Map(), released: false };
}

function count(mem: GpuMemory, counter: number, bytes: number): void {
  for (let m: GpuMemory | null = mem; m !== null; m = m.parent) {
    if (counter === COUNT_BUFFER) m.bufferBytes += bytes;
    else if (counter === COUNT_TEXTURE) m.textureBytes += bytes;
    else if (counter === COUNT_TARGET) m.targetBytes += bytes;
  }
}

function record<T extends OwnedGpuObject>(mem: GpuMemory, object: T, counter: number, bytes: number): T {
  mem.owned.set(object, { bytes, counter });
  count(mem, counter, bytes);
  return object;
}

function checkOpen(mem: GpuMemory, what: string): void {
  if (mem.released) throw new EngineError(`${what}: its scene or engine was destroyed`);
}

/** Destroys one object of the scope and takes its bytes out of the counters. Not recorded here: ignored. */
export function release(mem: GpuMemory, object: OwnedGpuObject | null): void {
  if (object === null) return;
  const entry = mem.owned.get(object);
  if (entry === undefined) return;
  mem.owned.delete(object);
  count(mem, entry.counter, -entry.bytes);
  object.destroy();
}

/**
 * Destroys everything the scope still holds and takes its bytes out of its own and every parent's
 * counters; the scope can create nothing afterwards. Releasing twice does nothing.
 */
export function releaseScope(mem: GpuMemory): void {
  if (mem.released) return;
  mem.released = true;
  for (const [object, entry] of mem.owned) {
    count(mem, entry.counter, -entry.bytes);
    object.destroy();
  }
  mem.owned.clear();
}

const align4 = (n: number): number => (n + 3) & ~3;

export function createBuffer(device: GPUDevice, mem: GpuMemory, label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
  checkOpen(mem, label);
  const bytes = Math.max(16, align4(size));
  return record(mem, device.createBuffer({ label, size: bytes, usage }), COUNT_BUFFER, bytes);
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

/** A new buffer in place of `old` (released): storage that grows. Load and spawn time, never per frame. */
export function replaceBuffer(
  device: GPUDevice, mem: GpuMemory, old: GPUBuffer | null, label: string, size: number, usage: GPUBufferUsageFlags,
): GPUBuffer {
  release(mem, old);
  return createBuffer(device, mem, label, size, usage);
}

/** A query set (no bytes counted: the stats count buffer and texture memory). */
export function createQuerySet(device: GPUDevice, mem: GpuMemory, desc: GPUQuerySetDescriptor): GPUQuerySet {
  checkOpen(mem, desc.label ?? 'query set');
  return record(mem, device.createQuerySet(desc), COUNT_NONE, 0);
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

/** A texture; `target` counts it as a render target (size-dependent) rather than an asset texture. */
export function createTexture(device: GPUDevice, mem: GpuMemory, desc: GPUTextureDescriptor, target = false): GPUTexture {
  checkOpen(mem, desc.label ?? 'texture');
  return record(mem, device.createTexture(desc), target ? COUNT_TARGET : COUNT_TEXTURE, textureBytes(desc));
}

/** Destroys a texture of the scope (resize, replacement) and takes its bytes out of the counters. */
export function releaseTexture(mem: GpuMemory, texture: GPUTexture | null): void {
  release(mem, texture);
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
