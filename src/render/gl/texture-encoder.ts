// Loads the WebGL 2 block encoder (texture-compress.ts) with the block-texture code (../texture-blocks.ts), for a load
// whose pictures ask to be compressed (TextureOptions.compress), as ../texture-encoder-webgpu.ts does on WebGPU.

import type { Gl } from '../../gpu/gl.ts';
import type { GpuMemory } from '../../gpu/resources.ts';
import type { ResolvedTexture } from '../content-defaults.ts';
import type { BlockSession, GlCompressed } from '../texture-compress.ts';

/** Starts a load of `descs` into `mem`: the pictures that ask are checked and their programs issued. */
export async function startBlocks(record: Gl, mem: GpuMemory, descs: readonly ResolvedTexture[]): Promise<BlockSession<GlCompressed>> {
  const [kit, encoder] = await Promise.all([import('../texture-blocks.ts'), import('./texture-compress.ts')]);
  return encoder.startGlBlockSession(kit, record, mem, descs);
}
