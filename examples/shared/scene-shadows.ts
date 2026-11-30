// `scene=shadows`: the shadow-map test bench. A ground plane with the cases
// that show shadow artefacts at a glance:
//   contact     cubes and spheres resting on the floor (no gap under them =
//               no peter-panning), a cube on a table top;
//   acne        a long ramp and the floor lit at a grazing angle by the cool
//               spot (no moiré bands on lit surfaces);
//   leaking     a 4 cm wall with the warm spot behind it (the floor on the
//               camera side must stay dark right up to the wall's foot);
//   alpha       a grille canopy with alpha-mask holes casting a dotted shadow;
//   dynamic     orbiting cubes, a bouncing ball, a tumbling panel and a
//               bending skinned capsule cast into cached static depth.
// Three shadowed spot lights (the warm key over the table moves on a slow
// orbit; the grazing cool spot and the wall spot are still) and one shadowed
// point light (cube faces) low between the ramp, the red cube and the table,
// plus one unshadowed fill.

import * as mat34 from '../../src/core/math/mat34.ts';
import { lookAt, type Camera } from '../../src/scene/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, capsule, cylinder, finish, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, grille, planks } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, srgb, type DemoScene } from './content.ts';

export const SPOT_KEY = 0;
export const SPOT_GRAZE = 1;
export const SPOT_WALL = 2;
export const POINT_LAMP = 3;

