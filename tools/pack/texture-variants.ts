// GPU-native variants of a pack's textures (TocTexture.variants): what an image needs for the ways the pack's
// materials sample it, made from its pixels with the block encoders (bc.ts) over the mip chain the engine would make
// (mips.ts). The reader loads one in place of the image on a device that samples its format (chooseTextureVariant).
//
//   sRGB colour (base colour, emissive, specular)          → bc7-rgba-unorm-srgb, mips filtered in linear light
//   linear data (occlusion, metallic-roughness, transmission, thickness) → bc7-rgba-unorm
//   normal map (X and Y; the shader reconstructs Z)         → bc5-rg-unorm
//
// Made from PNG sources only: a JPEG or WebP image keeps its image alone, and so does one whose sides are not
// multiples of 4 (a block-compressed texture is a whole number of 4 × 4 blocks).

import type { TextureBlockFormat, TextureUsage } from '../../src/asset/pack-format.ts';
import { encodeBc5, encodeBc7 } from './bc.ts';
import { mipChain } from './mips.ts';
import { decodePngPixels } from './png-pixels.ts';

/** A family of block formats the packer can make: 'bc' is BC7 and BC5, which desktop GPUs sample. */
export type TextureCompressionName = 'bc';
export const TEXTURE_COMPRESSION_NAMES: readonly TextureCompressionName[] = ['bc'];

export interface BuiltVariant {
  readonly format: TextureBlockFormat;
  readonly width: number;
  readonly height: number;
  /** Blocks of each level, largest first, down to 1 × 1. */
  readonly levels: Uint8Array[];
}

export interface TextureVariantResult {
  readonly variants: BuiltVariant[];
  /** The formats the image's usages need from the families asked for. */
  readonly needed: TextureBlockFormat[];
  /** Why the image has none of them, or null. */
  readonly skipped: string | null;
}

const SRGB: readonly TextureUsage[] = ['baseColor', 'emissive', 'specular', 'specularColor'];
const LINEAR: readonly TextureUsage[] = ['occlusion', 'metallicRoughness', 'transmission', 'thickness'];

/** The formats of `families` that serve an image used as `usages`. */
export function neededFormats(usages: readonly TextureUsage[], families: readonly TextureCompressionName[]): TextureBlockFormat[] {
  if (!families.includes('bc')) return [];
  const out: TextureBlockFormat[] = [];
  if (usages.some((u) => SRGB.includes(u))) out.push('bc7-rgba-unorm-srgb');
  if (usages.some((u) => LINEAR.includes(u))) out.push('bc7-rgba-unorm');
  if (usages.includes('normal')) out.push('bc5-rg-unorm');
  return out;
}

/** The variants an encoded image needs for `usages`, or why it gets none. */
export function buildTextureVariants(
  image: { readonly bytes: Uint8Array; readonly mimeType: string; readonly width: number; readonly height: number },
  usages: readonly TextureUsage[],
  families: readonly TextureCompressionName[],
): TextureVariantResult {
  const needed = neededFormats(usages, families);
  if (needed.length === 0) return { variants: [], needed, skipped: null };
  if (image.mimeType !== 'image/png') {
    return { variants: [], needed, skipped: `a ${image.mimeType.slice(6).toUpperCase()} image; variants are made from PNG images` };
  }
  if (image.width % 4 !== 0 || image.height % 4 !== 0) {
    return { variants: [], needed, skipped: `${image.width} × ${image.height} is not a whole number of 4 × 4 blocks` };
  }
  let pixels;
  try {
    pixels = decodePngPixels(image.bytes);
  } catch (e) {
    return { variants: [], needed, skipped: (e as Error).message };
  }
  const variants = needed.map((format): BuiltVariant => {
    const chain = mipChain(pixels.rgba, pixels.width, pixels.height, format === 'bc7-rgba-unorm-srgb');
    const encode = format === 'bc5-rg-unorm' ? encodeBc5 : encodeBc7;
    return { format, width: pixels.width, height: pixels.height, levels: chain.map((l) => encode(l.rgba, l.width, l.height)) };
  });
  return { variants, needed, skipped: null };
}
