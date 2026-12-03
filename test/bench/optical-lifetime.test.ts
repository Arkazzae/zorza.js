import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpticalPresentation } from '../../bench/shared/optical-present.ts';
import { attachRenderOutput, takeRenderOutput } from '../../src/render/internal-output.ts';

test('engine creation consumes the internal renderer handoff once from its own options', () => {
  const first = {}, second = {};
  const output = { depth: true, encode() {} };
  attachRenderOutput(first, output);
  assert.equal(takeRenderOutput(second), undefined);
  assert.equal(takeRenderOutput(first), output);
  assert.equal(takeRenderOutput(first), undefined);
});

test('shared optics owns its three textures and records the named passes in the caller encoder', async t => {
  const constants = { GPUTextureUsage: { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, COPY_SRC: 1 }, GPUShaderStage: { COMPUTE: 4, FRAGMENT: 2 } };
  for (const [name, value] of Object.entries(constants)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const textures: number[] = [];
  const stages: string[] = [];
  const empty = (): object => ({});
  const device = {
    createBindGroupLayout: empty, createPipelineLayout: empty, createBindGroup: empty,
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createComputePipelineAsync: async ({ label }: { label: string }) => ({ label }),
    createRenderPipelineAsync: async ({ label }: { label: string }) => ({ label }),
    createTexture() {
      const index = textures.push(0) - 1;
      return { createView: empty, destroy: () => { textures[index]++; } };
    },
  } as unknown as GPUDevice;
  const begin = ({ label }: { label: string }) => {
    stages.push(label);
    return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, draw() {}, end() {} };
  };
  const encoder = { beginComputePass: begin, beginRenderPass: begin } as unknown as GPUCommandEncoder;
  const effects = { bloom: true, dof: true };
  const presentation = await createOpticalPresentation(device, 'rgba8unorm', 64, 108, effects,
    { mode: 'linear-metres', near: 0.1, far: 100 });
  const view = {} as GPUTextureView;
  presentation.encode(encoder, view, view, view);
  assert.deepEqual(stages, ['S6 optics downsample', 'S6 optics horizontal', 'S6 optics vertical', 'S6 optics compose', 'S6 optics present']);
  assert.deepEqual(textures, [0, 0, 0]);
  presentation.destroy();
  presentation.destroy();
  assert.deepEqual(textures, [1, 1, 1]);
  assert.throws(() => presentation.encode(encoder, view, view, view), /destroyed/);
});
