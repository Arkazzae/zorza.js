// Loads the WebGPU block encoder (texture-compress-webgpu.ts) with the block-texture code (texture-blocks.ts), for a load
// whose pictures ask to be compressed (TextureOptions.compress). The texture upload imports this file alone, so it names
// one file to fetch and not all the encoder needs. Each backend has its own (gl/texture-encoder.ts): one file for both
// could count on the modules common to both starts only, and a bundler would split the rest of a start for it
// (tools/start-barrels.ts, held by tools/start-ceiling.json and tools/first-frame-ceiling.json).

import type { MipGenerator } from '../gpu/mipmaps.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { ResolvedTexture } from './content-defaults.ts';
import type { BlockSession } from './texture-compress.ts';

/** Starts a load of `descs` into `mem`: the pictures that ask are checked and their pipelines issued. */
export async function startBlocks(device: GPUDevice, mem: GpuMemory, mips: MipGenerator, descs: readonly ResolvedTexture[]): Promise<BlockSession<GPUTexture>> {
  const [kit, encoder] = await Promise.all([import('./texture-blocks.ts'), import('./texture-compress-webgpu.ts')]);
  return encoder.startBlockSession(kit, device, mem, mips, descs);
}
