import { bindGroupLayout, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import type { ColorMapRecord } from './color-map.ts';
import type { TextureFormat2D } from './texture-formats.ts';

interface MapTexture {
  readonly width: number;
  readonly height: number;
  readonly view: GPUTextureView;
  readonly format?: TextureFormat2D;
}

interface MapBinding {
  readonly buffer: GPUBuffer;
  readonly group: GPUBindGroup;
}

export function createGpuColorMaps<R extends MapTexture>(cache: PipelineCache) {
  function layout(integer: boolean): GPUBindGroupLayout {
    return bindGroupLayout(cache, integer ? '2d colour map uint' : '2d colour map float', [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: integer ? 'uint' : 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: 16 } },
    ]);
  }
  let floatLayout: GPUBindGroupLayout | undefined, uintLayout: GPUBindGroupLayout | undefined;
  const bindings = new WeakMap<ColorMapRecord<R>, MapBinding>();
  const device = cache.device;
  return {
    get floatLayout() { return floatLayout ??= layout(false); },
    get uintLayout() { return uintLayout ??= layout(true); },
    prepare(map: ColorMapRecord<R>, source: R, white: GPUTextureView, scope: GpuMemory): void {
      const buffer = createBuffer(device, scope, '2d colour map', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      try {
        device.queue.writeBuffer(buffer, 0, map.words);
        const group = device.createBindGroup({
          layout: source.format === 'r16uint' ? this.uintLayout : this.floatLayout,
          entries: [
            { binding: 0, resource: source.view },
            { binding: 1, resource: map.palette.view },
            { binding: 2, resource: map.emission?.view ?? white },
            { binding: 3, resource: { buffer } },
          ],
        });
        bindings.set(map, { buffer, group });
      } catch (error) {
        release(scope, buffer);
        throw error;
      }
    },
    write(map: ColorMapRecord<R>): void {
      const binding = bindings.get(map);
      if (binding) device.queue.writeBuffer(binding.buffer, 0, map.words);
    },
    release(map: ColorMapRecord<R>, scope: GpuMemory): void {
      const binding = bindings.get(map);
      if (binding) release(scope, binding.buffer);
      bindings.delete(map);
    },
    group(map: ColorMapRecord<R>): GPUBindGroup {
      return bindings.get(map)!.group;
    },
  };
}
