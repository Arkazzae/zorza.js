// `scene=placement`: texture placement per material (ARCHITECTURE §7). Six
// panels share one mesh and one set of four textures; only their materials
// differ:
//   top row     as authored · tiled ×3 (uvScaleOffset, folded into the instance
//               record: no shader work) · normal map alone turned 30° and tiled ×2
//   bottom row  ORM alone tiled ×4 along U · emissive alone mirrored and turned
//               90° · everything at once on a tiled, shifted base
// A grille canopy tiled ×3 the same way stands over the floor under a
// shadowed spot light: its shadow must show the tiled holes, since shadow depth
// reads the same record. `placed=0` leaves the per-texture placements out (the
// same draws and textures on the default pipelines), which is the pair for
// measuring what the placement code costs. `layers=N` stands N blended copies
// of the last panel's material across the view, so every pixel runs that
// variant N more times and its cost rises above the noise.

import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { lookAt, type Camera } from '../../src/scene/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { builder, finish, plane, quad } from './mesh-gen.ts';
import { bitmapTexture, checker, grille, ormRamp, rivetNormal, runes, uvGrid } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatX, type DemoScene } from './content.ts';

export async function buildPlacementScene(placed: boolean, layers = 0): Promise<DemoScene> {
  const c = contentBuilder();
  const [tBase, tNormal, tOrm, tEmissive, tGrille, tFloor] = (await Promise.all([
    bitmapTexture('uv grid', 'baseColor', 512, uvGrid(512)),
    bitmapTexture('rivets.normal', 'normal', 512, rivetNormal(512, 3, 2.5)),
    bitmapTexture('orm ramp', 'orm', 256, ormRamp(256, 4)),
    bitmapTexture('runes', 'emissive', 256, runes(256)),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 2)),
    bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [168, 164, 156], [128, 124, 118])),
  ])).map(t => addTexture(c, t));

  const all = { baseColorTexture: tBase, normalTexture: tNormal, ormTexture: tOrm, emissiveTexture: tEmissive, emissiveFactor: [0.5, 0.35, 0.15], roughnessFactor: 0.8, metallicFactor: 1 };
  // The per-texture placements, left out with placed=0.
  const own = <T>(fields: T): T | Record<string, never> => (placed ? fields : {});
  const normalUv = affineOfTransform({ offset: [0, 0], rotation: Math.PI / 6, scale: [2, 2] });
  const ormUv = affineOfTransform({ offset: [0, 0], rotation: 0, scale: [4, 1] });
  const emissiveUv = affineOfTransform({ offset: [1, 0], rotation: Math.PI / 2, scale: [-1, 1] });
  const materials = [
    addMaterial(c, { name: 'as authored', ...all }),
    addMaterial(c, { name: 'tiled', ...all, uvScaleOffset: [3, 3, 0, 0] }),
    addMaterial(c, { name: 'normal placed', ...all, ...own({ normalUv }) }),
    addMaterial(c, { name: 'orm placed', ...all, ...own({ ormUv }) }),
    addMaterial(c, { name: 'emissive placed', ...all, ...own({ emissiveUv }) }),
    addMaterial(c, { name: 'all placed', ...all, uvScaleOffset: [2, 2, 0.25, 0], ...own({ normalUv, ormUv, emissiveUv }) }),
  ];
  const b = builder(); quad(b, 2, 2);
  const panel = addMesh(c, finish(b, 'panel', { material: materials[0] }));
  materials.forEach((m, i) => addStatic(c, { mesh: panel, position: [(i % 3 - 1) * 2.1, 3.25 - Math.floor(i / 3) * 2.1, 0], materials: [m] }));

  if (layers > 0) {
    const veil = addMaterial(c, {
      name: 'all placed, blended', ...all, baseColorFactor: [1, 1, 1, 0.08], alphaMode: 'blend', doubleSided: true,
      uvScaleOffset: [2, 2, 0.25, 0], ...own({ normalUv, ormUv, emissiveUv }),
    });
    // From 1.4 to 4.2 m in front of the shot camera, each wide enough to cover the whole view.
    for (let k = 0; k < layers; k++) addStatic(c, { mesh: panel, position: [0, 2.4, 4.9 - 2.8 * k / Math.max(1, layers - 1)], materials: [veil], scale: 4 });
  }

  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.9, uvScaleOffset: [4, 2, 0, 0] });
  const f = builder(); plane(f, 6.4, 3.2, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(f, 'floor', { material: mFloor })), position: [0, 0, 1.6] });
  const mGrille = addMaterial(c, { name: 'grille tiled', baseColorTexture: tGrille, alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true, roughnessFactor: 0.5, metallicFactor: 0.6, uvScaleOffset: [3, 3, 0, 0] });
  const g = builder(); quad(g, 1.6, 1.6);
  addStatic(c, { mesh: addMesh(c, finish(g, 'canopy', { material: mGrille })), position: [0, 0.75, 1.7], rotation: quatX(-Math.PI / 2) });

  c.lights.push(
    { kind: 'spot', position: [0.4, 3.4, 2.3], direction: [-0.12, -1, -0.18], color: [1, 0.9, 0.78], intensity: 60, range: 9, innerAngle: 0.45, outerAngle: 0.75, layer: 0, castShadows: true },
    { kind: 'point', position: [-2.6, 2.6, 2.8], color: [0.8, 0.88, 1], intensity: 26, range: 12, layer: 0 },
    { kind: 'point', position: [2.8, 1.4, 2.4], color: [1, 0.86, 0.7], intensity: 14, range: 10, layer: 0 },
  );
  return {
    content: finishContent(c),
    options: { dynamicCapacity: 1 },
    envIntensity: 0.25,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.12, distance: 6.4, target: [0, 1.9, 0] },
    setup(scene: Scene) { scene.envIntensity = 0.25; },
    update() {},
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 2.7, 6.3, 0, 1.85, 0);
    },
  };
}
