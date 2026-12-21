/** The refusal of zorzajs/gi/gpu on a device without compute, kept apart from the kernels so that it loads no shader. */
import { fail } from '../../core/assert.ts';

export function requireWebGpu(device: GPUDevice, name: string): void {
  if (typeof (device as Partial<GPUDevice> | null | undefined)?.createComputePipelineAsync !== 'function') {
    fail(`${name} needs a WebGPU device: it traces rays in compute shaders, which WebGL 2 does not have. ` +
      'On WebGL 2 use the CPU producer or bake of zorzajs/gi');
  }
}
