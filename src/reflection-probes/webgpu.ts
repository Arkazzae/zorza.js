// Reflection probes on the WebGPU renderer: the half of `zorzajs/reflection-probes` that createReflectionProbes loads.
//
// A scene with probes draws with a frame set of its own (FRAME_REFLECTIONS, render/frame-extension.ts). Its forward
// modules carry the probe edit (shaders/reflection-probes.wgsl.ts) and its group 0 two more bindings, the table's buffer
// and the array of probes, so nothing about a material, a mesh or a draw list changes.

import { fail } from '../core/assert.ts';
import { bindGroupLayout, createPipelineCache, pipelineLayout, renderPipeline, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import { bakedMaps } from '../render/environment-bake.ts';
import type { Environment } from '../render/environments.ts';
import { extendFrame, type FrameExtension } from '../render/frame-extension.ts';
import type { Renderer, RenderScene } from '../render/renderer.ts';
import { REFLECTION_FILL_WGSL, reflectionProbesWgsl, ROOM_DATA_BINDING, ROOM_PROBES_BINDING } from '../../shaders/reflection-probes.wgsl.ts';
import type { ReflectionAttach, ReflectionHalf } from './create.ts';
import { fillLod, fillTaps } from './fill.ts';
import { reflectionLevels } from './set.ts';

/** The frame set bit of a scene with reflection probes, beside those of forward-frame.ts and the other extensions. */
export const FRAME_REFLECTIONS = 2048;

const FORMAT: GPUTextureFormat = 'rgba16float';
/** Bytes of one fill's uniform: the box's three axes, then the level. */
const FILL_BYTES = 64;

/** What fills a layer of `probes`: one small pass a level, from an environment's cube. */
async function createFill(r: Renderer, scene: RenderScene, probes: GPUTexture, size: number): Promise<ReflectionHalf['fill']> {
  const device = r.device, levels = reflectionLevels(size);
  const cache = createPipelineCache(device);
  const module = shaderModule(cache, 'reflection-fill', REFLECTION_FILL_WGSL);
  const layout = bindGroupLayout(cache, 'reflection-fill', [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true } },
  ]);
  const made = renderPipeline(cache, 'reflection-fill', {
    layout: pipelineLayout(cache, 'reflection-fill', [layout]),
    vertex: { module, entryPoint: 'vs_fill' },
    fragment: { module, entryPoint: 'fs_fill', targets: [{ format: FORMAT }] },
  });
  made.catch(() => {}); // the compilation report comes first
  await shaderChecks(cache);
  const pipeline = await made;
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' });
  // One uniform a level, at the offset alignment every device takes.
  const stride = 256;
  const buffer = createBuffer(device, scene.mem, 'reflection probe fill', levels * stride, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const data = new Float32Array(levels * stride / 4);

  return (slot: number, environment: Environment, axes: Float32Array): void => {
    if (typeof environment !== 'object' || environment === null) fail('reflection probe: give an environment of engine.createEnvironment');
    const binding = r.environments.acquire(environment);
    binding.users--;
    const maps = bakedMaps.get(binding.specular) ?? fail('reflection probe: the default studio is not a room; give an environment of engine.createEnvironment');
    for (let level = 0; level < levels; level++) {
      const at = level * stride / 4;
      data.set(axes.subarray(0, 12), at);
      data[at + 12] = size >> level;
      data[at + 13] = fillLod(level, levels, binding.maxMip);
      data[at + 14] = fillTaps(level, size, maps.specular.width, data[at + 13]);
    }
    device.queue.writeBuffer(buffer, 0, data);
    const group = device.createBindGroup({ layout, entries: [
      { binding: 0, resource: sampler },
      { binding: 1, resource: binding.specular },
      { binding: 2, resource: { buffer, size: FILL_BYTES } },
    ] });
    const encoder = device.createCommandEncoder({ label: 'reflection probe fill' });
    for (let level = 0; level < levels; level++) {
      const view = probes.createView({ dimension: '2d', baseArrayLayer: slot, arrayLayerCount: 1, baseMipLevel: level, mipLevelCount: 1 });
      const pass = encoder.beginRenderPass({ label: `reflection probe ${slot}, level ${level}`, colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group, [level * stride]);
      pass.draw(3);
      pass.end();
    }
    device.queue.submit([encoder.finish()]);
  };
}

let extension: FrameExtension | undefined;

/** Built at the first call: the stage constants are the browser's. */
function probeExtension(): FrameExtension {
  return extension ??= {
    bit: FRAME_REFLECTIONS, name: 'reflections', label: 'the reflection probes',
    bindings: [
      { binding: ROOM_DATA_BINDING, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: ROOM_PROBES_BINDING, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    ],
    // Exact glass and volume fading have targets and group layouts of their own: they keep the environment.
    module: (label, code) => {
      if ((label.includes('.glass') && !label.includes('.fallback')) || label.includes('.volume-fade')) return null;
      const edited = reflectionProbesWgsl(code);
      return edited === code ? null : edited;
    },
  };
}

/** Gives `scene` its probe pipelines, buffer and array texture. A load step. */
export async function attachWebGpuProbes(r: Renderer, scene: RenderScene, attach: ReflectionAttach): Promise<ReflectionHalf> {
  let buffer: GPUBuffer, probes: GPUTexture;
  await extendFrame(r, scene, probeExtension(), () => {
    buffer = createBuffer(r.device, scene.mem, 'reflection probe table', attach.floats * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    probes = createTexture(r.device, scene.mem, {
      label: 'reflection probes', size: [attach.size, attach.size, attach.max], mipLevelCount: reflectionLevels(attach.size), format: FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    return [{ binding: ROOM_DATA_BINDING, resource: { buffer } }, { binding: ROOM_PROBES_BINDING, resource: probes.createView({ dimension: '2d-array' }) }];
  }, 'createReflectionProbes', 'one sampled texture and one storage buffer');
  const fill = await createFill(r, scene, probes!, attach.size);
  if (scene.mem.released || r.mem.released) fail('createReflectionProbes: the scene was destroyed while the probes loaded');
  const queue = r.device.queue;
  return {
    fill,
    upload(data, from, to) { queue.writeBuffer(buffer, from * 4, data as Float32Array<ArrayBuffer>, from, to - from); },
  };
}
