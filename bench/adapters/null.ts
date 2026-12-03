// Harness baseline: runs the scene update and the loop and clears the canvas
// with one empty WebGPU pass per frame (a frame must be presented, otherwise
// Chrome does not run requestAnimationFrame uncapped). Its allocation rate,
// CPU time and frame-rate ceiling are the floor every WebGPU engine sits on.

import type { Adapter } from '../harness/adapter.ts';

export function createAdapter(): Adapter {
  let device: GPUDevice;
  let context: GPUCanvasContext;
  const pass: GPURenderPassDescriptor = { colorAttachments: [{ view: undefined as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] };
  const list: GPUCommandBuffer[] = [];
  return {
    id: 'null', version: '-', backend: 'webgpu',
    async init(canvas: HTMLCanvasElement) {
      const adapter = await navigator.gpu.requestAdapter();
      device = await adapter!.requestDevice();
      context = canvas.getContext('webgpu') as GPUCanvasContext;
      context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: 'opaque' });
    },
    async build() {},
    sync() {},
    render() {
      (pass.colorAttachments as GPURenderPassColorAttachment[])[0].view = context.getCurrentTexture().createView();
      const enc = device.createCommandEncoder();
      enc.beginRenderPass(pass).end();
      list[0] = enc.finish();
      device.queue.submit(list);
    },
    flush() { return device.queue.onSubmittedWorkDone(); },
    info() { return { drawCalls: 0, notes: ['one cleared WebGPU pass per frame: the harness and WebGPU presentation floor'] }; },
    async load() {},
    async stageLoad() { return () => {}; },
  };
}
