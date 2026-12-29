// The WebGPU side of the frame uniforms (material-layout.ts FrameStruct): the frame's uniform buffer and its upload. Only
// the WebGPU renderer imports it, so a WebGL 2 start, which shares the layout and its writers, does not download it
// (tools/check-architecture.ts).

import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { FRAME_FLOATS, F_EXPOSURE, F_LAYERS, F_POST, FrameStruct, LIGHT_LAYERS, type FrameUniforms } from './material-layout.ts';

export function createFrameUniforms(device: GPUDevice, mem: GpuMemory): FrameUniforms {
  const f32 = new Float32Array(FRAME_FLOATS);
  const u32 = new Uint32Array(f32.buffer);
  const buffer = createBuffer(device, mem, 'frame', FRAME_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  for (let i = 0; i < LIGHT_LAYERS; i++) f32[F_LAYERS + i] = 1;
  f32[F_EXPOSURE] = 1;
  f32[F_EXPOSURE + 1] = 1;
  f32[F_EXPOSURE + 3] = 1;
  f32[F_POST + 1] = 1;
  return { f32, u32, buffer };
}

/** Uploads the block; the fields after it only when `more` (a scene with fog or a cutoff fade is drawn). */
export function uploadFrameUniforms(device: GPUDevice, fu: FrameUniforms, more = false): void {
  device.queue.writeBuffer(fu.buffer, 0, fu.f32.buffer, 0, more ? FRAME_FLOATS * 4 : FrameStruct.size);
}
