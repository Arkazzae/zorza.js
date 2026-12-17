// The WebGPU side of lights.ts: the light list's storage buffer and its upload. Only the WebGPU renderer imports it,
// so a WebGL 2 start, which shares lights.ts's records and writers, does not download it
// (tools/check-architecture.ts).

import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { LIGHT_FLOATS, createLightRecords, type LightList } from './lights.ts';

export function createLightList(device: GPUDevice, mem: GpuMemory, capacity: number): LightList<GPUBuffer> {
  const n = Math.max(1, capacity);
  return createLightRecords(n, createBuffer(device, mem, 'lights', LIGHT_FLOATS * 4 * n, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST));
}

/** Uploads the dirty light range only. */
export function uploadLights(device: GPUDevice, list: LightList<GPUBuffer>): void {
  if (list.dirtyEnd <= list.dirtyFirst) return;
  const bytes = LIGHT_FLOATS * 4;
  device.queue.writeBuffer(list.buffer, list.dirtyFirst * bytes, list.f32.buffer, list.dirtyFirst * bytes, (list.dirtyEnd - list.dirtyFirst) * bytes);
  list.dirtyFirst = 0;
  list.dirtyEnd = 0;
}
