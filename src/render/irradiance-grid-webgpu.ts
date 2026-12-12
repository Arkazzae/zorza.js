import { irradianceGridWgsl } from '../../shaders/irradiance-grid.wgsl.ts';
import { ALPHA_BLEND, FEATURE_GLASS, FEATURE_IMPOSTOR, UNLIT } from './materials.ts';
import type { ForwardPipelines } from './forward-pipelines.ts';
import { createBuffer, type GpuMemory } from '../gpu/resources.ts';
import { packIrradianceGrid, unsupportedIrradianceGrid, type IrradianceGridDesc, type IrradianceGridResource } from './irradiance-grid.ts';

const specialize: NonNullable<ForwardPipelines['irradianceText']> = (word, alpha, hasHook) => {
  return alpha !== ALPHA_BLEND && !hasHook
    && (word & (FEATURE_GLASS | FEATURE_IMPOSTOR | UNLIT)) === 0 ? irradianceGridWgsl : undefined;
};

export interface GpuIrradianceGrid extends IrradianceGridResource {
  readonly buffer?: GPUBuffer;
}

export function createGpuIrradianceGrid(device: GPUDevice, mem: GpuMemory, desc: IrradianceGridDesc, forward?: ForwardPipelines): GpuIrradianceGrid {
  const packed = packIrradianceGrid(desc);
  const bytes = packed.data.byteLength;
  if (bytes > device.limits.maxStorageBufferBindingSize || bytes > device.limits.maxBufferSize) {
    return unsupportedIrradianceGrid(packed, 'probe storage exceeds this device’s WebGPU buffer limit');
  }
  if (forward !== undefined) forward.irradianceText = specialize;
  const buffer = createBuffer(device, mem, 'irradiance grid', bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(buffer, 0, packed.data);
  const caps = { supported: true, probes: packed.probes, visibility: packed.visibility, residentBytes: bytes, uploadBytes: bytes };
  return {
    caps, buffer,
    update(desc) {
      packed.write(desc);
      const { first, end } = packed;
      device.queue.writeBuffer(buffer, first * 4, packed.data, first, end - first);
      caps.uploadBytes += (end - first) * 4;
    },
  };
}
