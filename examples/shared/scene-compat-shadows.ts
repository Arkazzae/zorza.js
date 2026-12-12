// `scene=compat-shadows`: the backend comparison fixture for shadow maps (docs/development/plan-0.6.0.md, milestone 4),
// drawn the same on WebGPU and WebGL 2 (backend=webgpu|webgl2). Every caster is lopsided, so a tile drawn upside
// down, mirrored, on the wrong cube face or in the wrong place of the atlas moves a shadow instead of hiding in a
// symmetric one. One shadowed light per layer (the viewer's `only=` keeps the listed layers, as in compat-lit):
//   layer 0   a point light low over the middle, a different caster on each side of it: an L of boxes (+Z), a
//             post (+X), a ball (−X), a grille with holes (−Z, alpha-tested), a block under it (−Y)
//   layer 1   a spot from the upper left onto an F of boxes, the long bar stretched by a per-axis scale
//   layer 2   the sun from the left with two cascades over a far, uneven floor, and a tower outside the view
//             (left) whose shadow reaches into it
// A skinned capsule bends between the point light and the spot (skinned casters), a skinned sheet with the grille's
// alpha-tested material lies tilted under the spot in front of the F and curls with the capsule's joints (an
// alpha-masked skinned caster: its holes show in the spot's shadow), and a box circles the point light at the frame's
// time (a dynamic caster redrawing the faces it passes). `jointPad` unused joints allocated first place the skinned
// palette that far into the joint table; the image must not change.

import * as mat34 from '../../src/core/math/mat34.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, capsule, finish, grid, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, grille } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, srgb, type DemoScene } from './content.ts';

