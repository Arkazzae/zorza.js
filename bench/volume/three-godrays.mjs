import { BoxGeometry, Color, DirectionalLight, Mesh, MeshBasicMaterial, MeshStandardMaterial, PerspectiveCamera,
  RenderPipeline, Scene, WebGPURenderer } from 'three/webgpu';
import { pass } from 'three/tsl';
import { godrays } from 'three/addons/tsl/display/GodraysNode.js';
import { depthAwareBlend } from 'three/addons/tsl/display/depthAwareBlend.js';

export async function makeGodrays(canvas, content, settings) {
  const renderer = new WebGPURenderer({ canvas, antialias: false });
  await renderer.init();
  if (!renderer.backend.isWebGPUBackend) throw new Error('Godrays comparison needs the WebGPU backend');
  renderer.setSize(canvas.width, canvas.height, false);
  renderer.shadowMap.enabled = true;
  const scene = new Scene();
  scene.background = new Color(0, 0, 0);
  const camera = new PerspectiveCamera(settings.fov * (180 / Math.PI), canvas.width / canvas.height, 0.1, 30);
  camera.position.set(0, 0, 9);
  camera.lookAt(0, 0, 0);
  const shape = content.meshes.map(mesh => new BoxGeometry(...Array.from(mesh.aabbMax, (value, axis) => value - mesh.aabbMin[axis])));
  const materials = content.materials.map(material => {
    const color = new Color(...material.baseColorFactor.slice(0, 3));
    return material.unlit ? new MeshBasicMaterial({ color }) : new MeshStandardMaterial({ color, roughness: 1 });
  });
  for (const item of content.statics) {
    const mesh = new Mesh(shape[item.mesh], materials[item.materials[0]]);
    mesh.position.fromArray(item.position);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
  }
  const desc = content.lights[0], light = new DirectionalLight(0xffffff, desc.intensity);
  light.position.fromArray(desc.direction).multiplyScalar(-14);
  Object.assign(light.shadow.camera, { left: -7, right: 7, top: 5, bottom: -5, near: 0.1, far: 32 });
  light.shadow.bias = -0.00015;
  light.shadow.mapSize.set(settings.shadowSize, settings.shadowSize);
  light.castShadow = true;
  scene.add(light, light.target);
  const scenePass = pass(scene, camera, { samples: 4 });
  const beauty = scenePass.getTextureNode('output'), depth = scenePass.getTextureNode('depth');
  const volume = godrays(depth, camera, light);
  volume.resolutionScale = settings.scale;
  volume.raymarchSteps.value = settings.steps;
  volume.maxDensity.value = 0.95;
  volume.distanceAttenuation.value = settings.falloff;
  const pipeline = new RenderPipeline(renderer);
  pipeline.outputNode = depthAwareBlend(beauty, volume.getTextureNode(), depth, camera, { blendColor: new Color(0.84, 0.9, 0.96) });
  return {
    density(value) { volume.density.value = value; },
    draw() { pipeline.render(); },
    targetBytes() {
      const sceneTarget = scenePass.renderTarget, rays = volume._godraysRenderTarget;
      const scenePixels = sceneTarget.width * sceneTarget.height;
      return scenePixels * (8 + 4) * (1 + sceneTarget.samples) + rays.width * rays.height * 4
        + settings.shadowSize ** 2 * 4;
    },
  };
}
