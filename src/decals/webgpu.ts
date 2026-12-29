// Decals on the WebGPU renderer: the half of `zorzajs/decals` (index.ts) that createDecals loads.
//
// A scene with decals draws with a frame set of its own (FRAME_DECALS, render/frame-extension.ts). Its forward modules
// carry the decal edit (shaders/decals.wgsl.ts) and its group 0 two more bindings, the pool's buffer and the texture
// array, so nothing about a material, a mesh or a draw list changes.

import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import type { FrameTime } from '../render/backend.ts';
import { extendFrame, type FrameExtension } from '../render/frame-extension.ts';
import type { Renderer, RenderScene } from '../render/renderer.ts';
import { DECAL_DATA_BINDING, DECAL_MAPS_BINDING, decalsWgsl } from '../../shaders/decals.wgsl.ts';
import type { DecalTextures } from './images.ts';
import type { DecalPool } from './pool.ts';

/** The frame set bit of a scene with decals, above the sets the renderer chooses (forward-frame.ts, lamp-bits.ts). */
export const FRAME_DECALS = 1 << 20;

/**
 * The modules the edit leaves alone: exact glass and volume fading have targets and group layouts of their own, and
 * a mark does not belong on glass.
 */
function takesDecals(label: string): boolean {
  return !(label.includes('.glass') && !label.includes('.fallback')) && !label.includes('.volume-fade');
}

let extension: FrameExtension | undefined;

/** Built at the first call: the stage constants are the browser's. */
function decalExtension(): FrameExtension {
  return extension ??= {
    bit: FRAME_DECALS, name: 'decals', label: 'the decals',
    bindings: [
      { binding: DECAL_DATA_BINDING, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: DECAL_MAPS_BINDING, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    ],
    module: (label, code) => takesDecals(label) ? decalsWgsl(code) : null,
    // A blended surface takes no decal.
    pipeline: (d) => {
      const fragment = d.fragment!;
      if ([...fragment.targets][0]?.blend === undefined) return d;
      return { ...d, fragment: { ...fragment, constants: { ...fragment.constants, DECALS: 0 } } };
    },
  };
}

/** Gives `scene` its decal pipelines, buffers and frame hook. A load step. */
export async function attachWebGpuDecals(r: Renderer, scene: RenderScene, time: FrameTime, pool: DecalPool, textures: DecalTextures): Promise<void> {
  const device = r.device;
  let buffer: GPUBuffer;
  await extendFrame(r, scene, decalExtension(), () => {
    buffer = createBuffer(device, scene.mem, 'decals', pool.data.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const { size, layers, levels } = textures;
    const maps = createTexture(device, scene.mem, {
      label: 'decal maps', size: [size, size, layers], mipLevelCount: levels.length, format: 'rgba8unorm-srgb',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    levels.forEach((bytes, level) => {
      const side = size >> level;
      device.queue.writeTexture({ texture: maps, mipLevel: level }, bytes, { bytesPerRow: side * 4, rowsPerImage: side }, [side, side, layers]);
    });
    return [{ binding: DECAL_DATA_BINDING, resource: { buffer } }, { binding: DECAL_MAPS_BINDING, resource: maps.createView({ dimension: '2d-array' }) }];
  }, 'createDecals', 'one sampled texture and one storage buffer');
  const queue = device.queue;
  scene.decals = (camera, view) => {
    pool.prepare(camera, time.time, view === undefined ? camera.mask : view.mask);
    const from = pool.changed[0], to = pool.changed[1];
    if (to > from) queue.writeBuffer(buffer, from * 4, pool.data, from, to - from);
  };
}
