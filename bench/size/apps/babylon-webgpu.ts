// Minimal Babylon.js app on WebGPUEngine (tools/size.ts).
import { WebGPUEngine } from '@babylonjs/core/Engines/webgpuEngine.js';
import { fail } from './common.ts';
import { runBabylon } from './babylon-scene.ts';

async function main(): Promise<void> {
  const engine = new WebGPUEngine(document.querySelector('canvas')!, { antialias: true });
  await engine.initAsync();
  runBabylon(engine);
}

main().catch(fail);
