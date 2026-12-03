// Bundle entry: three.js classic WebGLRenderer.
import * as THREE from 'three';
import { CSM } from 'three/addons/csm/CSM.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { createThreeAdapter, type ThreePost } from './three-common.ts';
import type { Adapter } from '../harness/adapter.ts';
import { POST_BLOOM, POST_BLOOM_SCENE_WEIGHT, POST_FOCUS, POST_MAX_BLUR, THREE_POST_BLOOM_RADIUS, postBlurPixels, type PostEffects } from '../shared/post-scene.ts';

function makePost(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, width: number, height: number, effects: PostEffects): ThreePost {
  if (effects.shared) throw new Error('S6 shared optics currently requires WebGPU');
  const target = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  const originalExposure = renderer.toneMappingExposure;
  composer.addPass(new RenderPass(scene, camera));
  if (effects.dof) {
    // The BokehPass's outermost sample is 0.4 × its normalized blur offset.
    const aperture = postBlurPixels(height) / (0.4 * width);
    const bokeh = new BokehPass(scene, camera, { focus: POST_FOCUS, aperture, maxblur: POST_MAX_BLUR * height / (0.4 * width) });
    const offset = 'float factor = ( focus + viewZ );';
    const shader = bokeh.materialBokeh.fragmentShader;
    if (!shader.includes(offset)) {
      bokeh.dispose();
      composer.dispose();
      throw new Error('BokehPass has an unexpected circle-of-confusion shader');
    }
    bokeh.materialBokeh.fragmentShader = shader.replace(offset, 'float factor = 1.0 - focus / max(-viewZ, nearClip);');
    composer.addPass(bokeh);
  }
  // UnrealBloomPass uses the same five mip weights as BloomNode.
  if (effects.bloom) {
    renderer.toneMappingExposure = POST_BLOOM_SCENE_WEIGHT;
    composer.addPass(new UnrealBloomPass(new THREE.Vector2(width, height), POST_BLOOM / (3 * POST_BLOOM_SCENE_WEIGHT), THREE_POST_BLOOM_RADIUS, 0));
  }
  composer.addPass(new OutputPass());
  return {
    render() { composer.render(1 / 60); },
    destroy() {
      for (const pass of composer.passes) pass.dispose();
      composer.dispose();
      renderer.toneMappingExposure = originalExposure;
    },
  };
}

export function createAdapter(): Adapter {
  return createThreeAdapter(THREE, 'webgl2', { CSM, GLTFLoader, makePost });
}
