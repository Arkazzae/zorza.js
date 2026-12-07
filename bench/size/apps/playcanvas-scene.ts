// The PlayCanvas scene of tools/size.ts: the ESM build's named exports and an AppBase with only the component
// systems the scene uses (PlayCanvas's tree-shakable setup); the entries make the device of their backend.
import {
  AppBase, AppOptions, CameraComponentSystem, Color, Entity, FILLMODE_FILL_WINDOW, LightComponentSystem, RESOLUTION_AUTO,
  RenderComponentSystem, SHADOW_PCF3_32F, StandardMaterial, TONEMAP_NEUTRAL, type GraphicsDevice,
} from 'playcanvas';
import { fail, SCENE, state, wanted } from './common.ts';

export function runPlayCanvas(device: GraphicsDevice): void {
  state.backend = device.isWebGPU ? 'webgpu' : 'webgl2';
  if (state.backend !== wanted) throw new Error(`playcanvas started ${state.backend}, not ${wanted}`);
  const canvas = device.canvas as HTMLCanvasElement;
  const options = new AppOptions();
  options.graphicsDevice = device;
  options.componentSystems = [RenderComponentSystem, CameraComponentSystem, LightComponentSystem];
  const app = new AppBase(canvas);
  app.init(options);
  app.setCanvasFillMode(FILLMODE_FILL_WINDOW);
  app.setCanvasResolution(RESOLUTION_AUTO);
  addEventListener('resize', () => app.resizeCanvas());
  app.scene.ambientLight = new Color(...SCENE.ambient.sky).mulScalar(SCENE.ambient.intensity);
  const b = SCENE.ball, f = SCENE.floor;
  const material = (color: readonly number[], metalness: number, roughness: number): StandardMaterial => {
    const m = new StandardMaterial();
    m.diffuse = new Color(color[0], color[1], color[2]);
    m.useMetalness = true;
    m.metalness = metalness;
    m.gloss = 1 - roughness;
    m.update();
    return m;
  };
  const ball = new Entity('ball');
  ball.addComponent('render', { type: 'sphere', material: material(b.color, b.metallic, b.roughness), castShadows: true });
  ball.setLocalScale(b.radius * 2, b.radius * 2, b.radius * 2);
  ball.setPosition(0, b.y, 0);
  const floor = new Entity('floor');
  floor.addComponent('render', { type: 'plane', material: material(f.color, 0, f.roughness), receiveShadows: true });
  floor.setLocalScale(f.half * 2, 1, f.half * 2);
  const sun = new Entity('sun');
  sun.addComponent('light', { type: 'directional', intensity: SCENE.sun.intensity, castShadows: true, shadowType: SHADOW_PCF3_32F, shadowDistance: 20 });
  sun.setEulerAngles(45, 30, 0);
  const camera = new Entity('camera');
  camera.addComponent('camera', { fov: SCENE.fovY, toneMapping: TONEMAP_NEUTRAL, clearColor: new Color(0, 0, 0) });
  camera.setPosition(...SCENE.eye);
  camera.lookAt(...SCENE.target);
  for (const e of [ball, floor, sun, camera]) app.root.addChild(e);
  app.on('update', () => { state.frames++; });
  app.start();
}

export { fail };
