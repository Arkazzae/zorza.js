// Bundle entry: Babylon.js WebGPUEngine.
import * as B from '@babylonjs/core';
import '@babylonjs/loaders/glTF/2.0/index.js';
import { createBabylonAdapter } from './babylon-common.ts';
import type { Adapter } from '../harness/adapter.ts';

export function createAdapter(): Adapter {
  return createBabylonAdapter(B, 'webgpu', (glb, scene) => B.AppendSceneAsync(glb, scene, { pluginExtension: '.glb' }));
}
