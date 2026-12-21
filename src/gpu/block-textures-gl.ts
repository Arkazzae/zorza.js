// Block-compressed textures on WebGL 2: immutable storage of the format's internal format, taken from its extension
// object, with every level written as given; the ledger (resources.ts) counts their block bytes. A format's extension
// is enabled (getExtension) when a texture of it is made. Only the WebGL 2 texture upload (render/gl/texture-upload.ts)
// imports this module, so it and the format table (block-formats.ts) arrive with that dynamic import and no start
// downloads them (tools/check-architecture.ts LAZY).

import { EngineError } from '../core/assert.ts';
import { BLOCK_FORMAT_INFO, checkCompressedLevels, compressedBytes, type BlockSupport } from './block-formats.ts';
import type { GlCaps } from './gl.ts';
import type { GlShape } from './resources-gl.ts';
import { COUNT_TEXTURE, checkOpen, record, type GlOwner, type GlTexture, type GpuMemory } from './resources.ts';
import type { BlockFormat, CompressedLevels, TextureSampledAs } from './texture-levels.ts';

/**
 * The WebGL 2 extension a block format needs, with the GlCaps field that reports it: EXT_texture_compression_bptc for
 * BC7, EXT_texture_compression_rgtc for BC5, WEBGL_compressed_texture_astc for ASTC, WEBGL_compressed_texture_etc for
 * ETC2 and EAC.
 */
function extensionOf(format: BlockFormat): readonly [name: string, cap: 'bptc' | 'rgtc' | 'astc' | 'etc2'] {
  const family = BLOCK_FORMAT_INFO[format].family;
  return family === 'astc' ? ['WEBGL_compressed_texture_astc', 'astc'] : family === 'etc2' ? ['WEBGL_compressed_texture_etc', 'etc2']
    : format === 'bc5-rg-unorm' ? ['EXT_texture_compression_rgtc', 'rgtc'] : ['EXT_texture_compression_bptc', 'bptc'];
}

/** ETC2 and EAC internal formats by name on WEBGL_compressed_texture_etc. */
const ETC_ENUMS: Readonly<Record<string, string>> = {
  'etc2-rgb8unorm': 'COMPRESSED_RGB8_ETC2', 'etc2-rgb8unorm-srgb': 'COMPRESSED_SRGB8_ETC2', 'etc2-rgba8unorm': 'COMPRESSED_RGBA8_ETC2_EAC',
  'etc2-rgba8unorm-srgb': 'COMPRESSED_SRGB8_ALPHA8_ETC2_EAC', 'eac-rg11unorm': 'COMPRESSED_RG11_EAC',
};

/**
 * The name of a block format's internal format on its extension object: COMPRESSED_RGBA_ASTC_<W>x<H>_KHR and
 * COMPRESSED_SRGB8_ALPHA8_ASTC_<W>x<H>_KHR for ASTC, the ETC2 and EAC names of WEBGL_compressed_texture_etc, BPTC's
 * and RGTC's for BC.
 */
function enumName(format: BlockFormat): string {
  const f = BLOCK_FORMAT_INFO[format];
  if (f.family === 'astc') return `COMPRESSED_${f.srgb ? 'SRGB8_ALPHA8' : 'RGBA'}_ASTC_${f.blockWidth}x${f.blockHeight}_KHR`;
  if (f.family === 'etc2') return ETC_ENUMS[format];
  return format === 'bc5-rg-unorm' ? 'COMPRESSED_RED_GREEN_RGTC2_EXT' : f.srgb ? 'COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT' : 'COMPRESSED_RGBA_BPTC_UNORM_EXT';
}

/** What a context of `caps` lacks to sample a block format: its extension, or null when the context offers it. */
export function glBlockSupport(caps: GlCaps): BlockSupport {
  return (format) => {
    const [name, cap] = extensionOf(format);
    return caps[cap] ? null : name;
  };
}

/**
 * The GL internal format of a block format, read from its extension object (extensionOf), which this enables, or null
 * when the context does not offer the extension.
 */
export function glBlockFormat(gl: WebGL2RenderingContext, format: BlockFormat): GLenum | null {
  const extension = gl.getExtension(extensionOf(format)[0]) as Record<string, GLenum> | null;
  return extension === null ? null : extension[enumName(format)] ?? null;
}

/**
 * The WebGL 2 counterpart of block-textures-webgpu.ts createCompressedTexture: immutable storage of the block format
 * (texStorage2D) with every level of `src` written by compressedTexSubImage2D, left bound to TEXTURE_2D on the active
 * unit. Throws an EngineError when the context lacks the format's extension. Recorded on it (TextureSampledAs):
 * `sampledAs`, the format of the material slot it was uploaded for, and the bytes its levels took.
 */
export function createGlCompressedTexture(
  owner: GlOwner, mem: GpuMemory, label: string, src: CompressedLevels, sampledAs?: GPUTextureFormat,
): GlTexture & TextureSampledAs {
  checkOpen(mem, label);
  checkCompressedLevels(label, src);
  const gl = owner.gl, internalFormat = glBlockFormat(gl, src.format);
  if (internalFormat === null) {
    throw new EngineError(`${label}: this WebGL 2 context cannot sample ${src.format} textures (no ${extensionOf(src.format)[0]})`);
  }
  const handle = gl.createTexture();
  if (handle === null) throw new EngineError(`${label}: WebGL could not create a texture (context lost?)`);
  gl.bindTexture(gl.TEXTURE_2D, handle);
  gl.texStorage2D(gl.TEXTURE_2D, src.levels.length, internalFormat, src.width, src.height);
  for (let i = 0; i < src.levels.length; i++) {
    const w = Math.max(1, src.width >> i), h = Math.max(1, src.height >> i);
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, i, 0, 0, w, h, internalFormat, src.levels[i]);
  }
  const uploadBytes = compressedBytes(src);
  const texture: GlTexture & TextureSampledAs = {
    label, gl, handle, width: src.width, height: src.height, layers: 1, sampledAs, uploadBytes,
    destroy: () => { if (!owner.lost) gl.deleteTexture(handle); },
  };
  return record(mem, texture, COUNT_TEXTURE, uploadBytes);
}

/** For the memory inspector, as resources-gl.ts watchGlShapes, for block-compressed textures. */
export function watchGlCompressedShapes(shape: GlShape): () => void {
  const create = createGlCompressedTexture;
  // @ts-expect-error a module may reassign its own function declaration (resources.ts watchMemory)
  createGlCompressedTexture = (...args: Parameters<typeof create>): ReturnType<typeof create> => {
    const made = create(...args), src = args[3];
    shape(made, src.format, src.levels.length, 1);
    return made;
  };
  return () => {
    // @ts-expect-error as above
    createGlCompressedTexture = create;
  };
}
