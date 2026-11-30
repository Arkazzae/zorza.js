// `scene=specular`: KHR_materials_specular in every state its pipelines serve (ARCHITECTURE §6), under a
// shadowed spot light so the shadow pass draws its materials with their plain group-1 twins too:
//   back row   five white spheres, one specular each: weight 0 (Lambert only), weight 0.5, the defaults,
//              colour 10 (f0 0.4, the CompareSpecular model's factor), colour 25 in red only (f0 1 in red:
//              a red mirror with no diffuse part at all, since the diffuse part loses what the strongest
//              channel reflects, the extension's max_value)
//   middle row textured specular: one image holding colour (RGB) and weight (A) on a box, the weight alone
//              tiled three times on its own placement, the colour alone, the two from different images, and a
//              double-sided mask grille with a specular texture, which casts the shadow of its holes
//   front      a sphere with vertex colours and specular factors (the extended specular module), a box with
//              vertex colours whose normal map is placed on its own (the placed extended one), a panel with
//              that placed normal map alone (the placed one) and beside it the same panel without the
//              extension (the placed text of before, reading the array laid out for specular blocks), and two
//              spawned spheres that share one specular material (a dynamic draw and its shadow)
//   sides      a sphere with a morph target (squash) and the banded specular texture, placed with a fixed weight
//              on the right and spawned with a moving one on the left (the morph specular module, its shadow)

import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { lookAt, type Camera } from '../../src/scene/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, finish, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, grille, rivetNormal, type Pixel } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatX, quatY, type DemoScene } from './content.ts';
import { squash, withTargets } from './scene-morph.ts';
import { painted } from './scene-unlit.ts';

/** Colour in RGB (warm and cool bands) and weight in A (stripes): one image for both specular slots. */
function specularBands(size: number): Pixel {
  return (x, y, o, i) => {
    const band = Math.floor((x / size) * 4);
    o[i] = band % 2 === 0 ? 255 : 90; o[i + 1] = 200; o[i + 2] = band % 2 === 0 ? 90 : 255;
    o[i + 3] = Math.floor((y / size) * 8) % 2 === 0 ? 255 : 40;
  };
}

/** A checker of the weight in A (full and a tenth); RGB white, so the colour slot reads 1 there. */
function weightChecker(size: number, cells: number): Pixel {
  return (x, y, o, i) => {
    const on = ((Math.floor((x * cells) / size) + Math.floor((y * cells) / size)) & 1) === 1;
    o[i] = 255; o[i + 1] = 255; o[i + 2] = 255; o[i + 3] = on ? 255 : 26;
  };
}

