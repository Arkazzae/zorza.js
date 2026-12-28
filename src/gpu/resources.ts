// Resource helpers with byte accounting for the stats record, and the ledger
// that makes ownership of GPU memory explicit. Load-time code: these allocate
// descriptors freely.
//
// Every GPU object that holds memory and has a destroy() (buffers, textures,
// query sets) is created here, in resources-webgpu.ts, resources-gl.ts or in the block-compressed
// textures' block-textures-webgpu.ts and block-textures-gl.ts, and nowhere else
// (a test scans the sources), each into a GpuMemory scope that records it with the bytes it added. The engine
// has the root scope; each scene has a child scope, whose bytes also count in
// the root. releaseScope destroys what a scope still holds and takes its bytes
// back out of every counter, so a released scene leaves the counters exactly
// as they were before it, and nothing the engine shares is touched: shared
// objects were never recorded in the scene's scope. Objects without memory of
// their own (views, samplers, bind groups, bundles, pipelines) need no
// destroy(): they are collected once nothing references them.
//
// WebGL 2 buffers, textures and renderbuffers go through the same scopes (resources-gl.ts createGlBuffer, createGlTexture,
// createGlRenderbuffer): their record carries a destroy() that deletes the handle. Programs, vertex arrays,
// framebuffers and samplers hold no counted memory and are deleted by the renderer that made them.

import { EngineError } from '../core/assert.ts';

/** Levels of a full mip chain from width × height down to 1 × 1: the bit length of the longer side, floor(log2) + 1. */
export function mipCount(width: number, height: number): number {
  return 32 - Math.clz32(Math.max(width, height));
}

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
  /** Where it is bound, set on a typed 3D or array texture only; TEXTURE_2D otherwise. */
  readonly target?: GLenum;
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

export const COUNT_BUFFER = 0;
export const COUNT_TEXTURE = 1;
export const COUNT_TARGET = 2;
export const COUNT_NONE = 3;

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

/**
 * For the memory inspector (memory-inspector.ts): `observe` is told each scope as it is made, until the returned call.
 * The inspector swaps the function instead of the ledger calling out, so a build without it holds no hook at all.
 */
export function watchMemory(observe: (mem: GpuMemory) => void): () => void {
  const make = createMemory;
  // @ts-expect-error a module may reassign its own function declaration, and its importers see the new one
  createMemory = (parent: GpuMemory | null = null): GpuMemory => {
    const mem = make(parent);
    observe(mem);
    return mem;
  };
  return () => {
    // @ts-expect-error as above
    createMemory = make;
  };
}

function count(mem: GpuMemory, counter: number, bytes: number): void {
  for (let m: GpuMemory | null = mem; m !== null; m = m.parent) {
    if (counter === COUNT_BUFFER) m.bufferBytes += bytes;
    else if (counter === COUNT_TEXTURE) m.textureBytes += bytes;
    else if (counter === COUNT_TARGET) m.targetBytes += bytes;
  }
}

export function record<T extends OwnedGpuObject>(mem: GpuMemory, object: T, counter: number, bytes: number): T {
  mem.owned.set(object, { bytes, counter });
  count(mem, counter, bytes);
  return object;
}

export function checkOpen(mem: GpuMemory, what: string): void {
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

/**
 * Moves everything `child` holds into `parent`, its parent, as if it had been made there: from then on release(parent,
 * object) frees an object and releaseScope(parent) frees the rest. Their bytes already count in `parent`; `child` is
 * left empty and released. A scene edit prepares in a child scope of the scene's and is adopted when it publishes.
 * `child` must hold no scopes of its own.
 */
export function adoptScope(parent: GpuMemory, child: GpuMemory): void {
  if (child.parent !== parent) throw new EngineError('adoptScope: the scope is not a child of that scope');
  if (child.released || parent.released) throw new EngineError('adoptScope: a scope was released');
  for (const [object, entry] of child.owned) parent.owned.set(object, entry);
  child.owned.clear();
  child.bufferBytes = 0;
  child.textureBytes = 0;
  child.targetBytes = 0;
  child.released = true;
}

export const align4 = (n: number): number => (n + 3) & ~3;

/**
 * Destroys a texture of the scope (resize, replacement) and takes its bytes out of the counters: release itself, typed
 * for a WebGPU texture, so a bundle holds no function that only forwards to it.
 */
export const releaseTexture: (mem: GpuMemory, texture: GPUTexture | null) => void = release;

// ---- WebGL 2 ----
// The same ledger for the compatibility backend: the descriptions of its objects. The functions that make them are
// resources-gl.ts, which only WebGL 2 code imports.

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
  /** gl.TEXTURE_2D (default), gl.TEXTURE_2D_ARRAY, gl.TEXTURE_3D or gl.TEXTURE_CUBE_MAP. */
  readonly target?: GLenum;
  /** Layers of a TEXTURE_2D_ARRAY, or the depth of a TEXTURE_3D; default 1. */
  readonly layers?: number;
}

/**
 * Which counter a GL texture adds to: an asset texture, a render target (size-dependent), or a table standing in
 * for a WebGPU storage buffer (the WebGL 2 renderer's data textures), which counts as buffer bytes.
 */
export type GlTextureCounter = 'texture' | 'target' | 'buffer';

/** IEEE 754 binary16 from a float (round to nearest even), for rgba16float uploads. */
export function toHalf(value: number): number {
  F32[0] = value;
  const x = F32_BITS[0];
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

/**
 * A float32 and its bits, for code that writes one and reads its bits back within a call: toHalf, and the blend keys
 * of dynamic-draws.ts (sort.ts blendDepth). One pair in the start for both.
 */
export const F32 = new Float32Array(1);
export const F32_BITS = new Uint32Array(F32.buffer);
