// A view target's texture on WebGL 2 (TextureDesc.target): what a scene that declares one makes at creation, apart
// from the camera views that draw into it (gl/views-gl.ts), which load with the first view list.

import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import type { GlTexture, GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import type { ResolvedTexture } from '../content-defaults.ts';

/** A view target's texture (TextureDesc.target) on WebGL 2: the scene colour's float format, one level, transparent black. */
export function createGlViewTarget(record: Gl, mem: GpuMemory, t: ResolvedTexture, floatColor: boolean): GlTexture {
  // First: a typed texture written without texelTexture reaches here, with no target.
  if (t.usage !== 'color' && t.usage !== 'emissive') fail(`texture ${t.name}: a view target is sampled as color or emissive, not ${t.usage}; typed textures (texels) are made by texelTexture of zorzajs/texels`);
  const size = t.target!;
  if (!floatColor) fail(`texture ${t.name}: a view target needs float colour targets (EXT_color_buffer_float), which this WebGL 2 context lacks`);
  const limit = record.caps.maxTextureSize;
  if (!(Number.isInteger(size.width) && size.width >= 1 && size.width <= limit && Number.isInteger(size.height) && size.height >= 1 && size.height <= limit)) {
    fail(`texture ${t.name}: view target ${String(size.width)} × ${String(size.height)} is not 1 to ${limit} whole pixels a side`);
  }
  const gl = record.gl;
  const texture = createGlTexture(record, mem, { label: t.name, width: size.width, height: size.height, internalFormat: gl.RGBA16F, bytesPerTexel: 8 }, 'target');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 0);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
}
