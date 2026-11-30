// `scene=materials`: a roughness × metallic sphere grid, normal-mapped props
// (one with a mirrored-UV face), alpha mask, blend, emissive, a double-sided
// two-material panel, a uint32-index mesh, a bending skinned capsule, spot and
// point lights in four light layers with animated layer intensities, and a
// baked per-layer lightmap on the ground so flicker moves bounce light too.

import { toHalf } from '../../src/gpu/resources.ts';
import * as mat34 from '../../src/core/math/mat34.ts';
import { lookAt, type Camera } from '../../src/scene/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, capsule, finish, roundedPanel, plane, quad, sphere, torus } from './mesh-gen.ts';
import {
  bitmapTexture, checker, panelBack, panelFace, grille, ormRamp, planks, pngTexture, rivetNormal, runes, uvGrid,
} from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatX, quatY, srgb, type DemoScene } from './content.ts';

const GROUND = 14;
const LM = 64;

const LAMPS = [[-1.6, 1.0, 0.2], [1.8, 1.0, 0.3]];

function lightmapData(): Uint16Array {
  const layers = 4;
  const data = new Uint16Array(LM * LM * layers * 4);
  for (let l = 0; l < layers; l++) {
    for (let y = 0; y < LM; y++) {
      for (let x = 0; x < LM; x++) {
        const wx = ((x + 0.5) / LM - 0.5) * GROUND, wz = ((y + 0.5) / LM - 0.5) * GROUND;
        let r = 0, g = 0, b = 0;
        if (l === 0) {
          // Soft sky/ceiling bounce, darker towards the sphere wall.
          const k = 0.035 * (0.55 + 0.45 * Math.min(1, Math.max(0, (wz + 3) / 5)));
          r = k * 1.0; g = k * 0.85; b = k * 0.7;
        } else if (l === 1) {
          for (const [cx, , cz] of LAMPS) {
            const d2 = (wx - cx) ** 2 + (wz - cz) ** 2;
            const k = 0.22 * Math.exp(-d2 / 1.4);
            r += k; g += k * 0.55; b += k * 0.22;
          }
        } else if (l === 2) {
          const k = 0.09 * Math.exp(-((wx + 3.5) ** 2) / 5) * Math.exp(-((wz + 1) ** 2) / 12);
          r = k * 0.5; g = k * 0.65; b = k;
        } else {
          const d2 = wx * wx + (wz + 2.2) ** 2;
          const k = 0.12 * Math.exp(-d2 / 0.9);
          r = k; g = k * 0.12; b = k * 0.08;
        }
        const o = ((l * LM + y) * LM + x) * 4;
        data[o] = toHalf(r); data[o + 1] = toHalf(g); data[o + 2] = toHalf(b); data[o + 3] = toHalf(1);
      }
    }
  }
  return data;
}

