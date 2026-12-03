// Bundle entry: three.js classic WebGLRenderer.
import * as THREE from 'three';
import { CSM } from 'three/addons/csm/CSM.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { createThreeAdapter } from './three-common.ts';
import type { Adapter } from '../harness/adapter.ts';
import { POST_BLOOM, POST_BLOOM_RADIUS, POST_FOCUS, POST_MAX_BLUR, postBlurPixels, type PostEffects } from '../shared/post-scene.ts';

function makePost(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, width: number, height: number, effects: PostEffects): () => void {
  const target = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  if (effects.dof) {
    // The BokehPass's outermost sample is 0.4 × its normalized blur offset.
    const aperture = postBlurPixels(height) / (0.4 * width * (POST_FOCUS / 2));
    composer.addPass(new BokehPass(scene, camera, { focus: POST_FOCUS, aperture, maxblur: POST_MAX_BLUR * height / (0.4 * width) }));
  }
  // UnrealBloomPass uses the same five mip weights as BloomNode.
  if (effects.bloom) composer.addPass(new UnrealBloomPass(new THREE.Vector2(width, height), POST_BLOOM / 3, POST_BLOOM_RADIUS, 0));
  composer.addPass(new OutputPass());
  return () => composer.render(1 / 60);
}

export function createAdapter(): Adapter {
  return createThreeAdapter(THREE, 'webgl2', { CSM, GLTFLoader, makePost });
}
