// A volume hook on WebGPU: group 1 of its box's march (the block, then a texture and its sampler for each name).

import { fail } from '../core/assert.ts';
import { bindGroupLayout, type PipelineCache } from '../gpu/pipeline-cache.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import type { GpuMedium, VolumeHookScene } from '../render/volume-hook.ts';
import { BLOCK_FLOATS, mediumWgsl } from './compose.ts';
import type { HeldTextures } from '../render/texture-holders.ts';
import { sceneTextureOf, writeMediumBlock, type MediumDefinition, type MediumState } from './definition.ts';

const FRAGMENT = 2;

export function gpuMedium(def: MediumDefinition, state: MediumState, cache: PipelineCache, scene: VolumeHookScene<GPUTexture>): GpuMedium {
  const { device } = cache;
  for (const t of def.textures) {
    const texture = sceneTextureOf(def, t, scene);
    // A typed array of one layer is a 2D texture to the API too.
    const fits = t.dimension === '3d' ? texture.dimension === '3d'
      : texture.dimension === '2d' && (t.dimension === '2d-array' || texture.depthOrArrayLayers === 1);
    if (!fits) fail(`volume hook ${def.name}: textures.${t.name} is texture ${t.index}, which is not a ${t.dimension} texture`);
  }
  const entries: GPUBindGroupLayoutEntry[] = [{ binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } }];
  def.textures.forEach((t, k) => entries.push(
    { binding: 1 + 2 * k, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: t.dimension } },
    { binding: 2 + 2 * k, visibility: FRAGMENT, sampler: { type: 'filtering' } },
  ));
  const layout = bindGroupLayout(cache, `volume.hook.${def.id}`, entries);
  return {
    layout,
    wgsl: (march) => mediumWgsl(march, def.wgsl, def.params, def.textures),
    bind(memory: GpuMemory) {
      const held = (scene.textures as HeldTextures).holders ??= [];
      for (const t of def.textures) held.push({ texture: t.index, what: `volume hook ${def.name}`, follows: true });
      const block = new Float32Array(BLOCK_FLOATS);
      const buffer = createBuffer(device, memory, `volume hook ${def.name}`, block.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const samplers = def.textures.map((t) => {
        const addressMode: GPUAddressMode = t.repeat ? 'repeat' : 'clamp-to-edge';
        return device.createSampler({
          label: `volume hook ${t.name}`, magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
          addressModeU: addressMode, addressModeV: addressMode, addressModeW: addressMode,
        });
      });
      // The group holds views of these: made again if a scene edit replaces one.
      const bound = new Array<GPUTexture | undefined>(def.textures.length);
      let group: GPUBindGroup | null = null;
      return (pass, frame, box) => {
        for (let k = 0; k < bound.length; k++) if (bound[k] !== scene.textures[def.textures[k].index]) group = null;
        if (group === null) {
          const made: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer } }];
          for (let k = 0; k < bound.length; k++) {
            const texture = bound[k] = sceneTextureOf(def, def.textures[k], scene);
            made.push({ binding: 1 + 2 * k, resource: texture.createView({ dimension: def.textures[k].dimension }) }, { binding: 2 + 2 * k, resource: samplers[k] });
          }
          group = device.createBindGroup({ label: `volume hook ${def.name}`, layout, entries: made });
        }
        writeMediumBlock(block, state, frame, box);
        device.queue.writeBuffer(buffer, 0, block);
        pass.setBindGroup(1, group);
      };
    },
  };
}
