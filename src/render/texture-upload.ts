// Texture uploads on WebGPU: the decoded pixels (texture-decode.ts decodeTextures, shared with the WebGL 2 renderer) become
// textures with every mip level, made by the mip generator (gpu/mipmaps.ts), whose shaders only this renderer loads.

import type { TextureDecoder } from './texture-decode.ts';
import { checkSceneOpen } from './backend.ts';
import { fail } from '../core/assert.ts';
import { createCompressedTexture, gpuBlockSupport } from '../gpu/block-textures-webgpu.ts';
import { mipCount, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { generateMips, type MipGenerator } from '../gpu/mipmaps.ts';
import type { ResolvedTexture } from './content-defaults.ts';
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
  targetFormat: GPUTextureFormat | null = null, decoder?: Promise<TextureDecoder>,
): Promise<GPUTexture[]> {
  // View targets (TextureDesc.target) have no pixels to decode: a texture of the scene colour's format that camera
  // views copy their resolved colour into (views-webgpu.ts), cleared to transparent black.
  const isTarget = (t: ResolvedTexture): boolean => t.target !== undefined;
  const plain = descs.some(isTarget) ? descs.filter((t) => !isTarget(t)) : descs;
  const { sources, formats, samples } = plain.length === 0 ? { sources: [], formats: [], samples: [] }
    : await (await (decoder ?? import('./texture-decode.ts'))).decodeTextures(plain, maxSize, device.limits.maxTextureDimension2D, gpuBlockSupport(device));
  try {
    checkSceneOpen(mem, 'scene textures');
    const encoder = device.createCommandEncoder({ label: 'texture mips' });
    let next = 0;
    const textures = descs.map((t) => {
      if (isTarget(t)) return createViewTarget(device, mem, t, targetFormat);
      const i = next++;
      const source = sources[i], format = formats[i];
      // Block-compressed levels arrive with their mips and cannot be rendered to: written as they are, with the format
      // of the slot their use fills.
      if (isCompressed(source)) return createCompressedTexture(device, mem, t.name, source, samples[i]);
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
    return textures;
  } finally {
    // Bitmaps decoded, read from a canvas or resized here are this upload's: their pixels go now, not whenever the JS heap is collected.
    for (let i = 0; i < plain.length; i++) {
      const source = sources[i];
      if (source !== plain[i].image && !isPixels(source) && !isCompressed(source)) source.close();
    }
  }
}

/** A view target's texture (TextureDesc.target): sampled by materials, written by copies of a view's scene colour. */
function createViewTarget(device: GPUDevice, mem: GpuMemory, t: ResolvedTexture, format: GPUTextureFormat | null): GPUTexture {
  const size = t.target!;
  if (format === null) return fail(`texture ${t.name}: a view target needs the scene's colour format (a scene with display-space fog has none to give)`);
  const limit = device.limits.maxTextureDimension2D;
  if (!(Number.isInteger(size.width) && size.width >= 1 && size.width <= limit && Number.isInteger(size.height) && size.height >= 1 && size.height <= limit)) {
    fail(`texture ${t.name}: view target ${String(size.width)} × ${String(size.height)} is not 1 to ${limit} whole pixels a side`);
  }
  if (t.usage !== 'baseColor' && t.usage !== 'emissive') fail(`texture ${t.name}: a view target is sampled as baseColor or emissive colour, not ${t.usage}`);
  return createTexture(device, mem, {
    label: t.name, size: [size.width, size.height], format, mipLevelCount: 1,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  }, true);
}
