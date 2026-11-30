// Bundle entry: three.js classic WebGLRenderer.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createThreeAdapter } from './three-common.ts';
import type { Adapter } from '../harness/adapter.ts';

export function createAdapter(): Adapter {
  return createThreeAdapter(THREE, 'webgl2', { GLTFLoader });
}