export async function buildMaterialsScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tChecker, tUv, tNormal, tOrm, tRunes, tGrille, tFace, tBack, tPlanks] = await Promise.all([
    bitmapTexture('checker', 'baseColor', 512, checker(8, 512, [205, 196, 178], [96, 86, 74])),
    bitmapTexture('uvgrid', 'baseColor', 512, uvGrid(512)),
    bitmapTexture('rivets.normal', 'normal', 512, rivetNormal(512, 6, 1.6)),
    bitmapTexture('rivets.orm', 'orm', 512, ormRamp(512, 6)),
    bitmapTexture('runes', 'emissive', 256, runes(256)),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 5)),
    pngTexture('panel.face', 'baseColor', 256, panelFace(256)),
    bitmapTexture('panel.back', 'baseColor', 256, panelBack(256)),
    bitmapTexture('planks', 'baseColor', 512, planks(512, [170, 120, 80])),
  ].map(p => p.then(t => addTexture(c, t))));

  const mGround = addMaterial(c, { name: 'ground', baseColorTexture: tChecker, normalTexture: tNormal, normalScale: 0.5, roughnessFactor: 0.8 });
  // 35 materials sharing one (default) texture set → one bind group, one instanced draw.
  const gridMaterials: number[] = [];
  for (let j = 0; j < 5; j++) for (let i = 0; i < 7; i++) {
    gridMaterials.push(addMaterial(c, {
      name: `grid.r${i}.m${j}`, baseColorFactor: srgb(232, 160, 128),
      roughnessFactor: 0.06 + (i / 6) * 0.94, metallicFactor: j / 4,
    }));
  }
  const mTorus = addMaterial(c, { name: 'rivet metal', baseColorFactor: srgb(235, 228, 215), normalTexture: tNormal, ormTexture: tOrm, roughnessFactor: 1, metallicFactor: 1 });
  const mBox = addMaterial(c, { name: 'uv box', baseColorTexture: tUv, normalTexture: tNormal, roughnessFactor: 0.45 });
  const mUvSphere = addMaterial(c, { name: 'uv sphere', baseColorTexture: tUv, normalTexture: tNormal, normalScale: 0.8, roughnessFactor: 0.3 });
  const mGrille = addMaterial(c, { name: 'grille', baseColorTexture: tGrille, alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true, roughnessFactor: 0.55, metallicFactor: 0.6 });
  const mGlassBlue = addMaterial(c, { name: 'glass blue', baseColorFactor: [0.45, 0.65, 1.0, 0.3], roughnessFactor: 0.06, alphaMode: 'blend' });
  const mGlassRed = addMaterial(c, { name: 'glass red', baseColorFactor: [1.0, 0.3, 0.22, 0.45], roughnessFactor: 0.12, alphaMode: 'blend' });
  const mRunes = addMaterial(c, { name: 'runes', baseColorFactor: srgb(40, 36, 34), emissiveTexture: tRunes, emissiveFactor: [6, 4, 2.4], roughnessFactor: 0.7 });
  const mFace = addMaterial(c, { name: 'panel face', baseColorTexture: tFace, roughnessFactor: 0.42, doubleSided: false });
  const mBack = addMaterial(c, { name: 'panel back', baseColorTexture: tBack, roughnessFactor: 0.42 });
  const mFlame = addMaterial(c, { name: 'flame', baseColorFactor: [0, 0, 0, 1], emissiveFactor: [14, 7.5, 2.6], roughnessFactor: 1 });
  const mSkin = addMaterial(c, { name: 'capsule', baseColorFactor: srgb(150, 112, 92), roughnessFactor: 0.55 });
  const mPlanks = addMaterial(c, { name: 'planks sphere', baseColorTexture: tPlanks, normalTexture: tNormal, normalScale: 0.4, roughnessFactor: 0.5 });

  let b = builder(); plane(b, GROUND, GROUND, 8, 8, 7, true);
  const ground = addMesh(c, finish(b, 'ground', { material: mGround }));
  b = builder(); sphere(b, 0.3, 48, 32);
  const gridSphere = addMesh(c, finish(b, 'grid sphere', { material: gridMaterials[0] }));
  b = builder(); torus(b, 0.45, 0.17, 72, 28);
  const torusMesh = addMesh(c, finish(b, 'torus', { material: mTorus }));
  // Face 0 (+Z, towards the camera) has mirrored u: bitangent sign −1 path.
  b = builder(); box(b, 0.8, 0.8, 0.8, 1, 1, 0);
  const boxMesh = addMesh(c, finish(b, 'box mirrored', { material: mBox }));
  b = builder(); sphere(b, 0.45, 64, 40);
  const uvSphere = addMesh(c, finish(b, 'uv sphere', { material: mUvSphere }));
  b = builder(); quad(b, 1.4, 1.4, 1);
  const grilleMesh = addMesh(c, finish(b, 'grille', { material: mGrille }));
  b = builder(); sphere(b, 0.35, 40, 28);
  const glass = addMesh(c, finish(b, 'glass', { material: mGlassBlue }));
  b = builder(); box(b, 1.6, 0.36, 0.06, 1, 1);
  const panel = addMesh(c, finish(b, 'rune panel', { material: mRunes }));
  b = builder(); sphere(b, 0.05, 12, 8);
  const flame = addMesh(c, finish(b, 'flame', { material: mFlame }));
  b = builder(); roundedPanel(b, 0.5, 0.7, 0.01, 0.04, 4, mFace, mBack);
  const panelMesh = addMesh(c, finish(b, 'panel'));
  b = builder(); capsule(b, 0.18, 1.4, 24, 28, true);
  const capsuleMesh = addMesh(c, finish(b, 'capsule', { layout: 'skinned', material: mSkin }));
  // > 65 535 vertices: uint32 index path.
  b = builder(); sphere(b, 0.5, 320, 240);
  const bigSphere = addMesh(c, finish(b, 'big sphere', { material: mPlanks }));

  addStatic(c, { mesh: ground, lightmap: { atlas: 0, scale: [1, 1], offset: [0, 0] } });
  for (let j = 0; j < 5; j++) for (let i = 0; i < 7; i++) {
    addStatic(c, { mesh: gridSphere, position: [(i - 3) * 0.8, 0.55 + j * 0.72, -3.2], materials: [gridMaterials[j * 7 + i]] });
  }
  addStatic(c, { mesh: torusMesh, position: [-2.5, 0.64, -0.9], rotation: quatX(Math.PI / 2) });
  addStatic(c, { mesh: boxMesh, position: [-1.0, 0.4, -0.7], rotation: quatY(0.35) });
  addStatic(c, { mesh: uvSphere, position: [0.5, 0.45, -0.7] });
  addStatic(c, { mesh: grilleMesh, position: [2.3, 0.72, -0.9], rotation: quatY(-0.5) });
  addStatic(c, { mesh: glass, position: [-1.7, 0.35, 0.8] });
  addStatic(c, { mesh: glass, position: [1.5, 0.35, 0.9], materials: [mGlassRed] });
  addStatic(c, { mesh: panel, position: [0, 0.18, -2.3] });
  for (const p of LAMPS) addStatic(c, { mesh: flame, position: [p[0], p[1] - 0.12, p[2]] });

  c.lights.push(
    { kind: 'spot', position: [3.5, 5.5, 3.8], direction: [-3.5, -4.4, -6.2], color: [1, 0.86, 0.72], intensity: 55, range: 22, innerAngle: 0.42, outerAngle: 0.62, layer: 0 },
    { kind: 'point', position: LAMPS[0], color: [1, 0.62, 0.3], intensity: 2.2, range: 4.5, layer: 1 },
    { kind: 'point', position: LAMPS[1], color: [1, 0.62, 0.3], intensity: 2.2, range: 4.5, layer: 1 },
    { kind: 'spot', position: [-6.5, 4.2, -0.5], direction: [6.5, -3.0, -2.5], color: [0.55, 0.7, 1.0], intensity: 45, range: 18, innerAngle: 0.3, outerAngle: 0.5, layer: 2 },
    { kind: 'point', position: [0, 2.3, -2.3], color: [1, 0.15, 0.1], intensity: 1.6, range: 3.5, layer: 3 },
  );

  const content = finishContent(c, { lightmaps: { width: LM, height: LM, layersPerAtlas: 4, atlasCount: 1, data: lightmapData() } });

  let panelH = 0, bigH = 0, capsuleH = 0, jointBase = 0;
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
    envIntensity: 0.55,
    exposure: 1.0,
    orbit: { yaw: 0, pitch: 0.2, distance: 8.6, target: [0, 1.35, -1.2] },
    setup(scene: Scene) {
      panelH = scene.spawn(panelMesh);
      bigH = scene.spawn(bigSphere);
      jointBase = scene.allocateJoints(3);
      capsuleH = scene.spawn(capsuleMesh, { jointOffset: jointBase });
      scene.setTransform(capsuleH, 3.9, 0, -1.6, 0, 0, 0, 1, 1);
      scene.exposure = 1.0;
      scene.envIntensity = 0.55;
    },
    update(scene: Scene, t: number) {
      const a = t * 0.9;
      scene.setTransform(panelH, -3.5, 0.75, -0.2, 0, Math.sin(a / 2), 0, Math.cos(a / 2), 1);
      const ba = t * 0.25;
      scene.setTransform(bigH, 3.0, 0.5, 0.4, 0, Math.sin(ba / 2), 0, Math.cos(ba / 2), 1);
      // Light layers: 0 steady key, 1 lamp flicker, 2 slow window pulse, 3 blinking red.
      scene.setLayerIntensity(0, 1);
      scene.setLayerIntensity(1, 0.78 + 0.14 * Math.sin(t * 13.1) + 0.08 * Math.sin(t * 29.7 + 1.3) + 0.05 * Math.sin(t * 51.0));
      scene.setLayerIntensity(2, 0.55 + 0.45 * Math.sin(t * 0.8));
      scene.setLayerIntensity(3, Math.sin(t * 2.5) > 0 ? 1 : 0.08);
      // Skinned capsule: bend at two joints about Z (bind pose is identity).
      rotZAbout(j1, 0.35 * Math.sin(t * 1.7), 1.4 * 0.25);
      rotZAbout(k, 0.55 * Math.sin(t * 1.7 + 0.8), 1.4 * 0.6);
      mat34.mul(j2, j1, k);
      mat34.write(scene.joints, (jointBase + 1) * 12, j1);
      mat34.write(scene.joints, (jointBase + 2) * 12, j2);
      scene.markJoints(jointBase, 3);
    },
    shotCamera(camera: Camera, frame: number) {
      const yaw = 0.32 * Math.sin((frame / 600) * Math.PI * 2);
      const d = 8.6, pitch = 0.2;
      lookAt(camera, Math.sin(yaw) * Math.cos(pitch) * d, 1.35 + Math.sin(pitch) * d, -1.2 + Math.cos(yaw) * Math.cos(pitch) * d, 0, 1.35, -1.2);
    },
  };
}
