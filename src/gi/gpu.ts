/// <reference path="../gpu/webgpu-constants.d.ts" />
/**
 * `zorzajs/gi/gpu`: diffuse light transport in WebGPU compute over the meshes, lights and sky of the diffuse producer.
 * Loading this module loads no shader; each kernel arrives with the first call that needs it.
 */
import { requireWebGpu } from './path/require.ts';
import type { PathSceneDescription } from './path/transport.ts';
import type { PathTracer, PathTracerOptions } from './path/tracer.ts';
import type { GpuLightmapBake, GpuLightmapBakeOptions } from './path/bake.ts';
import type { DiffuseGiContentSource, DiffuseGiContentStaticSource } from './content.ts';
import type { GpuDiffuseGi } from './path/probe.ts';
import type { DiffuseGiOptions } from './types.ts';

export type { PathSceneDescription, PathSceneSetters } from './path/transport.ts';
export type { GpuLightmapBake, GpuLightmapBakeOptions } from './path/bake.ts';
export type { GpuDiffuseGi } from './path/probe.ts';
export type { PathImage, PathTracer, PathTracerCamera, PathTracerOptions } from './path/tracer.ts';

/**
 * A progressive diffuse path tracer of `scene`. `device` is a WebGPU device; WebGL 2 is refused. Compiles every
 * pipeline before it resolves.
 */
export async function createPathTracer(device: GPUDevice, scene: PathSceneDescription, options: PathTracerOptions): Promise<PathTracer> {
  requireWebGpu(device, 'createPathTracer');
  const { createTracerHost } = await import('./path/tracer.ts');
  return createTracerHost(device, scene, options);
}

/**
 * bakeLightmaps of zorzajs/gi with the paths traced on the GPU: the same content, options and result, plus filtering,
 * seam blending and the refill of texels inside solids. Probes, when asked for, come from the CPU producer as before.
 */
export async function bakeLightmapsGpu<T extends DiffuseGiContentStaticSource>(device: GPUDevice,
  content: Omit<DiffuseGiContentSource, 'statics'> & { readonly statics: readonly T[] },
  options: GpuLightmapBakeOptions = {}): Promise<GpuLightmapBake<T>> {
  requireWebGpu(device, 'bakeLightmapsGpu');
  const { bakeOnGpu } = await import('./path/bake.ts');
  return bakeOnGpu(device, content, options);
}

/**
 * createDiffuseGi of zorzajs/gi with the probe rays traced on the GPU: the same options and grid. Results arrive some
 * frames after the update that asked for them. The CPU and worker producers remain the default route.
 */
export async function createGpuDiffuseGi(device: GPUDevice, options: DiffuseGiOptions): Promise<GpuDiffuseGi> {
  requireWebGpu(device, 'createGpuDiffuseGi');
  const { createProbeHost } = await import('./path/probe.ts');
  return createProbeHost(device, options);
}
