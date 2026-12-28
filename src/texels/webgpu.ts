// zorzajs/texels on WebGPU: the texture created with its levels as the CPU made them, so no mip pass is involved, and
// written layer by layer.

import { checkSceneOpen } from '../render/backend.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { checkTexels, layerLevels, TEXEL_FORMATS, type CheckedTexels, type LayerWriter, type TexelLevel } from '../render/typed-textures.ts';
import type { TextureDesc } from '../scene-contract/content-types.ts';

function write(device: GPUDevice, texture: GPUTexture, t: CheckedTexels, mip: number, z: number, level: TexelLevel): void {
  const row = level.width * TEXEL_FORMATS[t.format].bytesPerTexel;
  device.queue.writeTexture(
    { texture, mipLevel: mip, origin: [0, 0, z] }, level.data as Uint8Array<ArrayBuffer>,
    { bytesPerRow: row, rowsPerImage: level.height }, [level.width, level.height, level.depth],
  );
}

export function createTypedTexture(device: GPUDevice, mem: GpuMemory, name: string, desc: TextureDesc): GPUTexture {
  const limits = device.limits;
  const t = checkTexels(name, desc, {
    max3d: limits.maxTextureDimension3D, max2d: limits.maxTextureDimension2D, maxLayers: limits.maxTextureArrayLayers,
  });
  const texture = createTexture(device, mem, {
    label: t.name, size: [t.width, t.height, t.depth], format: t.format, dimension: t.dimension === '3d' ? '3d' : '2d',
    mipLevelCount: t.levels.length, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  for (const [mip, level] of t.levels.entries()) write(device, texture, t, mip, 0, level);
  const writer: LayerWriter = {
    writeLayer(layer, data) {
      checkSceneOpen(mem, 'writeTextureLayer');
      for (const [mip, level] of layerLevels(t, layer, data).entries()) write(device, texture, t, mip, layer, level);
    },
  };
  // An array of one layer would give a 2D view by default; every view of this texture takes its own shape.
  const view = texture.createView.bind(texture);
  // sampledAs: a material slot takes a texture whose sampled format is its own, which no typed texture's is.
  return Object.assign(texture, writer, { sampledAs: 'a typed texture', createView: () => view({ dimension: t.dimension }) });
}
