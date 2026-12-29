// The 3D textures compute passes write (zorzajs/compute): a typed texture whose description makes it with storage
// usage, so a screen pass or a material samples what a pass wrote. Zero until a pass writes it, and for good on WebGL 2,
// which has no compute shaders.

import { fail } from '../core/assert.ts';
import type { Gl } from '../gpu/gl.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createGlTexture } from '../gpu/resources-gl.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import type { TextureDesc } from '../scene-contract/content-types.ts';

/** What storageTexture takes. */
export interface StorageTextureDesc {
  /** Label for diagnostics. @default 'storage' */
  readonly name?: string;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
}

/** The descriptions storageTexture made: the only textures ComputeDesc.textures takes. */
export const storageTextures = new WeakSet<TextureDesc>();

function createStorage(owner: unknown, mem: GpuMemory, label: string, width: number, height: number, depth: number): unknown {
  const where = `texture ${label}`;
  const record = 'gl' in (owner as object) ? owner as Gl : null;
  const max = record === null ? (owner as GPUDevice).limits.maxTextureDimension3D : record.gl.getParameter(record.gl.MAX_3D_TEXTURE_SIZE) as number;
  if (Math.max(width, height, depth) > max) fail(`${where}: ${width} × ${height} × ${depth} is above the ${max} a side this device takes`);
  // sampledAs: a material slot takes a texture whose sampled format is its own, which no typed texture's is.
  if (record === null) {
    const texture = createTexture(owner as GPUDevice, mem, {
      label, size: [width, height, depth], format: 'rgba16float', dimension: '3d',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    return Object.assign(texture, { sampledAs: 'a typed texture' });
  }
  const gl = record.gl;
  const texture = createGlTexture(record, mem, {
    label, width, height, layers: depth, target: gl.TEXTURE_3D, levels: 1, internalFormat: gl.RGBA16F, bytesPerTexel: 8,
  });
  gl.bindTexture(gl.TEXTURE_3D, null);
  return Object.assign(texture, { target: gl.TEXTURE_3D, sampledAs: 'a typed texture' });
}

/**
 * A 3D `rgba16float` texture that compute passes write (ComputeDesc.textures). Give the same description to the scene,
 * in SceneContent.textures for a material's hook or in a screen pass's `textures`, and it samples what the passes wrote.
 * One texture a scene: createScene and createCompute share it, in either order.
 *
 * @example
 * const density = storageTexture({ width: 32, height: 32, depth: 32 });
 */
export function storageTexture(desc: StorageTextureDesc): TextureDesc {
  const { name, width, height, depth } = desc;
  const label = name ?? 'storage';
  for (const [key, v] of [['width', width], ['height', height], ['depth', depth]] as const) {
    if (!(Number.isInteger(v) && v >= 1)) fail(`storageTexture ${label}: ${key} ${String(v)} is not a whole number of at least 1`);
  }
  const textures = new WeakMap<object, unknown>();
  const make = (owner: unknown, mem: unknown): unknown => {
    let texture = textures.get(mem as object);
    if (texture === undefined) {
      texture = createStorage(owner, mem as GpuMemory, label, width, height, depth);
      textures.set(mem as object, texture);
    }
    return texture;
  };
  const made: TextureDesc = {
    name: label, mipmaps: false, usage: 'data',
    texels: { dimension: '3d', width, height, depth, format: 'rgba16float', data: new Float32Array(0), make },
  };
  storageTextures.add(made);
  return made;
}
