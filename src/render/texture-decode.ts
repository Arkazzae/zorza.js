// Decode texture sources only when a scene or edit adds textures.

import { fail } from '../core/assert.ts';
import { BLOCK_FORMAT_INFO, fitCompressedLevels, type BlockSupport, type BlockUse } from '../gpu/block-formats.ts';
import type { CompressedLevels } from '../gpu/texture-levels.ts';
import type { ResolvedTexture } from './content-defaults.ts';
import type { TextureDesc, TexturePixels } from '../scene-contract/content-types.ts';
import { fitSize, textureSourceKind } from './texture-sources.ts';

/**
 * What the device lacks to sample a block format (a feature or extension name, for the error), or null when it can.
 * Given by the renderer: block-textures-webgpu.ts gpuBlockSupport, block-textures-gl.ts glBlockSupport.
 */
export type { BlockSupport };

export function formatFor(t: ResolvedTexture): GPUTextureFormat {
  switch (t.usage) {
    case 'baseColor':
    case 'emissive':
    case 'specular':
      if (t.colorSpace !== 'srgb') fail(`texture ${t.name}: ${t.usage} must be srgb`);
      return 'rgba8unorm-srgb';
    case 'normal':
      if (t.colorSpace !== 'linear') fail(`texture ${t.name}: normal must be linear`);
      return 'rg8unorm';
    case 'transmission':
    case 'thickness':
    case 'orm':
      if (t.colorSpace !== 'linear') fail(`texture ${t.name}: ${t.usage} must be linear`);
      return 'rgba8unorm';
    default:
      return fail(`texture ${(t as TextureDesc).name}: unknown usage ${(t as TextureDesc).usage}`);
  }
}

/**
 * The block format of a compressed texture (TextureDesc.compressed): checked against its usage, whose use (sRGB colour,
 * linear data or a normal map, sampled as formatFor's format) the format must serve (block-formats.ts), and against
 * what the device offers. Load time.
 */
export function blockFormatFor(t: ResolvedTexture, blocks: BlockSupport): GPUTextureFormat {
  const block = t.compressed!.format, wanted = formatFor(t);
  const use: BlockUse = wanted === 'rg8unorm' ? 'normal' : wanted === 'rgba8unorm-srgb' ? 'srgb' : 'linear';
  // The formats that serve each use written out (block-formats.ts formatsServing), as a production build drops them.
  if (!BLOCK_FORMAT_INFO[block].uses.includes(use)) {
    if (use === 'srgb') {
      fail(`texture ${t.name}: ${t.usage} (${t.colorSpace}) needs bc7-rgba-unorm-srgb, astc-<W>x<H>-unorm-srgb, etc2-rgb8unorm-srgb or etc2-rgba8unorm-srgb blocks, got ${block}`);
    }
    if (use === 'linear') fail(`texture ${t.name}: ${t.usage} (${t.colorSpace}) needs bc7-rgba-unorm, astc-<W>x<H>-unorm, etc2-rgb8unorm or etc2-rgba8unorm blocks, got ${block}`);
    fail(`texture ${t.name}: ${t.usage} (${t.colorSpace}) needs bc5-rg-unorm, astc-<W>x<H>-unorm or eac-rg11unorm blocks, got ${block}`);
  }
  const missing = blocks(block);
  if (missing !== null) {
    fail(`texture ${t.name}: ${block} needs ${missing}, which this device does not offer; give the image instead (a pack reader picks it when told engine.caps)`);
  }
  return block;
}

export interface TextureDecoder { readonly decodeTextures: typeof decodeTextures }

/**
 * A texture's pixels as uploadTextures (texture-upload.ts) receives them from decodeTextures, and the WebGPU format of
 * its usage: for block-compressed levels (fitted to the size, one level without mipmaps) their block format. `samples`
 * is the format each is sampled as (formatFor), which the upload records on a block-compressed texture for the
 * material slot checks (TextureSampledAs).
 */
export interface DecodedTextures {
  readonly sources: (ImageBitmap | TexturePixels | CompressedLevels)[];
  readonly formats: GPUTextureFormat[];
  readonly samples: GPUTextureFormat[];
}

/**
 * The backend-neutral half of uploadTextures (texture-upload.ts; both renderers upload the result): checks every
 * description, then decodes and downsizes as uploadTextures describes. The bitmaps it makes are the caller's to close once uploaded
 * (those that are not the description's own image). `deviceMax` is the device's texture side (WebGPU's
 * maxTextureDimension2D, WebGL 2's MAX_TEXTURE_SIZE): block-compressed levels that cannot start within it fail here,
 * naming the texture, before anything is decoded.
 */
