// Bundle entry: three.js WebGPURenderer for the quality page. tools/bench.ts
// maps bare 'three' to 'three/webgpu' in this bundle, as in the bench's own.
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createThreeAdapter } from '../adapters/three.ts';
import type { QualityAdapter } from '../adapter.ts';

export function createAdapter(): QualityAdapter {
  return createThreeAdapter(THREE, GLTFLoader, 'webgpu');
}
