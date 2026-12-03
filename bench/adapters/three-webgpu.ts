// Bundle entry: three.js WebGPURenderer. tools/bench.ts maps bare 'three' to
// 'three/webgpu' in this bundle (as three's WebGPU examples' import map does).
import * as THREE from 'three/webgpu';
import { float, pass, vec4 } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js';
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createThreeAdapter } from './three-common.ts';
import type { Adapter } from '../harness/adapter.ts';
import { POST_BLOOM, POST_BLOOM_SCENE_WEIGHT, POST_FOCUS, POST_MAX_BLUR, THREE_POST_BLOOM_RADIUS, postBlurPixels, type PostEffects } from '../shared/post-scene.ts';

function makePost(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera, _width: number, height: number, effects: PostEffects): () => void {
  const scenePass = pass(scene, camera);
  const color = scenePass.getTextureNode('output');
  let focused = color;
  if (effects.dof) {
    const depth = scenePass.getViewZNode().negate().max(0.001);
    const maxBlur = POST_MAX_BLUR * height;
    const coc = float(1).sub(float(POST_FOCUS).div(depth)).mul(postBlurPixels(height) / maxBlur).clamp(-1, 1);
    // DepthOfFieldNode applies smoothstep to |viewZ + focus|. Invert that curve
    // so the radius follows the same signed reciprocal-depth CoC as Zorza.
    const linearOffset = float(0.5).sub(float(1).sub(coc.abs().mul(2)).asin().div(3).sin());
    const viewZ = float(-POST_FOCUS).sub(coc.sign().mul(linearOffset));
    focused = dof(color, viewZ, POST_FOCUS, 1, maxBlur);
  }
  const pipeline = new THREE.RenderPipeline(renderer);
  // The five BloomNode mip weights sum to three at any radius.
  pipeline.outputNode = effects.bloom
    ? vec4(focused.rgb.mul(POST_BLOOM_SCENE_WEIGHT).add(bloom(color, POST_BLOOM / 3, THREE_POST_BLOOM_RADIUS, 0).rgb), focused.a)
    : focused;
  return () => pipeline.render();
}

export function createAdapter(): Adapter {
  return createThreeAdapter(THREE, 'webgpu', { ClusteredLighting, CSMShadowNode, GLTFLoader, makePost });
}
