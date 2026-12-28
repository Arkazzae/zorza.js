// Loaded only for textured scenes, view targets, lightmaps or editable content.
import { checkSceneOpen } from '../backend.ts';
import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import { mipCount, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import type { ResolvedTexture } from '../content-defaults.ts';
import type { LightmapSetDesc } from '../../scene-contract/content-types.ts';
import { type TextureDecoder, decodeTextures, hasBlocks, isCompressed, isPixels, texelBytes } from '../texture-decode.ts';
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
  // Typed textures (TextureDesc.texels) have no picture either: zorzajs/texels, whose descriptions carry the code,
  // makes them.
  const isEmpty = (t: ResolvedTexture) => t.target ?? t.texels;
  const plain = descs.filter((t) => !isEmpty(t));
  // The block encoder, for pictures to compress only (TextureOptions.compress): its programs compile while they decode.
  const encoder = descs.some((t) => t.compress && !t.compressed) ? import('./texture-encoder.ts').then((m) => m.startBlocks(host.record, mem, descs)) : null;
  encoder?.catch(() => {}); // awaited below
  const [decode, kit] = await Promise.all([
    decoder ?? { decodeTextures }, blocks !== undefined ? blocks : plain.some(hasBlocks) ? import('../texture-blocks.ts') : null,
  ]);
  const decoded = await decode.decodeTextures(plain, host.textureMaxSize, caps.maxTextureSize, kit === null ? null : kit.glBlockKit(caps));
  try {
    const session = await encoder;
    checkSceneOpen(mem, 'scene textures');
    // One entry for each description, as `decoded` has for those that are no targets.
    const placed = <T, N>(list: readonly T[], target: N): (T | N)[] => { let next = 0; return descs.map((t) => (isEmpty(t) ? target : list[next++])); };
    const sources = placed(decoded.sources, null), formats = placed<GPUTextureFormat, GPUTextureFormat>(decoded.formats, 'rgba16float');
    const samples = placed(decoded.samples, undefined);
    const gl = host.record.gl;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    const textures = descs.map((t, i) => {
      if (isEmpty(t)) return (t.texels?.make ?? createGlViewTarget)(host.record, mem, t, !host.programs.rangeCompressed) as GlTexture;
      const source = sources[i]!, format = formats[i];
      // Block-compressed levels arrive with their mips: written as they are (createGlCompressedTexture binds it), with
      // the format of the slot their use fills.
      if (isCompressed(source)) return kit!.createGlCompressedTexture(host.record, mem, t.name, source, samples[i]);
      const compressed = session?.add(t, source, format);
      if (compressed) {
        formats[i] = compressed.format;
        return compressed.texture;
      }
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
    await session?.run();
    return { textures, formats };
  } finally {
    for (let i = 0; i < plain.length; i++) {
      const source = decoded.sources[i];
      if (source !== plain[i].image && !isPixels(source) && !isCompressed(source)) source.close();
    }
  }
}
