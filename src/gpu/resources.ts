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
//
// WebGL 2 buffers, textures and renderbuffers go through the same scopes (createGlBuffer, createGlTexture,
// createGlRenderbuffer): their record carries a destroy() that deletes the handle. Programs, vertex arrays,
// framebuffers and samplers hold no counted memory and are deleted by the renderer that made them.

import { EngineError } from '../core/assert.ts';

/**
 * A WebGL 2 buffer or texture made through this ledger. WebGL objects have no destroy() of their own, so the
 * record carries one that deletes the handle; scopes treat it like a WebGPU object.
 */
export interface GlObject {
  readonly label: string;
  /** The context the handle belongs to. */
  readonly gl: WebGL2RenderingContext;
  destroy(): void;
}

/**
 * The context a WebGL object is made on, and whether it was ever lost (gl.ts Gl). Objects of a lost context are
 * gone with it: deleting them on the restored context would be an error, so destroy() then only forgets them.
 */
export interface GlOwner {
  readonly gl: WebGL2RenderingContext;
  readonly lost: boolean;
}

export interface GlBuffer extends GlObject {
  readonly handle: WebGLBuffer;
  readonly size: number;
}

export interface GlTexture extends GlObject {
  readonly handle: WebGLTexture;
  readonly width: number;
  readonly height: number;
  /** Layers of a TEXTURE_2D_ARRAY (1 for TEXTURE_2D and TEXTURE_CUBE_MAP). */
  readonly layers: number;
}

export interface GlRenderbuffer extends GlObject {
  readonly handle: WebGLRenderbuffer;
  readonly width: number;
  readonly height: number;
  readonly samples: number;
}

/** What can be destroyed: the objects a scope records. */
export type OwnedGpuObject = GPUBuffer | GPUTexture | GPUQuerySet | GlObject;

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

// ---- Block-compressed textures ----
// Texels prepared offline (a pack's texture variants, tools/pack/bc.ts), uploaded as they are with their mip chain:
// they stay compressed in GPU memory, and the ledger counts their block bytes.

/** The block formats the engine uploads (WebGPU's names): BC7 for RGBA colour or data, BC5 for a normal map's X and Y. */
export type BlockFormat = 'bc7-rgba-unorm' | 'bc7-rgba-unorm-srgb' | 'bc5-rg-unorm';

export const BLOCK_FORMATS: readonly BlockFormat[] = ['bc7-rgba-unorm', 'bc7-rgba-unorm-srgb', 'bc5-rg-unorm'];

/** Block-compressed texels and their mip chain. */
export interface CompressedLevels {
  readonly format: BlockFormat;
  /** Size of levels[0] in texels: both multiples of 4, the block size. */
  readonly width: number;
  readonly height: number;
  /**
   * The blocks of each level, largest first: level i covers max(1, width >> i) × max(1, height >> i) texels in
   * 4 × 4 blocks of 16 bytes, rows of blocks top to bottom (blockBytes). One level, or a chain that stops early.
   */
  readonly levels: readonly Uint8Array[];
}

/** Bytes of a w × h level of a block format: every block is 4 × 4 texels in 16 bytes, those at an edge included. */
export function blockBytes(width: number, height: number): number {
  return Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
}

/**
 * Checks a compressed texture before anything is created from it: a known format, a level 0 whose sides are whole
 * blocks (WebGPU and WebGL 2 both ask that of a block-compressed texture), no more levels than its mip chain has,
 * and every level exactly the bytes its size takes. Throws an EngineError naming `label` and the first problem.
 */
export function checkCompressedLevels(label: string, src: CompressedLevels): void {
  if (!BLOCK_FORMATS.includes(src.format)) throw new EngineError(`${label}: unknown block format ${String(src.format)} (expected ${BLOCK_FORMATS.join(', ')})`);
  const { width, height, levels } = src;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 4 || height < 4 || width % 4 !== 0 || height % 4 !== 0) {
    throw new EngineError(`${label}: a ${src.format} texture must be a whole number of 4 × 4 blocks, got ${width} × ${height}`);
  }
  const most = mipCount(width, height);
  if (levels.length < 1 || levels.length > most) throw new EngineError(`${label}: ${levels.length} mip levels; a ${width} × ${height} texture has 1 to ${most}`);
  for (let i = 0; i < levels.length; i++) {
    const w = Math.max(1, width >> i), h = Math.max(1, height >> i), want = blockBytes(w, h);
    if (levels[i].byteLength !== want) {
      throw new EngineError(`${label}: mip level ${i} (${w} × ${h}) holds ${levels[i].byteLength} bytes; ${src.format} needs ${want}`);
    }
  }
}

