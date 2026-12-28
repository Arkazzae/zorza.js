// Decode texture sources only when a scene or edit adds textures.

import { fail } from '../core/assert.ts';
import type { CompressedLevels } from '../gpu/texture-levels.ts';
import type { ResolvedTexture } from './content-defaults.ts';
import type { TextureDesc, TexturePixels } from '../scene-contract/content-types.ts';
import type { BlockKit } from './texture-blocks.ts';
import { fitSize, textureSourceKind } from './texture-sources.ts';

// Scene uploads and edits share one entry for source inspection and decoding.
export { hasBlocks, isCompressed, isPixels, texelBytes, texelSize, textureSourceKind } from './texture-sources.ts';

export function formatFor(t: ResolvedTexture): GPUTextureFormat {
  switch (t.usage) {
    case 'color':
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
 * naming the texture, before anything is decoded. `blocks` checks and fits block-compressed descriptions: the
 * block-format code, which the caller loads only when a description has compressed levels (texture-blocks.ts).
 */
export async function decodeTextures(
  descs: readonly ResolvedTexture[], maxSize: number, deviceMax: number, blocks: BlockKit | null,
): Promise<DecodedTextures> {
  // A block-compressed description's levels are checked with its kind, before anything is decoded.
  const kinds = descs.map((t) => {
    const kind = textureSourceKind(t);
    if (kind === 'compressed') (blocks ?? fail(`texture ${t.name}: block-compressed levels need the block-format code, which was not loaded`)).check(t);
    return kind;
  });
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
    return kinds[i] === 'compressed' ? blocks!.format(t, samples[i]) : samples[i];
  });
  // TextureOptions.resize false: the tier's size does not apply, so only the device's limit shrinks it.
  const shrunk = (t: ResolvedTexture): void => console.warn(`zorza: texture ${t.name} is past this device's ${deviceMax} texels a side, so it is shrunk although resize is false`);
  const fitted = descs.map((t, i) => {
    if (kinds[i] !== 'compressed') return null;
    const fit = blocks!.fit(t, t.resize === false ? deviceMax : maxSize, deviceMax);
    if (t.resize === false && fit.width < t.compressed!.width) shrunk(t);
    return fit;
  });
  const decode: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
  const sources = await Promise.all(descs.map(async (t, i): Promise<ImageBitmap | TexturePixels | CompressedLevels> => {
    const kind = kinds[i];
    if (kind === 'compressed') {
      const fit = fitted[i]!;
      return t.mipmaps === false && fit.levels.length > 1 ? { ...fit, levels: fit.levels.slice(0, 1) } : fit;
    }
    let bmp: ImageBitmap;
    // An editable one is not shrunk to the tier's size, only refused past the device's.
    const cap = editable[i] || t.resize === false ? deviceMax : maxSize;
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
    // One shrunk to be compressed (TextureOptions.compress) takes whole 4 × 4 blocks.
    const fit = fitSize(bmp.width, bmp.height, cap, t.compress ? 4 : 1);
    if (fit !== null && editable[i]) fail(`texture ${t.name}: an editable texture keeps its ${bmp.width} × ${bmp.height} texels, past the device's ${deviceMax}`);
    if (fit !== null) {
      if (t.resize === false) shrunk(t);
      const source = bmp;
      bmp = await createImageBitmap(bmp, { ...decode, resizeWidth: fit[0], resizeHeight: fit[1], resizeQuality: 'high' });
      if (source !== t.image) source.close();
    }
    return bmp;
  }));
  return { sources, formats, samples };
}
