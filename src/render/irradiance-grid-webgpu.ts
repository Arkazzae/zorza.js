import { irradianceGridWgsl, useProbeBoxesWgsl } from '../../shaders/irradiance-grid.wgsl.ts';
import { FRAME_IRRADIANCE_BOXES, FRAME_IRRADIANCE_GRID, FRAME_IRRADIANCE_SET } from './forward-frame.ts';
import type { ForwardPipelines } from './forward-pipelines.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { gridCaps, packIrradianceField, unsupportedIrradianceGrid, type IrradianceGridSource, type IrradianceGridResource } from './irradiance-grid.ts';

export interface GpuIrradianceGrid extends IrradianceGridResource {
  readonly buffer?: GPUBuffer;
  readonly mode?: number;
}

/** The receiver of a frame set. One function for every scene of an engine, which share the forward pipelines. */
function receiverText(text: string, frame: number): string {
  return irradianceGridWgsl(text, (frame & FRAME_IRRADIANCE_BOXES) !== 0 ? 'boxes' : (frame & FRAME_IRRADIANCE_SET) !== 0 ? 'set' : 'grid');
}

/** As `createGpuIrradianceGrid`, after loading the receiver text that probe boxes bring. */
export async function loadGpuIrradianceGrid(device: GPUDevice, mem: GpuMemory, desc: IrradianceGridSource, forward?: ForwardPipelines): Promise<GpuIrradianceGrid> {
  if ('load' in desc) useProbeBoxesWgsl(await desc.load('webgpu'));
  return createGpuIrradianceGrid(device, mem, desc, forward);
}

export function createGpuIrradianceGrid(device: GPUDevice, mem: GpuMemory, desc: IrradianceGridSource, forward?: ForwardPipelines): GpuIrradianceGrid {
  const packed = packIrradianceField(desc);
  const bytes = packed.data.byteLength;
  const limit = Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize);
  if (bytes > limit) {
    return unsupportedIrradianceGrid(packed, 'probe storage exceeds this device’s WebGPU buffer limit', limit);
  }
  if (forward !== undefined) forward.irradianceText = receiverText;
  const buffer = createBuffer(device, mem, 'irradiance grid', bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(buffer, 0, packed.data);
  const caps = gridCaps(packed, bytes, limit);
  caps.uploadBytes = bytes;
  packed.report?.(caps);
  const upload = (first: number, end: number): void => {
    device.queue.writeBuffer(buffer, first * 4, packed.data, first, end - first);
    caps.uploadBytes += (end - first) * 4;
  };
  return {
    caps, buffer, mode: FRAME_IRRADIANCE_GRID | (packed.ends ? FRAME_IRRADIANCE_SET : 0) | (packed.boxes ? FRAME_IRRADIANCE_BOXES : 0),
    update(desc) {
      packed.write(desc);
      caps.activeGrids = packed.active;
      packed.report?.(caps);
      if (packed.flush) packed.flush(upload);
      else upload(packed.first, packed.end);
    },
  };
}
