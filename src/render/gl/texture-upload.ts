// Loaded only for textured scenes, view targets, lightmaps or editable content.
import type { TextureDecoder } from '../texture-decode.ts';
import { checkSceneOpen } from '../backend.ts';
import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import { mipCount, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import type { ResolvedTexture } from '../content-defaults.ts';
import type { LightmapSetDesc } from '../../scene-contract/content-types.ts';
import { hasBlocks, isCompressed, isPixels, texelBytes } from '../texture-sources.ts';
import { createGlViewTarget } from './view-target.ts';
import type { GlSceneHost } from './scene.ts';

/** Uploads a checked lightmap set (checkLightmapSet) as one RGBA16F 2D array of half floats, rows as given. */
export function uploadGlLightmaps(record: Gl, mem: GpuMemory, set: LightmapSetDesc): GlTexture {
  const gl = record.gl, layers = set.layersPerAtlas * set.atlasCount;
  const texture = createGlTexture(record, mem, {
    label: 'lightmaps', width: set.width, height: set.height, layers, target: gl.TEXTURE_2D_ARRAY, internalFormat: gl.RGBA16F, bytesPerTexel: 8,
  });
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, set.width, set.height, layers, gl.RGBA, gl.HALF_FLOAT, set.data);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  return texture;
}

const GL_FORMATS: Readonly<Record<string, readonly [internal: 'SRGB8_ALPHA8' | 'RG8' | 'RGBA8', format: 'RGBA' | 'RG', bytes: number]>> = {
  'rgba8unorm-srgb': ['SRGB8_ALPHA8', 'RGBA', 4],
  'rg8unorm': ['RG8', 'RG', 2],
  'rgba8unorm': ['RGBA8', 'RGBA', 4],
};

/** The block-compressed texture code (texture-blocks.ts), which only content that has such a texture loads. */
export type GlBlocks = typeof import('../texture-blocks.ts');

/**
 * Decodes and uploads `descs` (texture-decode.ts decodeTextures), as a build does its content's and a scene edit its own.
 * `blocks` is the block-compressed texture code the caller requested beside this module; without it, it is loaded
 * here when a description gives compressed levels.
 */
export async function uploadGlTextureList(
  host: GlSceneHost, mem: GpuMemory, descs: readonly ResolvedTexture[], decoder?: Promise<TextureDecoder>, blocks?: Promise<GlBlocks> | null,
): Promise<{ textures: GlTexture[]; formats: readonly GPUTextureFormat[] }> {
  const caps = host.record.caps;
  // View targets (TextureDesc.target) have no pixels: a float texture camera views copy their colour into (gl/views-gl.ts).
  const isTarget = (t: ResolvedTexture): boolean => t.target !== undefined;
  const plain = descs.some(isTarget) ? descs.filter((t) => !isTarget(t)) : descs;
  const [decode, kit] = plain.length === 0 ? [null, null] : await Promise.all([
    decoder ?? import('../texture-decode.ts'), blocks !== undefined ? blocks : plain.some(hasBlocks) ? import('../texture-blocks.ts') : null,
  ]);
  const decoded = decode === null ? { sources: [], formats: [], samples: [] }
    : await decode.decodeTextures(plain, host.textureMaxSize, caps.maxTextureSize, kit === null ? null : kit.glBlockKit(caps));
  try {
    checkSceneOpen(mem, 'scene textures');
    let next = 0;
    const sources = descs.map((t) => (isTarget(t) ? null : decoded.sources[next++]));
    next = 0;
    const formats = descs.map((t): GPUTextureFormat => (isTarget(t) ? 'rgba16float' : decoded.formats[next++]));
    next = 0;
    const samples = descs.map((t) => (isTarget(t) ? undefined : decoded.samples[next++]));
    const gl = host.record.gl;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    const textures = descs.map((t, i) => {
      if (isTarget(t)) return createGlViewTarget(host.record, mem, t, !host.programs.rangeCompressed);
      const source = sources[i]!, format = formats[i];
      // Block-compressed levels arrive with their mips: written as they are (createGlCompressedTexture binds it), with
      // the format of the slot their use fills.
      if (isCompressed(source)) return kit!.createGlCompressedTexture(host.record, mem, t.name, source, samples[i]);
      const [internal, upload, bytes] = GL_FORMATS[format] ?? fail(`texture ${t.name}: format ${format} has no WebGL 2 upload`);
      const { width, height } = source;
      const levels = t.mipmaps === false ? 1 : mipCount(width, height);
      const texture = createGlTexture(host.record, mem, { label: t.name, width, height, internalFormat: gl[internal], bytesPerTexel: bytes, levels });
      if (isPixels(source)) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl[upload], gl.UNSIGNED_BYTE, texelBytes(source, format));
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl[upload], gl.UNSIGNED_BYTE, source);
      }
      if (levels > 1) gl.generateMipmap(gl.TEXTURE_2D);
      return texture;
    });
    return { textures, formats };
  } finally {
    for (let i = 0; i < plain.length; i++) {
      const source = decoded.sources[i];
      if (source !== plain[i].image && !isPixels(source) && !isCompressed(source)) source.close();
    }
  }
}
