import { bindGroupLayout, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import type { TextureRecord } from './scene.ts';
import type { SpriteHookDef2D, SpriteHookRecord } from './sprite-hook-record.ts';

interface HookBinding {
  readonly buffer: GPUBuffer | null;
  readonly group: GPUBindGroup;
}

export function createGpuSpriteHooks<R extends TextureRecord & { readonly view: GPUTextureView }>(cache: PipelineCache) {
  const layouts = new Map<SpriteHookDef2D, GPUBindGroupLayout>();
  const bindings = new WeakMap<SpriteHookRecord<R>, HookBinding>();
  const { device } = cache;
  return {
    layout(definition: SpriteHookDef2D): GPUBindGroupLayout {
      let layout = layouts.get(definition);
      if (layout) return layout;
      const entries: GPUBindGroupLayoutEntry[] = definition.textures.map(({ format }, binding) => ({
        binding, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: format === 'r16uint' ? 'uint' : 'unfilterable-float' },
      }));
      if (definition.blocks) entries.push({
        binding: entries.length, visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform', minBindingSize: 16 * definition.blocks },
      });
      layouts.set(definition, layout = bindGroupLayout(cache, `2d sprite hook ${definition.name}`, entries));
      return layout;
    },
    prepare(scope: GpuMemory, hook: SpriteHookRecord<R>): void {
      const entries: GPUBindGroupEntry[] = hook.textures.map((texture, binding) => ({ binding, resource: texture.view }));
      let buffer: GPUBuffer | null = null;
      try {
        if (hook.words.length) {
          buffer = createBuffer(device, scope, '2d sprite hook', hook.words.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
          device.queue.writeBuffer(buffer, 0, hook.words);
          entries.push({ binding: entries.length, resource: { buffer } });
        }
        const group = device.createBindGroup({ layout: this.layout(hook.definition), entries });
        bindings.set(hook, { buffer, group });
      } catch (error) {
        release(scope, buffer);
        throw error;
      }
    },
    write(hook: SpriteHookRecord<R>): void {
      const buffer = bindings.get(hook)?.buffer;
      if (buffer) device.queue.writeBuffer(buffer, 0, hook.words);
    },
    release(scope: GpuMemory, hook: SpriteHookRecord<R>): void {
      const binding = bindings.get(hook);
      if (binding) release(scope, binding.buffer);
      bindings.delete(hook);
    },
    group(hook: SpriteHookRecord<R>): GPUBindGroup {
      return bindings.get(hook)!.group;
    },
  };
}