export async function buildShadowsScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tChecker, tPlanks, tGrille] = await Promise.all([
    bitmapTexture('checker', 'baseColor', 512, checker(8, 512, [200, 194, 182], [120, 114, 104])),
    bitmapTexture('planks', 'baseColor', 512, planks(512, [170, 124, 84])),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 6)),
  ].map(p => p.then(t => addTexture(c, t))));
  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tChecker, roughnessFactor: 0.85 });
  const mWood = addMaterial(c, { name: 'wood', baseColorTexture: tPlanks, roughnessFactor: 0.6 });
  const mPlaster = addMaterial(c, { name: 'plaster', baseColorFactor: srgb(205, 200, 190), roughnessFactor: 0.9 });
  const mRed = addMaterial(c, { name: 'red', baseColorFactor: srgb(170, 50, 40), roughnessFactor: 0.5 });
  const mBlue = addMaterial(c, { name: 'blue', baseColorFactor: srgb(50, 90, 170), roughnessFactor: 0.4 });
  const mBrass = addMaterial(c, { name: 'brass', baseColorFactor: srgb(220, 180, 110), metallicFactor: 1, roughnessFactor: 0.35 });
  const mGrille = addMaterial(c, { name: 'grille', baseColorTexture: tGrille, alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true, roughnessFactor: 0.5, metallicFactor: 0.6 });
  const mSkin = addMaterial(c, { name: 'capsule', baseColorFactor: srgb(160, 120, 96), roughnessFactor: 0.55 });
  const mLamp = addMaterial(c, { name: 'lamp', baseColorFactor: [0, 0, 0, 1], emissiveFactor: [12, 9, 5], roughnessFactor: 1 });

  let b = builder(); plane(b, 24, 24, 8, 8, 12);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })) });
  // Pillars of several heights along the back.
  b = builder(); box(b, 0.6, 1, 0.6, 1, 1);
  const pillar = addMesh(c, finish(b, 'pillar', { material: mPlaster }));
  for (let i = 0; i < 6; i++) addStatic(c, { mesh: pillar, position: [-5 + i * 2, 1 + (i % 3) * 0.5, -5], scale: 2 + (i % 3) });
  // Contact: cubes and spheres resting on the floor.
  b = builder(); box(b, 1, 1, 1, 1, 1);
  const cube = addMesh(c, finish(b, 'cube', { material: mRed }));
  addStatic(c, { mesh: cube, position: [-3, 0.5, 1.5], rotation: quatY(0.4) });
  addStatic(c, { mesh: cube, position: [-1.6, 0.2, 2.6], rotation: quatY(-0.3), scale: 0.4 });
  b = builder(); sphere(b, 0.5, 48, 32);
  const ball = addMesh(c, finish(b, 'ball', { material: mBlue }));
  addStatic(c, { mesh: ball, position: [2.5, 0.5, 2] });
  addStatic(c, { mesh: ball, position: [3.6, 0.25, 1.1], scale: 0.5 });
  // A table: thin top on four legs, a small cube on top.
  b = builder(); box(b, 2.4, 0.05, 1.4, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'table top', { material: mWood })), position: [0, 0.9, 0] });
  b = builder(); cylinder(b, 0.05, 0.875, 16, 1);
  const leg = addMesh(c, finish(b, 'leg', { material: mWood }));
  for (const [x, z] of [[-1.1, -0.6], [1.1, -0.6], [-1.1, 0.6], [1.1, 0.6]]) addStatic(c, { mesh: leg, position: [x, 0.4375, z] });
  addStatic(c, { mesh: cube, position: [0.5, 0.925 + 0.15, 0.1], scale: 0.3, rotation: quatY(0.7) });
  // Leaking: a 4 cm wall, the wall spot behind it.
  b = builder(); box(b, 4, 2.5, 0.04, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'thin wall', { material: mPlaster })), position: [6.5, 1.25, -1.5], rotation: quatY(Math.PI / 2) });
  // Acne: a long, shallow ramp.
  b = builder(); box(b, 5, 0.1, 1.2, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ramp', { material: mWood })), position: [-5.5, 0.6, -1.6], rotation: [0, 0, Math.sin(0.12), Math.cos(0.12)] });
  // Alpha-tested caster.
  b = builder(); quad(b, 1.6, 1.6, 1);
  // A horizontal canopy under the key light, so its holes print on the floor.
  addStatic(c, { mesh: addMesh(c, finish(b, 'grille', { material: mGrille })), position: [3.0, 2.1, -0.8], rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] });
  // The point light's bulb (does not cast: the light sits inside it).
  b = builder(); sphere(b, 0.08, 16, 10);
  addStatic(c, { mesh: addMesh(c, finish(b, 'bulb', { material: mLamp })), position: [-2.4, 1.1, -1.6], castShadows: false });

  // Dynamic casters.
  b = builder(); box(b, 0.5, 0.5, 0.5, 1, 1);
  const smallCube = addMesh(c, finish(b, 'small cube', { material: mBrass }));
  b = builder(); sphere(b, 0.3, 32, 20);
  const bouncer = addMesh(c, finish(b, 'bouncer', { material: mRed }));
  b = builder(); box(b, 1.2, 0.8, 0.03, 1, 1);
  const panel = addMesh(c, finish(b, 'panel', { material: mBlue }));
  b = builder(); capsule(b, 0.2, 1.5, 24, 28, true);
  const figure = addMesh(c, finish(b, 'figure', { layout: 'skinned', material: mSkin }));

  c.lights.push(
    { kind: 'spot', position: [1.5, 5.5, 2.5], direction: [-0.25, -1, -0.45], color: [1, 0.85, 0.68], intensity: 150, range: 16, innerAngle: 0.45, outerAngle: 0.7, layer: 0, castShadows: true },
    { kind: 'spot', position: [-10, 2.4, 3.5], direction: [0.62, -0.2, -0.76], color: [0.6, 0.72, 1], intensity: 70, range: 22, innerAngle: 0.3, outerAngle: 0.5, layer: 0, castShadows: true },
    { kind: 'spot', position: [8.5, 2.6, -1.5], direction: [-1, -0.55, 0], color: [1, 0.6, 0.3], intensity: 30, range: 10, innerAngle: 0.5, outerAngle: 0.8, layer: 0, castShadows: true },
    { kind: 'point', position: [-2.4, 1.1, -1.6], color: [1, 0.75, 0.45], intensity: 5, range: 8, layer: 0, castShadows: true },
    { kind: 'point', position: [4, 4, 6], color: [0.5, 0.55, 0.7], intensity: 1.5, range: 10, layer: 0 },
  );
  const content = finishContent(c);
  const cubes = new Int32Array(4);
  let bounceH = 0, panelH = 0, figureH = 0, jointBase = 0;
  const j1 = mat34.create(), j2 = mat34.create(), k = mat34.create();
  const rotZAbout = (out: Float32Array, angle: number, py: number): void => {
    const cs = Math.cos(angle), sn = Math.sin(angle);
    out[0] = cs; out[1] = -sn; out[2] = 0; out[3] = sn * py;
    out[4] = sn; out[5] = cs; out[6] = 0; out[7] = py * (1 - cs);
    out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0;
  };
  return {
    content,
    options: { dynamicCapacity: 16 },
    envIntensity: 0.12,
    exposure: 1,
    orbit: { yaw: 0.35, pitch: 0.45, distance: 13, target: [0, 0.8, 0] },
    setup(scene: Scene) {
      for (let i = 0; i < cubes.length; i++) cubes[i] = scene.spawn(smallCube);
      bounceH = scene.spawn(bouncer);
      panelH = scene.spawn(panel);
      jointBase = scene.allocateJoints(3);
      figureH = scene.spawn(figure, { jointOffset: jointBase });
      scene.setTransform(figureH, 1.8, 0, -2.2, 0, 0, 0, 1, 1);
      scene.envIntensity = 0.12;
    },
    update(scene: Scene, t: number) {
      for (let i = 0; i < cubes.length; i++) {
        const a = t * 0.6 + (i / cubes.length) * Math.PI * 2;
        const s = Math.sin(t + i), cs = Math.cos(t + i);
        scene.setTransform(cubes[i], Math.cos(a) * 1.8, 1.6 + 0.3 * Math.sin(t * 1.3 + i), Math.sin(a) * 1.8, s * 0.38, 0.6 * s, 0, cs, 1);
      }
      const phase = (t * 0.9) % 1;
      scene.setPosition(bounceH, -0.8, 0.3 + 2.2 * 4 * phase * (1 - phase), 3.2);
      const pa = t * 0.7;
      scene.setTransform(panelH, 4.6, 1.2, 0.4, Math.sin(pa / 2) * 0.6, Math.sin(pa / 2) * 0.8, 0, Math.cos(pa / 2), 1);
      rotZAbout(j1, 0.35 * Math.sin(t * 1.5), 1.5 * 0.25);
      rotZAbout(k, 0.55 * Math.sin(t * 1.5 + 0.8), 1.5 * 0.6);
      mat34.mul(j2, j1, k);
      mat34.write(scene.joints, (jointBase + 1) * 12, j1);
      mat34.write(scene.joints, (jointBase + 2) * 12, j2);
      scene.markJoints(jointBase, 3);
      // The key light circles slowly over the table, always aimed at its centre.
      const la = 0.9 + t * 0.25;
      const lx = 1.5 + Math.cos(la) * 1.2, lz = 1 + Math.sin(la) * 1.2;
      scene.setLightPosition(SPOT_KEY, lx, 5.5, lz);
      scene.setLightDirection(SPOT_KEY, -lx * 0.9, -5.5, -lz * 0.9);
    },
    shotCamera(camera: Camera, frame: number) {
      const yaw = 0.35 + 0.25 * Math.sin((frame / 600) * Math.PI * 2);
      const d = 13, pitch = 0.45;
      lookAt(camera, Math.sin(yaw) * Math.cos(pitch) * d, 0.8 + Math.sin(pitch) * d, Math.cos(yaw) * Math.cos(pitch) * d, 0, 0.8, 0);
    },
  };
}

