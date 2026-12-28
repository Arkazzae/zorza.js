// Texture uploads on WebGPU: the decoded pixels (texture-decode.ts decodeTextures, shared with the WebGL 2 renderer) become
// textures with every mip level, made by the mip generator (gpu/mipmaps.ts), whose shaders only this renderer loads.

import { checkSceneOpen } from './backend.ts';
import { fail } from '../core/assert.ts';
import { mipCount, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { generateMips, type MipGenerator } from '../gpu/mipmaps.ts';
import type { ResolvedTexture } from './content-defaults.ts';
import type { FogSpace } from './fog.ts';
import type { Renderer } from './renderer.ts';
import { type TextureDecoder, decodeTextures, hasBlocks, isCompressed, isPixels, texelBytes, texelSize } from './texture-decode.ts';

/** The block-compressed texture code (texture-blocks.ts), which only content that has such a texture loads. */
export type TextureBlocks = typeof import('./texture-blocks.ts');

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
 *
 * Pictures that ask for it (TextureOptions.compress) go through the block encoder instead (texture-compress-webgpu.ts),
 * from the same texels and mips.
 */
export async function uploadTextures(
  device: GPUDevice, mem: GpuMemory, mips: MipGenerator, descs: readonly ResolvedTexture[], maxSize: number,
  targetFormat: GPUTextureFormat | null = null, decoder?: Promise<TextureDecoder>, blocks?: Promise<TextureBlocks> | null,
): Promise<GPUTexture[]> {
  // View targets (TextureDesc.target) have no pixels to decode: a texture of the scene colour's format that camera
  // views copy their resolved colour into (views-webgpu.ts), cleared to transparent black.
  // Typed textures (TextureDesc.texels) have no picture to decode either: zorzajs/texels, whose descriptions carry
  // the code, makes them.
  const isEmpty = (t: ResolvedTexture) => t.target ?? t.texels;
  const plain = descs.filter((t) => !isEmpty(t));
  // The block encoder, for pictures to compress only: its pipelines compile while the pictures decode.
  const encoder = descs.some((t) => t.compress && !t.compressed) ? import('./texture-encoder-webgpu.ts').then((m) => m.startBlocks(device, mem, mips, descs)) : null;
  encoder?.catch(() => {}); // awaited below
  // The block-format code, for block-compressed levels only: as the caller requested it beside this module, or now.
  const [decode, kit] = await Promise.all([
    decoder ?? { decodeTextures }, blocks !== undefined ? blocks : plain.some(hasBlocks) ? import('./texture-blocks.ts') : null,
  ]);
  const { sources, formats, samples } = await decode.decodeTextures(plain, maxSize, device.limits.maxTextureDimension2D, kit === null ? null : kit.webGpuBlockKit(device));
  try {
    const session = await encoder;
    checkSceneOpen(mem, 'scene textures');
    const mipped: GPUTexture[] = [];
    let next = 0;
    const textures = descs.map((t) => {
      if (isEmpty(t)) return (t.texels?.make ?? createViewTarget)(device, mem, t, targetFormat) as GPUTexture;
      const i = next++;
      const source = sources[i], format = formats[i];
      // Block-compressed levels arrive with their mips and cannot be rendered to: written as they are, with the format
      // of the slot their use fills.
      if (isCompressed(source)) return kit!.createCompressedTexture(device, mem, t.name, source, samples[i]);
      const compressed = session?.add(t, source, format);
      if (compressed) return compressed;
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
      if (levels > 1) mipped.push(texture);
      return texture;
    });
    if (mipped.length > 0) {
      // The mip pipelines were issued when the engine started; they compile while the pictures decode and upload.
      await mips.ready;
      checkSceneOpen(mem, 'scene textures');
    }
    const commands = device.createCommandEncoder({ label: 'texture mips' });
    for (const texture of mipped) generateMips(mips, texture, commands);
    device.queue.submit([commands.finish()]);
    await session?.run();
    return textures;
  } finally {
    // Bitmaps decoded, read from a canvas or resized here are this upload's: their pixels go now, not whenever the JS heap is collected.
    for (let i = 0; i < plain.length; i++) {
      const source = sources[i];
      if (source !== plain[i].image && !isPixels(source) && !isCompressed(source)) source.close();
    }
  }
}

/**
 * A scene's textures (uploadTextures) with a renderer's device, mip generator and texture size: what a scene build
 * calls once it loaded this module, having requested, for content with block-compressed levels, texture-blocks.ts
 * beside it. Short, as the start that calls it carries its name.
 */
export function uploadScene(
  r: Pick<Renderer, 'device' | 'mips' | 'knobs'>, mem: GpuMemory, content: { readonly textures: readonly ResolvedTexture[] },
  fogSpace: FogSpace | null, colorFormat: GPUTextureFormat, decoder: Promise<TextureDecoder> | undefined, blocks: Promise<TextureBlocks> | null,
): Promise<GPUTexture[]> {
  // A scene with display-space fog has no scene colour for view targets to take (createViewTarget).
  return uploadTextures(r.device, mem, r.mips, content.textures, r.knobs.textureMaxSize, fogSpace === 'srgb' ? null : colorFormat, decoder, blocks);
}

/** A view target's texture (TextureDesc.target): sampled by materials, written by copies of a view's scene colour. */
function createViewTarget(device: GPUDevice, mem: GpuMemory, t: ResolvedTexture, format: GPUTextureFormat | null): GPUTexture {
  // First: a typed texture written without texelTexture reaches here, with no target.
  if (t.usage !== 'color' && t.usage !== 'emissive') fail(`texture ${t.name}: a view target is sampled as color or emissive, not ${t.usage}; typed textures (texels) are made by texelTexture of zorzajs/texels`);
  const size = t.target!;
  if (format === null) return fail(`texture ${t.name}: a view target needs the scene's colour format (a scene with display-space fog has none to give)`);
  const limit = device.limits.maxTextureDimension2D;
  if (!(Number.isInteger(size.width) && size.width >= 1 && size.width <= limit && Number.isInteger(size.height) && size.height >= 1 && size.height <= limit)) {
    fail(`texture ${t.name}: view target ${String(size.width)} × ${String(size.height)} is not 1 to ${limit} whole pixels a side`);
  }
  return createTexture(device, mem, {
    label: t.name, size: [size.width, size.height], format, mipLevelCount: 1,
    // 1 is COPY_SRC, for zorzajs/readback; the number keeps every textured scene's download as small as it was.
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | 1,
  }, true);
}
