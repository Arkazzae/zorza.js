// Minimal PlayCanvas app on its WebGPU device (tools/size.ts), made directly: createGraphicsDevice would bundle the
// WebGL 2 device too. No glslang/twgsl URLs: the engine's WGSL shaders need neither.
import { WebgpuGraphicsDevice } from 'playcanvas';
import { fail, runPlayCanvas } from './playcanvas-scene.ts';

async function main(): Promise<void> {
  const device = new WebgpuGraphicsDevice(document.querySelector('canvas')!, { antialias: true });
  await device.initWebGpu();
  runPlayCanvas(device);
}

main().catch(fail);
