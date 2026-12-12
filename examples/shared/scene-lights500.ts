// `scene=lights500`: 500 moving point lights of limited range (1.5–4 m) over
// a 64 m square of floor with a grid of columns and low walls, seen from a
// slowly circling camera. The lighting benchmark scene: every
// light moves every frame, so the light buffer and the light clusters are
// rebuilt each frame. The viewer's cluster=flat|clustered|auto switch picks
// the light walk (SceneOptions.lightCulling); lights=N keeps only N lights.

import { createRng } from '../../src/core/math/scalar.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, cylinder, finish, plane, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, srgb, type DemoScene } from './content.ts';

export const LIGHT_COUNT = 500;
const AREA = 64;

export async function buildLights500Scene(): Promise<DemoScene> {
  const c = contentBuilder();
  const tFloor = addTexture(c, await bitmapTexture('floor', 'baseColor', 512, checker(16, 512, [150, 148, 142], [95, 93, 90])));
  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.55 });
  const mStone = addMaterial(c, { name: 'stone', baseColorFactor: srgb(185, 180, 170), roughnessFactor: 0.7 });
  const mMetal = addMaterial(c, { name: 'metal', baseColorFactor: srgb(200, 200, 205), metallicFactor: 1, roughnessFactor: 0.3 });
  let b = builder(); plane(b, AREA + 8, AREA + 8, 8, 8, (AREA + 8) / 2);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })) });
  b = builder(); cylinder(b, 0.4, 4, 24, 1);
  const column = addMesh(c, finish(b, 'column', { material: mStone }));
  b = builder(); box(b, 3, 1, 0.3, 1, 1);
  const wall = addMesh(c, finish(b, 'wall', { material: mStone }));
  b = builder(); sphere(b, 0.6, 32, 20);
  const orb = addMesh(c, finish(b, 'orb', { material: mMetal }));
  const rng = createRng(500);
  for (let z = -28; z <= 28; z += 8) for (let x = -28; x <= 28; x += 8) {
    addStatic(c, { mesh: column, position: [x, 2, z] });
    addStatic(c, { mesh: wall, position: [x + 4, 0.5, z + 4], rotation: quatY(rng() * Math.PI) });
    addStatic(c, { mesh: orb, position: [x + 2, 0.6, z - 3] });
  }
  // Each light: a centre, an orbit radius and speed, a bob; all motion is a function of time.
  const cx = new Float32Array(LIGHT_COUNT), cz = new Float32Array(LIGHT_COUNT), radius = new Float32Array(LIGHT_COUNT);
  const speed = new Float32Array(LIGHT_COUNT), phase = new Float32Array(LIGHT_COUNT), height = new Float32Array(LIGHT_COUNT);
  for (let i = 0; i < LIGHT_COUNT; i++) {
    cx[i] = (rng() - 0.5) * AREA; cz[i] = (rng() - 0.5) * AREA;
    radius[i] = 1 + rng() * 4; speed[i] = (0.3 + rng() * 0.9) * (rng() < 0.5 ? -1 : 1); phase[i] = rng() * Math.PI * 2;
    height[i] = 0.4 + rng() * 2.2;
    const hue = rng();
    const r = 0.5 + 0.5 * Math.cos(6.2832 * hue), g = 0.5 + 0.5 * Math.cos(6.2832 * (hue - 0.33)), bl = 0.5 + 0.5 * Math.cos(6.2832 * (hue - 0.67));
    c.lights.push({ kind: 'point', position: [cx[i], height[i], cz[i]], color: [r, g, bl], intensity: 1.2 + rng() * 1.5, range: 1.5 + rng() * 2.5, layer: 0 });
  }
  const content = finishContent(c);
  return {
    content,
    options: { dynamicCapacity: 1, maxLights: LIGHT_COUNT },
    envIntensity: 0.04,
    exposure: 1.4,
    autoCamera: true,
    orbit: { yaw: 0.5, pitch: 0.5, distance: 40, target: [0, 0, 0] },
    setup(scene: Scene) { scene.envIntensity = 0.04; scene.exposure = 1.4; },
    update(scene: Scene, t: number) {
      for (let i = 0; i < LIGHT_COUNT; i++) {
        const a = phase[i] + t * speed[i];
        scene.setLightPosition(i, cx[i] + Math.cos(a) * radius[i], height[i] + 0.3 * Math.sin(a * 2.3), cz[i] + Math.sin(a) * radius[i]);
      }
    },
    shotCamera(camera: Camera, frame: number) {
      const a = 0.5 + (frame / 60) * 0.05;
      lookAt(camera, Math.sin(a) * 36, 17, Math.cos(a) * 36, 0, 0, 0);
    },
  };
}
