/// <reference path="../gpu/webgpu-constants.d.ts" />
/**
 * `zorzajs/gi/rays`: the GI ray scene and its WebGPU compute queries. Loading this module loads no shader; the host
 * and the WGSL arrive with the first createGpuRays.
 */
import { fail } from '../core/assert.ts';
import { TraceScene } from './trace/scene.ts';
import type { GpuRays, GpuRaysOptions } from './rays/host.ts';

export { buildBottomTree, type BottomTree, type BottomTreeOptions } from './trace/bottom.ts';
export { TraceScene } from './trace/scene.ts';
export type { GpuRays, GpuRaysOptions, GpuRayHits, GpuRayTraceOptions } from './rays/host.ts';

/**
 * Puts `scene` on the GPU. `device` is a WebGPU device: ray queries are compute shaders, so WebGL 2 is refused.
 * Rejects for a device that is missing, a scene that exceeds its storage binding limit, or a shader it cannot compile.
 */
export async function createGpuRays(device: GPUDevice, scene: TraceScene, options: GpuRaysOptions = {}): Promise<GpuRays> {
  if (typeof (device as Partial<GPUDevice> | null | undefined)?.createComputePipelineAsync !== 'function') {
    fail('createGpuRays needs a WebGPU device: ray queries run in compute shaders, which WebGL 2 does not have');
  }
  if (!(scene instanceof TraceScene)) fail('createGpuRays needs a TraceScene');
  const { createRayHost } = await import('./rays/host.ts');
  return createRayHost(device, scene, options);
}
