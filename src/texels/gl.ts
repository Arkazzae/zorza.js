// zorzajs/texels on WebGL 2: a TEXTURE_3D or TEXTURE_2D_ARRAY given its levels as the CPU made them, as on WebGPU, and
// written layer by layer.

import { checkSceneOpen } from '../render/backend.ts';
import type { Gl } from '../gpu/gl.ts';
import type { GlTexture, GpuMemory } from '../gpu/resources.ts';
import { createGlTexture } from '../gpu/resources-gl.ts';
import { checkTexels, layerLevels, TEXEL_FORMATS, type CheckedTexels, type LayerWriter, type TexelLevel } from '../render/typed-textures.ts';
import type { TextureDesc } from '../scene-contract/content-types.ts';

const GL_TEXELS = {
  r8unorm: ['R8', 'RED', 'UNSIGNED_BYTE'],
  rg8unorm: ['RG8', 'RG', 'UNSIGNED_BYTE'],
  rgba8unorm: ['RGBA8', 'RGBA', 'UNSIGNED_BYTE'],
  'rgba8unorm-srgb': ['SRGB8_ALPHA8', 'RGBA', 'UNSIGNED_BYTE'],
  r16float: ['R16F', 'RED', 'HALF_FLOAT'],
  rg16float: ['RG16F', 'RG', 'HALF_FLOAT'],
  rgba16float: ['RGBA16F', 'RGBA', 'HALF_FLOAT'],
} as const;

/** Writes `level` at slice or layer `z` of mip `mip` of the texture bound to `target`. Rows are tightly packed. */
function write(gl: WebGL2RenderingContext, target: GLenum, t: CheckedTexels, mip: number, z: number, level: TexelLevel): void {
  const [, format, type] = GL_TEXELS[t.format];
  gl.texSubImage3D(target, mip, 0, 0, z, level.width, level.height, level.depth, gl[format], gl[type], level.data);
}

/** Unpack state a layer write needs, whatever the upload before it left. */
function unpack(gl: WebGL2RenderingContext): void {
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
}

export function createGlTypedTexture(record: Gl, mem: GpuMemory, name: string, desc: TextureDesc): GlTexture {
  const gl = record.gl;
  const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  const t = checkTexels(name, desc, {
    max3d: gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number, max2d: limit,
    maxLayers: gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number,
  });
  const target = t.dimension === '3d' ? gl.TEXTURE_3D : gl.TEXTURE_2D_ARRAY;
  const texture = createGlTexture(record, mem, {
    label: t.name, width: t.width, height: t.height, layers: t.depth, target, levels: t.levels.length,
    internalFormat: gl[GL_TEXELS[t.format][0]], bytesPerTexel: TEXEL_FORMATS[t.format].bytesPerTexel,
  });
  unpack(gl);
  for (const [mip, level] of t.levels.entries()) write(gl, target, t, mip, 0, level);
  gl.bindTexture(target, null);
  const writer: LayerWriter & { readonly target: GLenum } = {
    target,
    writeLayer(layer, data) {
      checkSceneOpen(mem, 'writeTextureLayer');
      const levels = layerLevels(t, layer, data);
      // Binds on a unit of its own would disturb nothing: every draw binds its textures again.
      gl.bindTexture(target, texture.handle);
      unpack(gl);
      for (const [mip, level] of levels.entries()) write(gl, target, t, mip, layer, level);
      gl.bindTexture(target, null);
    },
  };
  // sampledAs: a material slot takes a texture whose sampled format is its own, which no typed texture's is.
  return Object.assign(texture, writer, { sampledAs: 'a typed texture' });
}
