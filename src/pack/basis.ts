// A KHR_texture_basisu image to pixels: the packer reads a texture whose source is a KTX2 file of Basis Universal data
// (basis-ktx2.ts) and decodes its level 0 with uastc.ts or etc1s.ts, so the texture then takes the same path as a PNG
// one (materials.ts): the packer stores it as a PNG it writes and makes its mips and block variants from these pixels.
// The decoders run only in the packer, never in the engine.
//
// The pixels are the texture's channels as the KTX specification names them, in RGBA8:
//   UASTC RGB, ETC1S RGB                 (r, g, b, 255)
//   UASTC RGBA, ETC1S RGB + AAA          (r, g, b, a): ETC1S alpha is the second slice's value (etc1s.ts)
//   UASTC RRR, ETC1S RRR                 (r, 0, 0, 255)
//   UASTC RG, UASTC RRRG, ETC1S RRR+GGG  (r, g, 0, 255): RRRG's green is its alpha, ETC1S's the second slice's value
// A channel the texture does not have reads 0, and a missing alpha 255, as the KTX specification's KTXswizzle section
// asks; then KTXswizzle and KTXorientation, if the file has them, are applied (the glTF extension asks for 'rgba' and
// 'rd', which change nothing). So a two-channel normal map gives X in red and Y in green, which the engine's shaders
// read (they rebuild Z), and a one-channel occlusion texture gives it in red, which they read.
//
// Colour space. The texels are stored as they decode: the pack's colour space comes from how its materials use the
// image (materials.ts colorSpaceOf), as for a PNG. UASTC endpoints are widened by bit replication for every texture
// (UASTC_SRGB_WIDENING).

import type { PackCodecs } from './codecs.ts';
import { GlbError } from './glb.ts';
import {
  ETC1S_GGG, ETC1S_RRR, UASTC_RG, UASTC_RGB, UASTC_RRR, UASTC_RRRG, readBasisKtx2, uastcBlocks, type BasisKtx2,
} from './basis-ktx2.ts';
import { decodeEtc1s, readEtc1sGlobal } from './etc1s.ts';
import { decodeUastc } from './uastc.ts';

/**
 * Whether an sRGB UASTC texture is decoded with the UASTC chapter's sRGB widening, (e << 8) | 0x80, instead of bit
 * replication. The chapter widens with 0x80 "if sRGB conversion is enabled" and does not say whether a decode to RGBA8
 * is one; the reference tool replicates for every texture, and so does the packer (the two then agree exactly). The
 * same question is open for ASTC's sRGB blocks (astc-decode.ts, its note on how sRGB widens): an exact UASTC to ASTC
 * transcode is decoded by the device, which a GPU check settles. If the device widens with 0x80, set this true, so the
 * stored image and an ASTC variant of the same texture agree texel for texel.
 */
export const UASTC_SRGB_WIDENING = false;

/** A decoded image: level 0 of the texture, RGBA8, rows top to bottom. */
export interface BasisImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly encoding: BasisKtx2['encoding'];
  /** The file's transfer function is sRGB. */
  readonly srgb: boolean;
}

/**
 * The texture's channels (see the top) from what its decoder gives: for UASTC the block's RGBA; for ETC1S the first
 * slice's RGB with the second slice's value in alpha. In place.
 */
export function basisChannels(rgba: Uint8Array, k: Pick<BasisKtx2, 'encoding' | 'channels'>): Uint8Array {
  const c = k.channels;
  const opaque = k.encoding === 'uastc' ? c[0] === UASTC_RGB : c.length === 1 && c[0] !== ETC1S_RRR;
  const red = k.encoding === 'uastc' ? c[0] === UASTC_RRR : c.length === 1 && c[0] === ETC1S_RRR;
  const redGreen = k.encoding === 'uastc' ? c[0] === UASTC_RG || c[0] === UASTC_RRRG : c[1] === ETC1S_GGG;
  // RRRG's green, and the green slice of ETC1S, is in alpha.
  const greenFromAlpha = (k.encoding === 'uastc' && c[0] === UASTC_RRRG) || (k.encoding === 'etc1s' && c[1] === ETC1S_GGG);
  for (let i = 0; i < rgba.length; i += 4) {
    if (red) { rgba[i + 1] = 0; rgba[i + 2] = 0; rgba[i + 3] = 255; }
    else if (redGreen) { if (greenFromAlpha) rgba[i + 1] = rgba[i + 3]; rgba[i + 2] = 0; rgba[i + 3] = 255; }
    else if (opaque) rgba[i + 3] = 255;
  }
  return rgba;
}

/** KTXswizzle applied to RGBA8 pixels, in place: each output channel from a channel, 0 or 1. */
function swizzle(rgba: Uint8Array, s: string): void {
  if (s === 'rgba') return;
  const from = [...s].map((ch) => 'rgba01'.indexOf(ch));
  const px = new Uint8Array(6);
  px[5] = 255;
  for (let i = 0; i < rgba.length; i += 4) {
    px.set(rgba.subarray(i, i + 4));
    for (let c = 0; c < 4; c++) rgba[i + c] = px[from[c]];
  }
}

/** The pixels in 'rd' orientation (rows top to bottom, left to right) from `orientation`'s. */
function orient(rgba: Uint8Array, width: number, height: number, orientation: string): Uint8Array {
  if (orientation === 'rd') return rgba;
  const out = new Uint8Array(rgba.length), flipX = orientation[0] === 'l', flipY = orientation[1] === 'u';
  for (let y = 0; y < height; y++) {
    const sy = flipY ? height - 1 - y : y;
    for (let x = 0; x < width; x++) {
      const sx = flipX ? width - 1 - x : x, o = (y * width + x) * 4, so = (sy * width + sx) * 4;
      out[o] = rgba[so]; out[o + 1] = rgba[so + 1]; out[o + 2] = rgba[so + 2]; out[o + 3] = rgba[so + 3];
    }
  }
  return out;
}

/**
 * Level 0 of a KTX2 Basis Universal file as RGBA8 pixels (see the top). `where` names the image in a refusal, which is
 * a GlbError; supercompressed levels go through `codecs`. `charge` is told the bytes of the pixels before anything is
 * decompressed or decoded, and may refuse them (materials.ts charges them to the GLB's budget).
 */
export function decodeBasisImage(bytes: Uint8Array, where: string, codecs: PackCodecs, charge?: (bytes: number) => void): BasisImage {
  const k = readBasisKtx2(bytes, where);
  const { width, height } = k.levels[0];
  charge?.(width * height * 4);
  const fail = (message: string): never => {
    throw new GlbError(`${where}: ${message}`);
  };
  let rgba: Uint8Array;
  if (k.encoding === 'uastc') rgba = decodeUastc(uastcBlocks(k, 0, codecs, where), width, height, k.srgb && UASTC_SRGB_WIDENING);
  else rgba = decodeEtc1s(readEtc1sGlobal(k.globalData, k.levels.length, fail), k.levels[0].bytes, 0, width, height, k.channels.length, fail);
  basisChannels(rgba, k);
  swizzle(rgba, k.swizzle);
  return { width, height, rgba: orient(rgba, width, height, k.orientation), encoding: k.encoding, srgb: k.srgb };
}
