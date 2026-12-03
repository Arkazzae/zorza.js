// Bundle entry: three.js WebGPURenderer. tools/bench.ts maps bare 'three' to
// 'three/webgpu' in this bundle (as three's WebGPU examples' import map does).
import * as THREE from 'three/webgpu';
import { pass } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js';
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createThreeAdapter } from './three-common.ts';
import type { Adapter } from '../harness/adapter.ts';
import { POST_BLOOM, POST_BLOOM_RADIUS, POST_FOCUS, postBlurPixels, type PostEffects } from '../shared/post-scene.ts';

function makePost(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera, _width: number, height: number, effects: PostEffects): () => void {
  const scenePass = pass(scene, camera);
  const color = scenePass.getTextureNode('output');
  const focused = effects.dof ? dof(color, scenePass.getViewZNode(), POST_FOCUS, POST_FOCUS / 2, postBlurPixels(height)) : color;
  const pipeline = new THREE.RenderPipeline(renderer);
  // The five BloomNode mip weights sum to three at any radius.
  pipeline.outputNode = effects.bloom ? focused.add(bloom(color, POST_BLOOM / 3, POST_BLOOM_RADIUS, 0)) : focused;
  return () => pipeline.render();
}

export function createAdapter(): Adapter {
  return createThreeAdapter(THREE, 'webgpu', { ClusteredLighting, CSMShadowNode, GLTFLoader, makePost });
}