export async function buildCompatShadowsScene(keep: string | null = null, jointPad = 0): Promise<DemoScene> {
  const c = contentBuilder();
  const [tFloor, tGrille] = (await Promise.all([
    bitmapTexture('floor', 'baseColor', 256, checker(16, 256, [200, 196, 188], [150, 146, 140])),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 4)),
  ])).map(t => addTexture(c, t));

  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.9, uvScaleOffset: [6, 6, 0, 0] });
  const mWhite = addMaterial(c, { name: 'white', baseColorFactor: srgb(230, 228, 222), roughnessFactor: 0.7 });
  const mRed = addMaterial(c, { name: 'red', baseColorFactor: srgb(200, 60, 40), roughnessFactor: 0.5 });
  const mBlue = addMaterial(c, { name: 'blue', baseColorFactor: srgb(60, 90, 200), roughnessFactor: 0.5 });
  const mGrille = addMaterial(c, { name: 'grille', baseColorTexture: tGrille, alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true, roughnessFactor: 0.6 });

  let b = builder(); plane(b, 24, 24, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });
  b = builder(); box(b, 1, 1, 1);
  const cube = addMesh(c, finish(b, 'cube', { material: mWhite }));

  // Layer 0: around the point light at (0, 1.4, 0).
  addStatic(c, { mesh: cube, position: [0, 0.2, 1.4], scale: [1.0, 0.4, 0.3], materials: [mRed] });   // L, long bar
  addStatic(c, { mesh: cube, position: [0.35, 0.2, 1.85], scale: [0.3, 0.4, 0.6], materials: [mRed] }); // L, foot
  addStatic(c, { mesh: cube, position: [1.5, 0.6, 0.3], scale: [0.2, 1.2, 0.2] });                   // post, off centre
  b = builder(); sphere(b, 0.3, 32, 20);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ball', { material: mBlue })), position: [-1.4, 0.7, -0.3] });
  b = builder(); quad(b, 1.2, 1.0);
  addStatic(c, { mesh: addMesh(c, finish(b, 'grille', { material: mGrille })), position: [0.2, 0.9, -1.3], rotation: quatY(0.2) });
  addStatic(c, { mesh: cube, position: [0.25, 0.15, 0.1], scale: [0.5, 0.3, 0.2], rotation: quatY(0.6), materials: [mBlue] });

  // Layer 1: an F under the spot at the left.
  addStatic(c, { mesh: cube, position: [-4.0, 0.15, -1.2], scale: [0.25, 0.3, 1.6] });                 // stem
  addStatic(c, { mesh: cube, position: [-3.55, 0.15, -1.85], scale: [0.7, 0.3, 0.25], materials: [mRed] }); // top arm
  addStatic(c, { mesh: cube, position: [-3.65, 0.15, -1.2], scale: [0.5, 0.3, 0.25], materials: [mRed] });  // middle arm

  // Layer 2: uneven ground far off and a tower outside the view at the left.
  for (let i = 0; i < 5; i++) addStatic(c, { mesh: cube, position: [-3 + i * 2.2, 0.3 + 0.2 * i, -6 - i * 1.5], scale: [0.8, 0.6 + 0.4 * i, 0.8], rotation: quatY(0.3 * i) });
  addStatic(c, { mesh: cube, position: [-10.5, 2.5, -1], scale: [0.6, 5, 0.6] });

  b = builder(); capsule(b, 0.14, 1.1, 20, 24, true);
  const capsuleMesh = addMesh(c, finish(b, 'capsule', { layout: 'skinned', material: mWhite }));
  // A sheet 1.1 m long and 0.9 m wide in the YZ plane, skinned as the capsule is (joints 0, 1 and 2 at its foot,
  // middle and top) and showing half the grille's pattern, so its four holes are wider than the spot's filter.
  b = builder();
  grid(b, 4, 16, (u, v, o) => { o.p = [0, v * 1.1, (u - 0.5) * 0.9]; o.n = [1, 0, 0]; }, {
    uv: (u, v) => [u * 0.5, v * 0.5],
    skin: (p) => {
      const t = Math.min(1, Math.max(0, p[1] / 1.1)) * 2;
      return t <= 1 ? { joints: [0, 1, 0, 0], weights: [1 - t, t, 0, 0] } : { joints: [1, 2, 0, 0], weights: [2 - t, t - 1, 0, 0] };
    },
  });
  const maskedSheet = addMesh(c, finish(b, 'grille sheet', { layout: 'skinned', material: mGrille }));
  b = builder(); box(b, 0.25, 0.25, 0.25);
  const orbiter = addMesh(c, finish(b, 'orbiter', { material: mRed }));

  c.lights.push(
    { kind: 'point', position: [0, 1.4, 0], color: [1, 0.85, 0.7], intensity: 9, range: 7, layer: 0, castShadows: true },
    { kind: 'spot', position: [-2.2, 4.2, 0.6], direction: [-0.4, -1, -0.45], color: [0.7, 0.85, 1], intensity: 60, range: 10, innerAngle: 0.3, outerAngle: 0.5, layer: 1, castShadows: true },
    { kind: 'directional', direction: [0.75, -1, -0.15], color: [1, 0.95, 0.85], intensity: 1.6, layer: 2, castShadows: true, shadow: { cascades: 2, distance: 30 } },
  );

  let joints = 0, bend = 0, orbit = 0;
  const j1 = mat34.create(), j2 = mat34.create(), k = mat34.create();
  const rotZAbout = (out: Float32Array, angle: number, py: number): void => {
    const cs = Math.cos(angle), sn = Math.sin(angle);
    out[0] = cs; out[1] = -sn; out[2] = 0; out[3] = sn * py;
    out[4] = sn; out[5] = cs; out[6] = 0; out[7] = py * (1 - cs);
    out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0;
  };

  return {
    content: finishContent(c),
    options: { dynamicCapacity: 16, ambient: { intensity: 0.25, sky: [0.5, 0.6, 0.8], ground: [0.25, 0.2, 0.15] } },
    envIntensity: 0.3,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.35, distance: 8, target: [-0.8, 0.5, -0.5] },
    setup(scene: Scene) {
      if (keep !== null) {
        const layers = new Set(keep.split(',').filter(s => s !== '').map(Number));
        for (let i = 0; i < 3; i++) scene.setLayerIntensity(i, layers.has(i) ? 1 : 0);
      }
      if (jointPad > 0) scene.allocateJoints(jointPad);
      joints = scene.allocateJoints(3);
      bend = scene.spawn(capsuleMesh, { jointOffset: joints });
      scene.setPosition(bend, -1.6, 0, 1.0);
      // Tilted 66° about Z, so the sheet rises gently along +X and faces the spot above it.
      const sheet = scene.spawn(maskedSheet, { jointOffset: joints });
      scene.setPosition(sheet, -3.4, 0.25, -0.1);
      scene.setRotation(sheet, 'z', -1.15);
      orbit = scene.spawn(orbiter);
    },
    update(scene: Scene, t: number) {
      rotZAbout(j1, 0.4 * Math.sin(t * 1.5), 1.1 * 0.25);
      rotZAbout(k, 0.6 * Math.sin(t * 1.5 + 0.8), 1.1 * 0.6);
      mat34.mul(j2, j1, k);
      mat34.write(scene.joints, (joints + 1) * 12, j1);
      mat34.write(scene.joints, (joints + 2) * 12, j2);
      scene.markJoints(joints, 3);
      scene.setPosition(orbit, 0.9 * Math.cos(t * 0.7), 0.8, 0.9 * Math.sin(t * 0.7));
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0.5, 4.2, 6.8, -1.2, 0.3, -0.8);
    },
  };
}
