// Bundle entry: three.js WebGPURenderer. tools/bench.ts maps bare 'three' to
// 'three/webgpu' in this bundle (as three's WebGPU examples' import map does).
import * as THREE from 'three/webgpu';
import { float, pass, screenUV, sin, uniform, vec2, vec4 } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js';
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createThreeAdapter, type ThreePost } from './three-common.ts';
import type { Adapter } from '../harness/adapter.ts';
import { createOpticalPresentation } from '../shared/optical-present.ts';
import {
  HAZE_AMPLITUDE, HAZE_FREQUENCY, POST_BLOOM, POST_BLOOM_SCENE_WEIGHT, POST_FOCUS, POST_MAX_BLUR, THREE_POST_BLOOM_RADIUS, hazePhase, postBlurPixels, type PostEffects,
} from '../shared/post-scene.ts';

async function makeSharedPost(
  renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
  width: number, height: number, effects: PostEffects,
): Promise<ThreePost> {
  const backend = renderer.backend;
  const device: GPUDevice = backend.device, context: GPUCanvasContext = backend.getContext();
  const depthTex = effects.dof ? new THREE.DepthTexture(width, height, THREE.UnsignedIntType) : null;
  const target = new THREE.RenderTarget(width, height, { type: THREE.HalfFloatType, depthTexture: depthTex });
  try {
    renderer.initRenderTarget(target);
    const color: GPUTextureView = backend.get(target.texture).texture.createView();
    const depth: GPUTextureView | undefined = depthTex ? backend.get(depthTex).texture.createView({ aspect: 'depth-only' }) : undefined;
    const present = await createOpticalPresentation(device, navigator.gpu.getPreferredCanvasFormat(), width, height, effects,
      { mode: 'forward-z', near: camera.near, far: camera.far });
    return {
      render() {
        renderer.setRenderTarget(target);
        try {
          renderer.render(scene, camera);
        } finally {
          renderer.setRenderTarget(null);
        }
        const encoder = device.createCommandEncoder();
        present.encode(encoder, context.getCurrentTexture().createView(), color, depth);
        device.queue.submit([encoder.finish()]);
      },
      destroy() { present.destroy(); target.dispose(); },
    };
  } catch (error) {
    target.dispose();
    throw error;
  }
}

function makePost(
  renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, width: number, height: number, effects: PostEffects,
): ThreePost | Promise<ThreePost> {
  if (effects.shared) return makeSharedPost(renderer, scene, camera, width, height, effects);
  if (effects.distort) return makeDistortPost(renderer, scene, camera);
  const scenePass = pass(scene, camera);
  const color = scenePass.getTextureNode('output');
  let focused = color;
  let defocus: ReturnType<typeof dof> | undefined;
  if (effects.dof) {
    const depth = scenePass.getViewZNode().negate().max(0.001);
    const maxBlur = POST_MAX_BLUR * height;
    const coc = float(1).sub(float(POST_FOCUS).div(depth)).mul(postBlurPixels(height) / maxBlur).clamp(-1, 1);
    // DepthOfFieldNode applies smoothstep to |viewZ + focus|. Invert that curve
    // so the radius follows the same signed reciprocal-depth CoC as Zorza.
    const linearOffset = float(0.5).sub(float(1).sub(coc.abs().mul(2)).asin().div(3).sin());
    const viewZ = float(-POST_FOCUS).sub(coc.sign().mul(linearOffset));
    focused = defocus = dof(color, viewZ, POST_FOCUS, 1, maxBlur);
  }
  const pipeline = new THREE.RenderPipeline(renderer);
  // The five BloomNode mip weights sum to three at any radius.
  const bloomNode = effects.bloom ? bloom(color, POST_BLOOM / 3, THREE_POST_BLOOM_RADIUS, 0) : undefined;
  pipeline.outputNode = bloomNode
    ? vec4(focused.rgb.mul(POST_BLOOM_SCENE_WEIGHT).add(bloomNode.rgb), focused.a)
    : focused;
  return {
    render() { pipeline.render(); },
    destroy() {
      pipeline.dispose();
      scenePass.dispose();
      bloomNode?.dispose();
      defocus?.dispose();
    },
  };
}

/**
 * S6 `distort=1`: the scene pass (4× MSAA, as the canvas the control draws to) read at the shifted uv by a texture
 * node, the phase a uniform set each frame; screenUV has its origin at the top left, as the shared definition does.
 */
function makeDistortPost(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera): ThreePost {
  const scenePass = pass(scene, camera, { samples: 4 });
  const phase = uniform(hazePhase(0));
  const y = screenUV.y;
  const x = screenUV.x.add(y.mul(HAZE_AMPLITUDE).mul(sin(y.mul(HAZE_FREQUENCY).add(phase))));
  const pipeline = new THREE.RenderPipeline(renderer);
  pipeline.outputNode = scenePass.getTextureNode('output').sample(vec2(x, y));
  return {
    render() { pipeline.render(); },
    sync(frame) { phase.value = hazePhase(frame); },
    destroy() { pipeline.dispose(); scenePass.dispose(); },
  };
}

export function createAdapter(): Adapter {
  return createThreeAdapter(THREE, 'webgpu', { ClusteredLighting, CSMShadowNode, GLTFLoader, makePost });
}
