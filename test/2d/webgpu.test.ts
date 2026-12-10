import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWebGPURenderer2D } from '../../src/2d/webgpu.ts';
import type { Gpu } from '../../src/gpu/gpu.ts';
import '../render/fakes.ts';

test('WebGPU 2D preserves the stock canvas pipeline and allocates target pipelines only for explicit target use', async () => {
  const built: (GPUTextureFormat | undefined)[] = [];
  const pipeline = (desc: GPURenderPipelineDescriptor) => {
    built.push(desc.fragment?.targets[0]?.format);
    return {};
  };
  const shader = { getCompilationInfo: async () => ({ messages: [] }) };
  const gpu = {
    format: 'bgra8unorm',
    caps: { timestampQuery: false },
    context: { unconfigure() {} },
    device: {
      limits: { maxTextureDimension2D: 4096 },
      pushErrorScope() {}, popErrorScope: async () => null,
      createShaderModule: () => shader,
      createRenderPipelineAsync: async (desc: GPURenderPipelineDescriptor) => pipeline(desc),
      createRenderPipeline: pipeline,
      createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}),
      createSampler: () => ({}), createBindGroup: () => ({}),
      createBuffer: () => ({ destroy() {} }),
      createTexture: () => ({ createView: () => ({}), destroy() {} }),
      queue: { writeTexture() {} },
      removeEventListener() {}, destroy() {},
    },
  } as unknown as Gpu;
  const renderer = await createWebGPURenderer2D(gpu);
  try {
    assert.deepEqual(built, ['bgra8unorm-srgb']);
    assert.equal(renderer.mem.targetBytes, 0);
    renderer.prepareStyles(3, false, 1);
    assert.deepEqual(built, ['bgra8unorm-srgb', 'bgra8unorm-srgb', 'bgra8unorm-srgb']);
    const target = renderer.makeTexture(17, 15, true);
    assert.deepEqual(built, [
      'bgra8unorm-srgb', 'bgra8unorm-srgb', 'bgra8unorm-srgb',
      'rgba8unorm-srgb', 'rgba8unorm-srgb', 'rgba8unorm-srgb',
    ]);
    assert.equal(renderer.mem.targetBytes, 17 * 15 * 4);
    renderer.releaseTexture(target);
    renderer.releaseTexture(renderer.makeTexture(20, 2, true));
    assert.equal(built.length, 6);
    assert.equal(renderer.lateCompiles, 0);
    assert.equal(renderer.mem.targetBytes, 0);
  } finally {
    renderer.destroy();
  }
});