/**
 * The chain from its first level no larger than `maxSize` (the tier's texture size) whose sides are still whole
 * blocks: the levels above it are left out, as an image is downsized to that size before upload. When halving would
 * leave a side that is not a multiple of 4 first, the chain starts at the last level that is.
 */
export function fitCompressedLevels(src: CompressedLevels, maxSize: number): CompressedLevels {
  let first = 0, w = src.width, h = src.height;
  while (Math.max(w, h) > maxSize && first + 1 < src.levels.length) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
    if (nw % 4 !== 0 || nh % 4 !== 0) break;
    first++; w = nw; h = nh;
  }
  return first === 0 ? src : { format: src.format, width: w, height: h, levels: src.levels.slice(first) };
}

/** Bytes a compressed texture occupies: the sum of its levels. */
function compressedBytes(src: CompressedLevels): number {
  let bytes = 0;
  for (const level of src.levels) bytes += level.byteLength;
  return bytes;
}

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

// ---- WebGL 2 ----
// The same ledger for the compatibility backend. Constants come from the context, never from the
// WebGL2RenderingContext global, so the module still loads in Node.

/**
 * A WebGL buffer of `size` bytes bound to `target` (ARRAY_BUFFER, ELEMENT_ARRAY_BUFFER, UNIFORM_BUFFER) and
 * left bound there. Its storage is allocated now with DYNAMIC_DRAW and filled later with bufferSubData.
 */
export function createGlBuffer(owner: GlOwner, mem: GpuMemory, label: string, size: number, target: GLenum): GlBuffer {
  checkOpen(mem, label);
  const gl = owner.gl, handle = gl.createBuffer();
  if (handle === null) throw new EngineError(`${label}: WebGL could not create a buffer (context lost?)`);
  const bytes = Math.max(16, align4(size));
  gl.bindBuffer(target, handle);
  gl.bufferData(target, bytes, gl.DYNAMIC_DRAW);
  const buffer: GlBuffer = { label, gl, handle, size: bytes, destroy: () => { if (!owner.lost) gl.deleteBuffer(handle); } };
  return record(mem, buffer, COUNT_BUFFER, bytes);
}

export interface GlTextureDesc {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  /** A sized internal format such as gl.SRGB8_ALPHA8. */
  readonly internalFormat: GLenum;
  /** Bytes one texel of the internal format takes, for the byte counters. */
  readonly bytesPerTexel: number;
  /** Mip levels; default 1. */
  readonly levels?: number;
  /** gl.TEXTURE_2D (default), gl.TEXTURE_2D_ARRAY or gl.TEXTURE_CUBE_MAP. */
  readonly target?: GLenum;
  /** Layers of a TEXTURE_2D_ARRAY; default 1. */
  readonly layers?: number;
}

/**
 * Which counter a GL texture adds to: an asset texture, a render target (size-dependent), or a table standing in
 * for a WebGPU storage buffer (the WebGL 2 renderer's data textures), which counts as buffer bytes.
 */
export type GlTextureCounter = 'texture' | 'target' | 'buffer';

/**
 * An immutable texture (texStorage2D, or texStorage3D for an array) left bound to its target on the active unit.
 * `counter` names the byte counter it adds to (GlTextureCounter); a cube map counts six faces.
 */
export function createGlTexture(owner: GlOwner, mem: GpuMemory, desc: GlTextureDesc, counter: GlTextureCounter = 'texture'): GlTexture {
  checkOpen(mem, desc.label);
  const gl = owner.gl, handle = gl.createTexture();
  if (handle === null) throw new EngineError(`${desc.label}: WebGL could not create a texture (context lost?)`);
  const levels = desc.levels ?? 1, layers = desc.layers ?? 1, target = desc.target ?? gl.TEXTURE_2D;
  gl.bindTexture(target, handle);
  if (target === gl.TEXTURE_2D_ARRAY) gl.texStorage3D(target, levels, desc.internalFormat, desc.width, desc.height, layers);
  else gl.texStorage2D(target, levels, desc.internalFormat, desc.width, desc.height);
  const faces = target === gl.TEXTURE_CUBE_MAP ? 6 : layers;
  let w = desc.width, h = desc.height, bytes = 0;
  for (let l = 0; l < levels; l++) {
    bytes += w * h * desc.bytesPerTexel * faces;
    w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
  }
  const texture: GlTexture = {
    label: desc.label, gl, handle, width: desc.width, height: desc.height, layers,
    destroy: () => { if (!owner.lost) gl.deleteTexture(handle); },
  };
  return record(mem, texture, counter === 'target' ? COUNT_TARGET : counter === 'buffer' ? COUNT_BUFFER : COUNT_TEXTURE, bytes);
}