export async function decodeTextures(
  descs: readonly ResolvedTexture[], maxSize: number, deviceMax: number, blocks: BlockSupport,
): Promise<DecodedTextures> {
  const kinds = descs.map(textureSourceKind);
  // An editable texture (a scene edit writes rectangles to it, RFC 22) is RGBA8 at its image's size on every tier: the
  // rectangles are in its image's texels.
  const editable = descs.map((t) => (t as { readonly editable?: boolean }).editable === true);
  descs.forEach((t, i) => {
    if (editable[i] && kinds[i] === 'compressed') fail(`texture ${t.name}: an editable texture is written as RGBA8; give it its image, not block-compressed levels`);
  });
  // Each texture in turn: the format of its usage, then a block format against that use and the device.
  const samples: GPUTextureFormat[] = [];
  const formats = descs.map((t, i) => {
    samples.push(formatFor(t));
    return kinds[i] === 'compressed' ? blockFormatFor(t, blocks) : samples[i];
  });
  const fitted = descs.map((t, i) => kinds[i] === 'compressed' ? fitBlocks(t, maxSize, deviceMax) : null);
  const decode: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
  const sources = await Promise.all(descs.map(async (t, i): Promise<ImageBitmap | TexturePixels | CompressedLevels> => {
    const kind = kinds[i];
    if (kind === 'compressed') {
      const fit = fitted[i]!;
      return t.mipmaps === false && fit.levels.length > 1 ? { ...fit, levels: fit.levels.slice(0, 1) } : fit;
    }
    let bmp: ImageBitmap;
    // An editable one is not shrunk to the tier's size, only refused past the device's.
    const cap = editable[i] ? deviceMax : maxSize;
    if (kind === 'pixels') {
      const p = t.image as TexturePixels;
      if (fitSize(p.width, p.height, cap) === null) return p;
      if (editable[i]) fail(`texture ${t.name}: an editable texture keeps its ${p.width} × ${p.height} texels, past the device's ${deviceMax}`);
      // Too large for the tier: made the bitmap a caller would have made, and shrunk below as every bitmap is.
      const data = p.data instanceof Uint8ClampedArray ? p.data : new Uint8ClampedArray(p.data.buffer, p.data.byteOffset, p.data.byteLength);
      bmp = await createImageBitmap(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, p.width, p.height), decode);
    } else if (kind === 'bitmap') bmp = t.image as ImageBitmap;
    else {
      const source = kind === 'canvas' ? t.image as HTMLCanvasElement | OffscreenCanvas : new Blob([t.bytes as Uint8Array<ArrayBuffer>], { type: t.mime });
      try {
        bmp = await createImageBitmap(source, decode);
      } catch (e) {
        return fail(`texture ${t.name}: the browser could not read its ${kind === 'canvas' ? 'canvas' : `${t.mime} bytes`} (${(e as Error).message})`);
      }
    }
    const fit = fitSize(bmp.width, bmp.height, cap);
    if (fit !== null && editable[i]) fail(`texture ${t.name}: an editable texture keeps its ${bmp.width} × ${bmp.height} texels, past the device's ${deviceMax}`);
    if (fit !== null) {
      const source = bmp;
      bmp = await createImageBitmap(bmp, { ...decode, resizeWidth: fit[0], resizeHeight: fit[1], resizeQuality: 'high' });
      if (source !== t.image) source.close();
    }
    return bmp;
  }));
  return { sources, formats, samples };
}

/**
 * A texture's block-compressed levels from the first that fits both sizes (fitCompressedLevels). The chain stops early
 * when it runs out of levels or the next one is not whole blocks: past the tier's size it uploads as it is, but past
 * the device's limit it fails here, where a decoded image would have shrunk, rather than leave a texture the device
 * refuses (an error after the fact on WebGPU, none at all on WebGL 2).
 */
function fitBlocks(t: ResolvedTexture, maxSize: number, deviceMax: number): CompressedLevels {
  const src = t.compressed!, fit = fitCompressedLevels(src, Math.min(maxSize, deviceMax));
  if (Math.max(fit.width, fit.height) > deviceMax) {
    const f = BLOCK_FORMAT_INFO[src.format];
    fail(`texture ${t.name}: its ${src.format} levels cannot start below ${fit.width} × ${fit.height} (the next level is missing or not `
      + `whole ${f.blockWidth} × ${f.blockHeight} blocks), and this device's textures are at most ${deviceMax} texels a side`);
  }
  return fit;
}
