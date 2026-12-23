// A scene's background on WebGPU (createBackground): its pipeline, textures and uniform block, drawn inside the
// main pass after the solids (forward-pass.ts encodeSolids), so covered pixels fail its depth test before they are
// shaded, blended surfaces draw over it and opaqueColor holds it. One pipeline draws all three texture kinds; a hook
// has a pipeline of its own, kept for the engine's life by the pipeline cache. Textures and buffer are the scene's.

import { BACKGROUND_TEXTURE_WGSL, backgroundHookWgsl } from '../../shaders/background.wgsl.ts';
import { fail } from '../core/assert.ts';
import {
  beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderChecks, shaderModule,
} from '../gpu/pipeline-cache.ts';
import { releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import {
  BACKGROUND_UNIFORM_FLOATS, MODE_CUBE, backgroundHookOf, checkBackground, hookStructs,
  type BackgroundHookDef, type BackgroundPixels, type BackgroundState,
} from './background-common.ts';
import type { BackgroundDesc } from './background-types.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import type { Renderer, RenderScene } from './renderer.ts';

const hooks = new WeakMap<Renderer, Map<string, { readonly def: BackgroundHookDef }>>();

export async function attachWebGpuBackground(
  r: Renderer, scene: RenderScene, mem: GpuMemory, desc: BackgroundDesc,
): Promise<BackgroundState> {
  const device = r.device, cache = r.cache;
  const checked = checkBackground(desc, device.limits.maxTextureDimension2D);
  const { state, hook } = checked;
  let registry = hooks.get(r);
  if (registry === undefined) hooks.set(r, registry = new Map());
  const def = hook === null ? null : backgroundHookOf(registry, hook, (d) => ({ def: d })).def;

  const visibility = GPUShaderStage.FRAGMENT;
  const entries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility, buffer: { type: 'uniform' } },
    { binding: 1, visibility, buffer: { type: 'uniform' } },
  ];
  if (def === null) entries.push(
    { binding: 2, visibility, texture: { sampleType: 'float' } },
    { binding: 3, visibility, texture: { sampleType: 'float', viewDimension: 'cube' } },
    { binding: 4, visibility, sampler: { type: 'filtering' } },
    { binding: 5, visibility, sampler: { type: 'filtering' } },
  );
  const name = def === null ? 'background' : `background.${def.name}`;
  const sampleCount = r.forward.sampleCount, format = scene.colorFormat;
  beginLoad(cache);
  let pipeline: GPURenderPipeline, layout: GPUBindGroupLayout;
  try {
    const module = shaderModule(cache, name, def === null ? BACKGROUND_TEXTURE_WGSL : backgroundHookWgsl(def.wgsl, hookStructs(def.params), def.params));
    layout = bindGroupLayout(cache, def === null ? 'background' : 'background.hook', entries);
    const made = renderPipeline(cache, `${name}.${format}.x${sampleCount}`, {
      layout: pipelineLayout(cache, def === null ? 'background' : 'background.hook', [layout]),
      vertex: { module, entryPoint: 'vs_background' },
      fragment: { module, entryPoint: 'fs_background', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
      // Far depth (0) against what was drawn: greater-equal passes only where the depth is still the clear value.
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater-equal' },
      multisample: { count: sampleCount },
    });
    made.catch(() => {}); // the compilation report, with the hook's lines, comes first
    await shaderChecks(cache);
    pipeline = await made;
  } catch (error) {
    // A name whose source the device refused is free again.
    if (def !== null) registry.delete(def.name);
    throw error;
  } finally {
    endLoad(cache);
  }
  if (mem.released) fail('createBackground: the scene was destroyed while the background loaded');

  const buffer = createBuffer(device, mem, 'background', BACKGROUND_UNIFORM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const base: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: r.frame.buffer } }, { binding: 1, resource: { buffer } }];
  let group: GPUBindGroup;
  if (def !== null) group = device.createBindGroup({ label: name, layout, entries: base });
  else {
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
    const flat = createTexture(device, mem, { label: 'background (none)', size: [1, 1], format: 'rgba8unorm', usage });
    const box = createTexture(device, mem, { label: 'background (no cube)', size: [1, 1, 6], format: 'rgba8unorm', usage });
    const repeat = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat' });
    const clamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    let owned: GPUTexture | null = null;
    const upload = (pixels: BackgroundPixels): void => {
      const layers = pixels.faces.length, f: GPUTextureFormat = pixels.float ? 'rgba16float' : 'rgba8unorm-srgb';
      const texture = createTexture(device, mem, { label: 'background', size: [pixels.width, pixels.height, layers], format: f, usage });
      for (let i = 0; i < layers; i++) {
        device.queue.writeTexture({ texture, origin: [0, 0, i] }, pixels.faces[i], { bytesPerRow: pixels.width * (pixels.float ? 8 : 4) }, [pixels.width, pixels.height]);
      }
      releaseTexture(mem, owned);
      owned = texture;
      const cube = pixels.mode === MODE_CUBE;
      group = device.createBindGroup({ label: 'background', layout, entries: [...base,
        { binding: 2, resource: (cube ? flat : texture).createView() },
        { binding: 3, resource: (cube ? texture : box).createView({ dimension: 'cube' }) },
        { binding: 4, resource: repeat },
        { binding: 5, resource: clamp },
      ] });
    };
    upload(checked.pixels!);
    state.upload = upload;
  }
  state.encode = (p) => {
    if (state.dirty) { device.queue.writeBuffer(buffer, 0, state.data); state.dirty = false; }
    p.setPipeline(pipeline);
    p.setBindGroup(0, group);
    p.draw(3);
  };
  return state;
}
