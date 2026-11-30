// Bundle entry: Babylon.js WebGPUEngine with every glTF 2.0 loader extension, for the quality page.
import * as B from '@babylonjs/core';
import { registeredGLTFExtensions } from '@babylonjs/loaders/glTF/2.0/index.js';
import { createBabylonAdapter } from '../adapters/babylon.ts';
import type { QualityAdapter } from '../adapter.ts';

export function createAdapter(): QualityAdapter {
  return createBabylonAdapter(B, registeredGLTFExtensions);
}
