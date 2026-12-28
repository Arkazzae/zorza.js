// Package entry of `zorzajs/texels`: typed 3D and 2D-array textures that material hooks and screen passes sample.
// Nothing of it is part of `zorzajs`: a description carries the code that makes its texture, so a scene without one
// downloads none of it.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { Gl } from '../gpu/gl.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { LayerWriter, TexelData } from '../render/typed-textures.ts';
import type { TextureDesc, TextureTexels } from '../scene-contract/content-types.ts';
import { createGlTypedTexture } from './gl.ts';
import { createTypedTexture } from './webgpu.ts';

export type { TexelData } from '../render/typed-textures.ts';

/** What texelTexture takes: the texels (TextureTexels), and the texture's name and mips. */
export type TexelTextureDesc = Omit<TextureTexels, 'make'> & {
  /** Label for diagnostics. @default a name based on the texture index */
  readonly name?: string;
  /** Makes the mip levels, on the CPU. @default false */
  readonly mipmaps?: boolean;
};

/**
 * A typed 3D or 2D-array texture for SceneContent.textures. createScene checks its shape, format, data and the
 * device's limits, and refuses it in a material slot that takes a 2D texture.
 *
 * @example
 * const lut = texelTexture({ dimension: '3d', width: 16, height: 16, depth: 16, data });
 */
export function texelTexture(desc: TexelTextureDesc): TextureDesc {
  const { name, mipmaps, ...texels } = desc;
  // One texture a scene scope: the scene's upload and a screen pass that samples it share it, in either order.
  const textures = new WeakMap<object, unknown>();
  const make = (owner: unknown, mem: unknown, asked: { readonly name?: string }): unknown => {
    let texture = textures.get(mem as object);
    if (texture === undefined) {
      const label = asked.name ?? name ?? 'typed';
      texture = 'gl' in (owner as object) ? createGlTypedTexture(owner as Gl, mem as GpuMemory, label, made)
        : createTypedTexture(owner as GPUDevice, mem as GpuMemory, label, made);
      textures.set(mem as object, texture);
    }
    return texture;
  };
  const made: TextureDesc = { name, mipmaps, usage: 'data', texels: { ...texels, make } };
  return made;
}

/**
 * Writes one layer of a 2D-array texture, or one slice of a 3D one, `width` × `height` texels in the texture's format.
 * An array layer's mips are made again from them; a 3D texture with mipmaps takes no writes. The next frame samples
 * them. Allocates.
 *
 * @param texture The texture's index in SceneContent.textures.
 */
export function writeTextureLayer(scene: Scene, texture: number, layer: number, data: TexelData): void {
  if (scene.destroyed) fail('writeTextureLayer: the scene was destroyed');
  const writer = scene.internal.textures[texture] as Partial<LayerWriter> | undefined;
  if (writer?.writeLayer === undefined) fail(`writeTextureLayer: texture ${String(texture)} is not a typed texture of the scene`);
  writer.writeLayer(layer, data);
}
