// Texture uploads on WebGPU: the decoded pixels (materials.ts decodeTextures, shared with the WebGL 2 renderer) become
// textures with every mip level, made by the mip generator (gpu/mipmaps.ts), whose shaders only this renderer loads.

import { createCompressedTexture, createTexture, mipCount, type GpuMemory } from '../gpu/resources.ts';
import { generateMips, type MipGenerator } from '../gpu/mipmaps.ts';
import type { ResolvedTexture } from './content-defaults.ts';
import { decodeTextures } from './materials.ts';
import { isCompressed, isPixels, texelBytes, texelSize } from './texture-sources.ts';

/**
 * Decodes (when needed), downsizes to `maxSize`, uploads and mips every
 * texture. Data textures are decoded without premultiplication or colour
 * conversion so normal and ORM values arrive untouched. Every description is
 * checked (texture-sources.ts, formatFor) before anything is decoded or
 * created, so a bad one fails at once, naming its texture.
 *
 * Pixels in memory (ImageData, TexturePixels) are written byte for byte with
 * writeTexture, R and G only for a normal map; larger than `maxSize`, they
 * become the bitmap createImageBitmap makes of them with the decode options
 * below and are shrunk as every bitmap is, so a picture uploads the same
 * texels whatever form it came in. A canvas is read through createImageBitmap with
 * the decode options below, exactly as a caller converting it would: a 2D
 * canvas stores premultiplied pixels, and that read un-premultiplies them.
 */
export async function uploadTextures(
  device: GPUDevice, mem: GpuMemory, mips: MipGenerator, descs: readonly ResolvedTexture[], maxSize: number,
): Promise<GPUTexture[]> {
  const bc = device.features.has('texture-compression-bc');
  const { sources, formats } = await decodeTextures(descs, maxSize, device.limits.maxTextureDimension2D, () => bc ? null : 'texture-compression-bc');
  const encoder = device.createCommandEncoder({ label: 'texture mips' });
  const textures = descs.map((t, i) => {
    const source = sources[i], format = formats[i];
    // Block-compressed levels arrive with their mips and cannot be rendered to: written as they are.
    if (isCompressed(source)) return createCompressedTexture(device, mem, t.name, source);
    const { width, height } = source;
    const levels = t.mipmaps === false ? 1 : mipCount(width, height);
    const texture = createTexture(device, mem, {
      label: t.name, size: [width, height], format, mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    if (isPixels(source)) {
      device.queue.writeTexture({ texture }, texelBytes(source, format) as Uint8Array<ArrayBuffer>, { bytesPerRow: width * texelSize(format) }, [width, height]);
    } else {
      device.queue.copyExternalImageToTexture({ source }, { texture, premultipliedAlpha: false }, [width, height]);
    }
    if (levels > 1) generateMips(mips, texture, encoder);
    return texture;
  });
  device.queue.submit([encoder.finish()]);
  // Bitmaps decoded, read from a canvas or resized here are this upload's: their pixels go now, not whenever the JS heap is collected.
  for (let i = 0; i < descs.length; i++) {
    const source = sources[i];
    if (source !== descs[i].image && !isPixels(source) && !isCompressed(source)) source.close();
  }
  return textures;
}
