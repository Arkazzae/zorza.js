// Bundle entry: three.js WebGLRenderer for the quality page. Not a reference of
// the suite: a run draws it only when --references names it (bench/README.md,
// Fog: WebGLRenderer mixes fog after tone mapping, WebGPURenderer before).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createThreeAdapter } from '../adapters/three.ts';
import type { QualityAdapter } from '../adapter.ts';

export function createAdapter(): QualityAdapter {
  return createThreeAdapter(THREE, GLTFLoader, 'webgl');
}
