// Bundle entry: three.js WebGPURenderer. tools/bench.ts maps bare 'three' to
// 'three/webgpu' in this bundle (as three's WebGPU examples' import map does).
import * as THREE from 'three/webgpu';
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createThreeAdapter } from './three-common.ts';
import type { Adapter } from '../harness/adapter.ts';

export function createAdapter(): Adapter {
  return createThreeAdapter(THREE, 'webgpu', { ClusteredLighting, CSMShadowNode, GLTFLoader });
}