/**
 * The GL internal format of a block format, from its extension (EXT_texture_compression_bptc for BC7,
 * EXT_texture_compression_rgtc for BC5), or null when the context does not offer it.
 */
export function glBlockFormat(gl: WebGL2RenderingContext, format: BlockFormat): GLenum | null {
  if (format === 'bc5-rg-unorm') {
    const rgtc = gl.getExtension('EXT_texture_compression_rgtc');
    return rgtc === null ? null : rgtc.COMPRESSED_RED_GREEN_RGTC2_EXT;
  }
  const bptc = gl.getExtension('EXT_texture_compression_bptc');
  if (bptc === null) return null;
  return format === 'bc7-rgba-unorm-srgb' ? bptc.COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT : bptc.COMPRESSED_RGBA_BPTC_UNORM_EXT;
}

/**
 * The WebGL 2 counterpart of createCompressedTexture: immutable storage of the block format (texStorage2D) with every
 * level of `src` written by compressedTexSubImage2D, left bound to TEXTURE_2D on the active unit. Throws an
 * EngineError when the context lacks the format's extension.
 */
export function createGlCompressedTexture(owner: GlOwner, mem: GpuMemory, label: string, src: CompressedLevels): GlTexture {
  checkOpen(mem, label);
  checkCompressedLevels(label, src);
  const gl = owner.gl, internalFormat = glBlockFormat(gl, src.format);
  if (internalFormat === null) {
    const extension = src.format === 'bc5-rg-unorm' ? 'EXT_texture_compression_rgtc' : 'EXT_texture_compression_bptc';
    throw new EngineError(`${label}: this WebGL 2 context cannot sample ${src.format} textures (no ${extension})`);
  }
  const handle = gl.createTexture();
  if (handle === null) throw new EngineError(`${label}: WebGL could not create a texture (context lost?)`);
  gl.bindTexture(gl.TEXTURE_2D, handle);
  gl.texStorage2D(gl.TEXTURE_2D, src.levels.length, internalFormat, src.width, src.height);
  for (let i = 0; i < src.levels.length; i++) {
    const w = Math.max(1, src.width >> i), h = Math.max(1, src.height >> i);
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, i, 0, 0, w, h, internalFormat, src.levels[i]);
  }
  const texture: GlTexture = {
    label, gl, handle, width: src.width, height: src.height, layers: 1,
    destroy: () => { if (!owner.lost) gl.deleteTexture(handle); },
  };
  return record(mem, texture, COUNT_TEXTURE, compressedBytes(src));
}

/**
 * A renderbuffer (multisampled when `samples` > 1) left bound to RENDERBUFFER, counted as a render target:
 * `bytesPerSample` × samples × width × height.
 */
export function createGlRenderbuffer(
  owner: GlOwner, mem: GpuMemory, label: string, internalFormat: GLenum, width: number, height: number, samples: number, bytesPerSample: number,
): GlRenderbuffer {
  checkOpen(mem, label);
  const gl = owner.gl, handle = gl.createRenderbuffer();
  if (handle === null) throw new EngineError(`${label}: WebGL could not create a renderbuffer (context lost?)`);
  gl.bindRenderbuffer(gl.RENDERBUFFER, handle);
  if (samples > 1) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, internalFormat, width, height);
  else gl.renderbufferStorage(gl.RENDERBUFFER, internalFormat, width, height);
  const rb: GlRenderbuffer = { label, gl, handle, width, height, samples, destroy: () => { if (!owner.lost) gl.deleteRenderbuffer(handle); } };
  return record(mem, rb, COUNT_TARGET, width * height * Math.max(1, samples) * bytesPerSample);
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
