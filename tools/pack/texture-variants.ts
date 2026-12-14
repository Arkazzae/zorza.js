// GPU-native variants of a pack's textures (TocTexture.variants): what an image needs for the ways the pack's
// materials sample it, made from its pixels with the block encoders (bc.ts) over the mip chain the engine would make
// (mips.ts). The reader loads one in place of the image on a device that samples its format (chooseTextureVariant).
//
//   sRGB colour (base colour, emissive, specular)          → bc7-rgba-unorm-srgb, mips filtered in linear light
//   linear data (occlusion, metallic-roughness, transmission, thickness, the coat's strength and roughness)
//                                                          → bc7-rgba-unorm
//   normal map, the base's or the coat's (X and Y; the shader reconstructs Z) → bc5-rg-unorm
//
// Made from PNG sources only: a JPEG or WebP image keeps its image alone, and so does one whose sides are not
// multiples of 4 (a block-compressed texture is a whole number of 4 × 4 blocks). A variant can also be given
// pre-encoded, as a KTX2 file (ktx2.ts, PackInput.textureVariants); it is stored as given and not made here.

import type { TextureBlockFormat, TextureUsage } from '../../src/asset/pack-format.ts';
import { encodeBc5, encodeBc7 } from './bc.ts';
import { requireCodec, type PackCodecs } from './codecs.ts';
import { mipChain, type MipLevel } from './mips.ts';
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
  /** Why the image has none of the formats asked for, or null. */
  readonly skipped: string | null;
}

const SRGB: readonly TextureUsage[] = ['baseColor', 'emissive', 'specular', 'specularColor', 'impostorColor'];
// An impostor's normal atlas keeps its four channels (normal, depth, coverage): BC7, not BC5.
const LINEAR: readonly TextureUsage[] = ['occlusion', 'metallicRoughness', 'transmission', 'thickness', 'clearcoat', 'clearcoatRoughness', 'impostorNormal'];

/** The formats of `families` that serve an image used as `usages`. */
export function neededFormats(usages: readonly TextureUsage[], families: readonly TextureCompressionName[]): TextureBlockFormat[] {
  if (!families.includes('bc')) return [];
  const out: TextureBlockFormat[] = [];
  if (usages.some((u) => SRGB.includes(u))) out.push('bc7-rgba-unorm-srgb');
  if (usages.some((u) => LINEAR.includes(u))) out.push('bc7-rgba-unorm');
  if (usages.includes('normal') || usages.includes('clearcoatNormal')) out.push('bc5-rg-unorm');
  return out;
}

/** Makes the mip chain of a variant: mipChain's by default; an impostor atlas has its own (impostor.ts impostorMipChain). */
export type MipChainBuilder = (rgba: Uint8Array, width: number, height: number, srgb: boolean) => MipLevel[];

/** Variants of an encoded image in `formats`, or why it gets none. A PNG image is decoded with the inflate codec. */
export function buildTextureVariants(
  image: { readonly bytes: Uint8Array; readonly mimeType: string; readonly width: number; readonly height: number },
  formats: readonly TextureBlockFormat[],
  codecs: PackCodecs,
  chainOf: MipChainBuilder = mipChain,
): TextureVariantResult {
  if (formats.length === 0) return { variants: [], skipped: null };
  if (image.mimeType !== 'image/png') {
    return { variants: [], skipped: `a ${image.mimeType.slice(6).toUpperCase()} image; variants are made from PNG images` };
  }
  if (image.width % 4 !== 0 || image.height % 4 !== 0) {
    return { variants: [], skipped: `${image.width} × ${image.height} is not a whole number of 4 × 4 blocks` };
  }
  // Resolved outside the try: a missing decoder is a refusal, not a reason to store the image alone.
  const inflate = requireCodec(codecs, 'inflate', 'a block-compressed variant made from a PNG image');
  let pixels;
  try {
    pixels = decodePngPixels(image.bytes, inflate);
  } catch (e) {
    return { variants: [], skipped: (e as Error).message };
  }
  const variants = formats.map((format): BuiltVariant => {
    const chain = chainOf(pixels.rgba, pixels.width, pixels.height, format === 'bc7-rgba-unorm-srgb');
    const encode = format === 'bc5-rg-unorm' ? encodeBc5 : encodeBc7;
    return { format, width: pixels.width, height: pixels.height, levels: chain.map((l) => encode(l.rgba, l.width, l.height)) };
  });
  return { variants, skipped: null };
}
