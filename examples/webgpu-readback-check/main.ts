import { fail, harness, readCanvas } from '../lifecycle/harness.ts';

async function main(): Promise<void> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('WebGPU readback probe could not request an adapter');
  const device = await adapter.requestDevice();
  const canvas = document.querySelector('canvas')!;
  const context = canvas.getContext('webgpu') as GPUCanvasContext | null;
  if (!context) throw new Error('WebGPU readback probe could not create a canvas context');
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  device.pushErrorScope('validation');
  const texture = context.getCurrentTexture();
  const buffer = device.createBuffer({ size: 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const commands = device.createCommandEncoder();
  const clear = commands.beginRenderPass({ colorAttachments: [{ view: texture.createView(),
    clearValue: { r: 0.25, g: 0.5, b: 0.75, a: 1 }, loadOp: 'clear', storeOp: 'store' }] });
  clear.end();
  commands.copyTextureToBuffer({ texture }, { buffer }, [1, 1]);
  device.queue.submit([commands.finish()]);
  const image = readCanvas(canvas);
  const validation = await device.popErrorScope();
  if (validation) throw new Error(validation.message);
  await buffer.mapAsync(GPUMapMode.READ);
  const copy = Array.from(new Uint8Array(buffer.getMappedRange()));
  buffer.unmap();
  buffer.destroy();
  device.destroy();
  const near = (pixel: ArrayLike<number>, want: readonly number[]) => want.every((value, i) => Math.abs(pixel[i] - value) <= 1);
  const rgba = [64, 128, 191, 255];
  if (!near(copy, format.startsWith('bgra') ? [191, 128, 64, 255] : rgba)) {
    throw new Error(`WebGPU readback probe did not render its reference colour: ${copy}`);
  }
  const visible = image.subarray((canvas.width * (canvas.height >> 1) + (canvas.width >> 1)) * 4);
  const blank = visible[0] === 0 && visible[1] === 0 && visible[2] === 0;
  if (!blank && !near(visible, rgba)) throw new Error(`WebGPU canvas returned the wrong colour: ${visible.subarray(0, 4)}`);
  harness.stats.backend = 'webgpu';
  harness.stats.readback = blank ? 'blank-with-valid-gpu-copy' : 'ok';
  harness.stats.pixel = Array.from(visible.subarray(0, 4));
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void main().catch(error => fail(error instanceof Error ? error.message : String(error)));
