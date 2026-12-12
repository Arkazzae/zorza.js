// A patterned opaque background makes the difference between tint and volume refraction apparent.
// The animated transmission and thickness slots share one image and move in different directions.
import type { Scene } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, srgb, type DemoScene } from './content.ts';
import { builder, finish, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, grille } from './texture-gen.ts';

/** `smooth`: every pane at roughness 0, which reads opaqueColor's level 0 alone (no mip chain). */
export async function buildGlassScene(still = false, dispersion = 0, smooth = false): Promise<DemoScene> {
  const rough = (r: number): number => (smooth ? 0 : r);
  const c = contentBuilder();
  const backdrop = addTexture(c, await bitmapTexture(
    'checkered backdrop', 'baseColor', 192, checker(12, 192, [230, 229, 200], [43, 62, 115]),
  ));
  const mask = addTexture(c, await bitmapTexture('grille', 'baseColor', 128, grille(128, 1)));
  const size = 64, image = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = 4 * (y * size + x);
      image[o] = x < size / 2 ? 255 : 160;
      image[o + 1] = Math.round(160 + 95 * Math.cos(2 * Math.PI * (x + y) / size));
      image[o + 3] = 255;
    }
  }
  const moving = addTexture(c, { name: 'transmission R, thickness G', usage: 'transmission', colorSpace: 'linear', image: { width: size, height: size, data: image } });

  const wall = addMaterial(c, { name: 'backdrop', baseColorTexture: backdrop, unlit: true });
  const marker = addMaterial(c, { name: 'vertical markers', baseColorFactor: srgb(236, 132, 81), unlit: true });
  const thin = addMaterial(c, {
    name: 'frosted sheet', baseColorFactor: [0.76, 0.94, 1, 1], roughnessFactor: rough(0.58), doubleSided: true,
    glass: { transmissionFactor: 0.96 },
  });
  const volume = addMaterial(c, {
    name: 'tinted volume', roughnessFactor: rough(0.08), ior: 1.65,
    glass: {
      transmissionFactor: 1, thicknessFactor: 1.4, dispersion, attenuationColor: [0.42, 0.91, 0.72], attenuationDistance: 1.1,
      transmissionTexture: moving, thicknessTexture: moving,
    },
    animatedUv: ['transmission', 'thickness'],
  });
  const cutout = addMaterial(c, {
    name: 'masked pane', alphaMode: 'mask', baseColorTexture: mask, baseColorFactor: [0.89, 0.83, 1, 1],
    roughnessFactor: rough(0.1), doubleSided: true, ior: 1.44, glass: { transmissionFactor: 1, thicknessFactor: 0.5 },
  });
  const blended = addMaterial(c, {
    name: 'blended volume', alphaMode: 'blend', baseColorFactor: [1, 0.67, 0.47, 0.65],
    roughnessFactor: rough(0.13), glass: { transmissionFactor: 0.84, thicknessFactor: 1 },
  });

  const panel = (name: string, w: number, h: number, material: number): number => {
    const b = builder();
    quad(b, w, h);
    return addMesh(c, finish(b, name, { material }));
  };
  addStatic(c, { mesh: panel('wall', 10, 4, wall), position: [0, 0, -2.2] });
  const stripe = panel('stripe', 0.09, 3.8, marker);
  for (const x of [-3.6, -1.2, 1.2, 3.6]) addStatic(c, { mesh: stripe, position: [x, 0, -2.18] });
  addStatic(c, { mesh: panel('sheet', 1.75, 2.35, thin), position: [-3.15, 0, 0.2] });
  addStatic(c, { mesh: panel('grille', 1.6, 2.25, cutout), position: [3.15, 0, 0.1] });
  const b = builder();
  sphere(b, 1, 48, 32);
  const ball = addMesh(c, finish(b, 'ball', { material: volume }));
  addStatic(c, { mesh: ball, position: [-0.95, 0, 0.55], scale: [0.85, 1.24, 0.85] });

  c.lights.push(
    { kind: 'point', position: [-4, 3, 5], color: [0.85, 0.93, 1], intensity: 30, range: 25, layer: 0 },
    { kind: 'point', position: [4, -2, 5], color: [1, 0.87, 0.75], intensity: 18, range: 25, layer: 0 },
  );

  return {
    content: finishContent(c),
    options: { dynamicCapacity: 8 },
    envIntensity: 0.3,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0, distance: 9.5, target: [0, 0, 0] },
    setup(scene: Scene) {
      scene.setPosition(scene.spawn(ball, { materials: [blended] }), 1.4, 0, 0.35);
    },
    update(scene: Scene, t: number) {
      if (still) return;
      scene.setTextureTransform(volume, 'transmission', (t * 0.21) % 1, 0, 0, 1, 1);
      scene.setTextureTransform(volume, 'thickness', 0, (t * 0.33) % 1, 0, 1, 1);
    },
    shotCamera(camera) { lookAt(camera, 0, 0.12, 9.5, 0, 0, 0); },
  };
}