export async function buildSpecularScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tFloor, tBands, tChecker, tGrille, tNormal] = (await Promise.all([
    bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [150, 146, 140], [110, 106, 100])),
    bitmapTexture('specular bands', 'specular', 128, specularBands(128)),
    bitmapTexture('specular checker', 'specular', 128, weightChecker(128, 4)),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 3)),
    bitmapTexture('rivets.normal', 'normal', 256, rivetNormal(256, 3, 2.5)),
  ])).map(t => addTexture(c, t));

  const white = { baseColorFactor: [0.8, 0.8, 0.8, 1], roughnessFactor: 0.3, metallicFactor: 0 };
  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.9, uvScaleOffset: [3, 3, 0, 0] });
  const factors = [
    addMaterial(c, { name: 'weight 0', ...white, specular: { factor: 0 } }),
    addMaterial(c, { name: 'weight 0.5', ...white, specular: { factor: 0.5 } }),
    addMaterial(c, { name: 'defaults', ...white, specular: {} }),
    addMaterial(c, { name: 'colour 10', ...white, specular: { colorFactor: [10, 10, 10] } }),
    addMaterial(c, { name: 'red 25', ...white, specular: { colorFactor: [25, 0, 0] } }),
  ];
  const mShared = addMaterial(c, { name: 'bands, shared', ...white, specular: { texture: tBands, colorTexture: tBands, colorFactor: [10, 10, 10] } });
  const mWeight = addMaterial(c, { name: 'weight tiled', ...white, specular: { texture: tChecker, colorFactor: [10, 10, 10], uv: [3, 0, 0, 3, 0, 0] } });
  const mColor = addMaterial(c, { name: 'colour only', ...white, specular: { colorTexture: tBands, colorFactor: [10, 10, 10] } });
  const mBoth = addMaterial(c, { name: 'both apart', ...white, specular: { texture: tChecker, colorTexture: tBands, colorFactor: [10, 10, 10] } });
  const mGrille = addMaterial(c, {
    name: 'specular grille', baseColorTexture: tGrille, baseColorFactor: [1, 0.55, 0.2, 1], alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true,
    roughnessFactor: 0.35, specular: { colorTexture: tBands, colorFactor: [10, 10, 10] },
  });
  const placedNormal = affineOfTransform({ offset: [0, 0], rotation: Math.PI / 5, scale: [2, 2] });
  const mPlaced = addMaterial(c, { name: 'placed normal, specular', ...white, normalTexture: tNormal, normalUv: placedNormal, specular: { colorFactor: [10, 10, 10] } });
  // The same without the extension: the placed text reading its blocks in an array laid out for specular blocks too.
  const mPlacedPlain = addMaterial(c, { name: 'placed normal', ...white, normalTexture: tNormal, normalUv: placedNormal });
  const mPainted = addMaterial(c, { name: 'painted, specular', ...white, baseColorFactor: [1, 1, 1, 1], specular: { factor: 0.5, colorFactor: [10, 10, 10] } });
  const mDynamic = addMaterial(c, { name: 'spawned, specular', ...white, specular: { colorFactor: [0, 25, 25] } });

  let b = builder(); plane(b, 10, 7, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });

  // Back row: factors on white spheres.
  b = builder(); sphere(b, 0.42, 40, 28);
  const ball = addMesh(c, finish(b, 'ball', { material: factors[0] }));
  factors.forEach((m, i) => addStatic(c, { mesh: ball, position: [-2.4 + i * 1.2, 0.42, -1.9], materials: [m] }));

  // Middle row: textured specular.
  b = builder(); box(b, 0.8, 0.8, 0.8, 4, 1);
  const cube = addMesh(c, finish(b, 'cube', { material: mShared }));
  addStatic(c, { mesh: cube, position: [-2.6, 0.4, -0.3], rotation: quatY(0.5) });
  addStatic(c, { mesh: cube, position: [-1.4, 0.4, -0.3], rotation: quatY(-0.4), materials: [mWeight] });
  addStatic(c, { mesh: cube, position: [-0.2, 0.4, -0.3], rotation: quatY(0.3), materials: [mColor] });
  addStatic(c, { mesh: cube, position: [1.0, 0.4, -0.3], rotation: quatY(-0.2), materials: [mBoth] });
  b = builder(); quad(b, 1.2, 1.2);
  const panel = addMesh(c, finish(b, 'grille', { material: mGrille }));
  addStatic(c, { mesh: panel, position: [2.4, 1.6, -0.4], rotation: quatX(-Math.PI / 2) });

  // Front: the placed and extended specular modules.
  b = builder(); sphere(b, 0.35, 32, 24);
  const rainbow = (x: number, y: number, z: number): number[] => [0.5 + x, 0.5 + y, 0.5 + z, 1];
  addStatic(c, { mesh: addMesh(c, painted(finish(b, 'painted ball', { material: mPainted }), rainbow)), position: [-2.2, 0.35, 1.3] });
  b = builder(); box(b, 0.7, 0.7, 0.7, 4, 1);
  const paintedCube = addMesh(c, painted(finish(b, 'painted cube', { material: mPlaced }), (x, y, z) => [x + 0.5, y + 0.5, z + 0.5, 1]));
  addStatic(c, { mesh: paintedCube, position: [-1.0, 0.35, 1.3], rotation: quatY(0.6) });
  b = builder(); quad(b, 0.9, 0.9);
  const placedPanel = addMesh(c, finish(b, 'placed panel', { material: mPlaced }));
  addStatic(c, { mesh: placedPanel, position: [0.2, 0.6, 1.2], rotation: quatY(-0.3) });
  addStatic(c, { mesh: placedPanel, position: [1.2, 0.6, 1.0], rotation: quatY(-0.3), materials: [mPlacedPlain] });

  // Sides: a morph target under a specular material, static and spawned.
  b = builder(); sphere(b, 0.42, 40, 28);
  const morphBall = addMesh(c, withTargets(b, finish(b, 'morph ball', { material: mShared }), [squash(0.5)], [0]));
  addStatic(c, { mesh: morphBall, position: [3.5, 0.42, -0.6], morphWeights: [0.6] });

  c.lights.push(
    { kind: 'spot', position: [1.0, 4.8, 2.8], direction: [-0.25, -1, -0.5], color: [1, 0.92, 0.8], intensity: 80, range: 12, innerAngle: 0.5, outerAngle: 0.85, layer: 0, castShadows: true },
    { kind: 'point', position: [-3.4, 2.0, 2.4], color: [0.6, 0.75, 1], intensity: 12, range: 9, layer: 0 },
  );

  const spawned: number[] = [];
  const weight = new Float32Array(1);
  let morphed = 0;
  return {
    content: finishContent(c),
    options: { dynamicCapacity: 8 },
    envIntensity: 0.3,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.3, distance: 7.5, target: [0, 0.6, -0.2] },
    setup(scene: Scene) {
      for (let i = 0; i < 2; i++) {
        const h = scene.spawn(ball, { materials: [mDynamic] });
        scene.setPosition(h, 1.5 + i * 1.0, 0.42, 1.3);
        spawned.push(h);
      }
      morphed = scene.spawn(morphBall, { morphWeights: [0.3] });
      scene.setPosition(morphed, -3.4, 0.42, 0.4);
      scene.envIntensity = 0.3;
    },
    update(scene: Scene, t: number) {
      scene.setPosition(spawned[1], 2.5, 0.42 + 0.25 * (1 + Math.sin(t * 1.3)), 1.3);
      weight[0] = 0.5 + 0.5 * Math.sin(t * 1.7);
      scene.setMorphWeights(morphed, weight);
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 2.8, 5.8, 0, 0.6, -0.2);
    },
  };
}
