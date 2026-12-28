// Texture sources (TextureDesc.image, bytes and compressed): which kind each description gives, checked before anything is
// decoded or created, and the bytes a source of pixels in memory uploads. Pure and duck-typed, so it runs under Node;
// the steps that need a browser (decoding, reading a canvas, shrinking) are decodeTextures' (texture-decode.ts).

import { fail } from '../core/assert.ts';
import type { CompressedLevels } from '../gpu/texture-levels.ts';
import type { TextureDesc, TexturePixels } from '../scene-contract/content-types.ts';

/**
 * How a texture reaches the GPU. 'pixels' (ImageData or TexturePixels): writeTexture, byte for byte. 'canvas':
 * read through createImageBitmap with premultiplyAlpha and colorSpaceConversion 'none', then as a bitmap.
 * 'bitmap': copyExternalImageToTexture. 'bytes': decoded by the browser into a bitmap. 'compressed': block-compressed
 * levels, written as they are; their levels and format are checked with the block-format code (texture-blocks.ts),
 * which only content that has such a texture loads.
 */
export type TextureSourceKind = 'pixels' | 'canvas' | 'bitmap' | 'bytes' | 'compressed';

/**
 * The kind of a texture's source; fails, naming the texture, on a description no upload path can take. Compressed
 * levels are checked here for their shape only: decodeTextures checks the levels themselves (BlockKit.check).
 */
export function textureSourceKind(t: TextureDesc): TextureSourceKind {
  const where = `texture ${t.name}`;
  if (t.resize !== undefined && typeof t.resize !== 'boolean') fail(`${where}: resize must be true or false`);
  const image: unknown = t.image;
  const hasBytes = t.bytes !== undefined && t.bytes !== null;
  const compressed: unknown = t.compressed;
  if (compressed !== undefined && compressed !== null) {
    if ((image !== undefined && image !== null) || hasBytes) fail(`${where}: give one of image, bytes or compressed`);
    if (t.mime !== undefined) fail(`${where}: mime is only used with encoded bytes`);
    if (typeof compressed !== 'object' || !Array.isArray((compressed as CompressedLevels).levels)) {
      fail(`${where}: compressed must be { format, width, height, levels }`);
    }
    return 'compressed';
  }
  if (image !== undefined && image !== null) {
    if (hasBytes) fail(`${where}: give image or bytes, not both`);
    if (t.mime !== undefined) fail(`${where}: mime is only used with encoded bytes`);
    if (typeof image !== 'object') fail(`${where}: image must be an ImageBitmap, a canvas, ImageData or { width, height, data }`);
    const o = image as Record<string, unknown>;
    if ('data' in o) {
      checkPixels(where, o);
      return 'pixels';
    }
    const kind = typeof o.getContext === 'function' ? 'canvas' : typeof o.close === 'function' ? 'bitmap' : null;
    if (kind === null) fail(`${where}: image must be an ImageBitmap, a canvas, ImageData or { width, height, data }`);
    // A canvas or bitmap of no pixels would otherwise surface as a WebGPU validation error that names nothing.
    if (!(Number(o.width) >= 1 && Number(o.height) >= 1)) fail(`${where}: the ${kind} is ${String(o.width)} × ${String(o.height)}; it needs at least one pixel`);
    return kind as TextureSourceKind;
  }
  if (hasBytes) {
    if (!(t.bytes instanceof Uint8Array) || t.bytes.length === 0) fail(`${where}: bytes must be a non-empty Uint8Array`);
    if (typeof t.mime !== 'string' || t.mime === '') fail(`${where}: bytes need a mime type`);
    return 'bytes';
  }
  return fail(`${where}: needs image, bytes + mime, or compressed`);
}

function checkPixels(where: string, p: Record<string, unknown>): void {
  const { width, height, data } = p;
  if (!(Number.isInteger(width) && (width as number) >= 1 && Number.isInteger(height) && (height as number) >= 1)) {
    fail(`${where}: width and height must be whole numbers of at least 1 (got ${String(width)} × ${String(height)})`);
  }
  if (!(data instanceof Uint8Array || data instanceof Uint8ClampedArray)) {
    fail(`${where}: data must be a Uint8Array or Uint8ClampedArray of RGBA bytes`);
  }
  const need = (width as number) * (height as number) * 4;
  if (data.length !== need) fail(`${where}: data holds ${data.length} bytes; ${String(width)} × ${String(height)} RGBA needs ${need}`);
  // ImageData from a display-p3 canvas holds P3 values, which no slot reads: colour slots take sRGB, data slots raw bytes.
  const colorSpace = p.colorSpace;
  if (colorSpace !== undefined && colorSpace !== 'srgb') {
    fail(`${where}: the ImageData is in the ${String(colorSpace)} colour space; read it with getImageData(x, y, w, h, { colorSpace: 'srgb' })`);
  }
}

/** True for ImageData and TexturePixels (the 'pixels' kind), as opposed to a bitmap or a canvas. */
export function isPixels(source: object): source is TexturePixels {
  return 'data' in source;
}

/**
 * Whether a description gives block-compressed levels (TextureDesc.compressed), from the description alone: what the
 * renderers decide by, before the texture upload is loaded, whether to load the block-format code beside it.
 */
export function hasBlocks(t: TextureDesc): boolean {
  return t.compressed !== undefined && t.compressed !== null;
}

/** Whether a source is block-compressed levels (TextureDesc.compressed). */
export function isCompressed(source: object): source is CompressedLevels {
  return 'levels' in source;
}

/**
 * The size a source of `width` × `height` is uploaded at when it is larger than `maxSize` on its longer side (the
 * tier's textureMaxSize): scaled to fit, as uploadTextures has always shrunk bitmaps; null when it fits. The sides are
 * multiples of `step` texels: whole blocks for a picture to compress, which `maxSize`, a power of two, is too.
 */
export function fitSize(width: number, height: number, maxSize: number, step = 1): [number, number] | null {
  const longest = Math.max(width, height);
  if (longest <= maxSize) return null;
  const s = maxSize / longest / step;
  return [Math.max(1, Math.round(width * s)) * step, Math.max(1, Math.round(height * s)) * step];
}

/** Bytes per texel of the formats a material texture is created in. */
export function texelSize(format: GPUTextureFormat): number {
  return format === 'rg8unorm' ? 2 : 4;
}

/**
 * The bytes a source of pixels uploads to a texture of `format` (rows of width × texelSize(format) bytes): its own
 * RGBA bytes, not copied, or for rg8unorm (normal maps) the R and G bytes of each texel, in a new array.
 */
export function texelBytes(p: TexturePixels, format: GPUTextureFormat): Uint8Array {
  const src = p.data;
  if (format !== 'rg8unorm') return src instanceof Uint8Array ? src : new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
  const n = p.width * p.height;
  const out = new Uint8Array(n * 2);
  for (let i = 0; i < n; i++) {
    out[i * 2] = src[i * 4];
    out[i * 2 + 1] = src[i * 4 + 1];
  }
  return out;
}
