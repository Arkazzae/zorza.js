// The Babylon.js scene of tools/size.ts: tree-shakable @babylonjs/core ES modules, with only the side-effect imports
// the scene needs; babylon-webgpu.ts and babylon-webgl.ts each import their engine class.
import type { AbstractEngine } from '@babylonjs/core/Engines/abstractEngine.js';
import { Scene } from '@babylonjs/core/scene.js';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera.js';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color.js';
import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight.js';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight.js';
import { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator.js';
// Babylon 9's ShadowGenerator registers its scene component itself (shadowGeneratorSceneComponent.js says so).
import { CreateSphere } from '@babylonjs/core/Meshes/Builders/sphereBuilder.js';
import { CreateGround } from '@babylonjs/core/Meshes/Builders/groundBuilder.js';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial.js';
import { ImageProcessingConfiguration } from '@babylonjs/core/Materials/imageProcessingConfiguration.js';
import { fail, SCENE, state, wanted } from './common.ts';

export function runBabylon(engine: AbstractEngine): void {
  state.backend = engine.isWebGPU ? 'webgpu' : 'webgl2';
  if (state.backend !== wanted) throw new Error(`babylon started ${state.backend}, not ${wanted}`);
  const scene = new Scene(engine);
  scene.clearColor = new Color4(0, 0, 0, 1);
  scene.imageProcessingConfiguration.toneMappingEnabled = true;
  scene.imageProcessingConfiguration.toneMappingType = ImageProcessingConfiguration.TONEMAPPING_KHR_PBR_NEUTRAL;
  const camera = new FreeCamera('camera', new Vector3(...SCENE.eye), scene);
  camera.setTarget(new Vector3(...SCENE.target));
  camera.fov = (SCENE.fovY * Math.PI) / 180;
  addEventListener('resize', () => engine.resize());
  const b = SCENE.ball, f = SCENE.floor;
  const ball = CreateSphere('ball', { diameter: b.radius * 2, segments: 32 }, scene);
  ball.position.y = b.y;
  const ballMat = new PBRMaterial('ball', scene);
  ballMat.albedoColor = new Color3(...b.color);
  ballMat.roughness = b.roughness;
  ballMat.metallic = b.metallic;
  ball.material = ballMat;
  const floor = CreateGround('floor', { width: f.half * 2, height: f.half * 2 }, scene);
  const floorMat = new PBRMaterial('floor', scene);
  floorMat.albedoColor = new Color3(...f.color);
  floorMat.roughness = f.roughness;
  floorMat.metallic = 0;
  floor.material = floorMat;
  floor.receiveShadows = true;
  const sun = new DirectionalLight('sun', new Vector3(...SCENE.sun.direction), scene);
  sun.intensity = SCENE.sun.intensity;
  sun.position = new Vector3(5, 10, 3);
  const shadows = new ShadowGenerator(1024, sun);
  shadows.addShadowCaster(ball);
  const hemi = new HemisphericLight('ambient', new Vector3(0, 1, 0), scene);
  hemi.diffuse = new Color3(...SCENE.ambient.sky);
  hemi.groundColor = new Color3(...SCENE.ambient.ground);
  hemi.intensity = SCENE.ambient.intensity;
  engine.runRenderLoop(() => {
    try { scene.render(); state.frames++; } catch (e) { fail(e); }
  });
}
