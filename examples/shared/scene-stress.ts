// `scene=stress`: a dense room-scale scene. ~300 distinct static meshes
// (~500k triangles, recorded into bundles), 2,000 dynamic discs and panels
// whose transforms change every frame, blended glass orbs sorted back to
// front, and 5 skinned figures bending through the skinned path.

import * as mat34 from '../../src/core/math/mat34.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, capsule, cylinder, finish, roundedPanel, plane, sphere, torus } from './mesh-gen.ts';
import { bitmapTexture, checker, panelBack, panelFace, ormRamp, planks, rivetNormal, uvGrid } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, srgb, type DemoScene } from './content.ts';

export const STATIC_MESHES = 300;
export const DISCS = 1000;
export const PANELS = 1000;
export const ORBS = 20;
export const FIGURES = 5;

const DISC_TINTS = [srgb(200, 40, 40), srgb(40, 80, 200), srgb(30, 150, 70), srgb(235, 235, 225), srgb(25, 25, 28)];

export async function buildStressScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tPlanks, tChecker, tUv, tNormal, tOrm, tFace, tBack, tPlanksDark] = await Promise.all([
    bitmapTexture('planks', 'baseColor', 512, planks(512, [180, 128, 84])),
    bitmapTexture('checker', 'baseColor', 256, checker(8, 256, [190, 182, 168], [80, 72, 64])),
    bitmapTexture('uvgrid', 'baseColor', 256, uvGrid(256)),
    bitmapTexture('rivets.normal', 'normal', 256, rivetNormal(256, 4, 1.4)),
    bitmapTexture('rivets.orm', 'orm', 256, ormRamp(256, 4)),
    bitmapTexture('panel.face', 'baseColor', 256, panelFace(256)),
    bitmapTexture('panel.back', 'baseColor', 256, panelBack(256)),
    bitmapTexture('planks.dark', 'baseColor', 512, planks(512, [110, 74, 48])),
  ].map(p => p.then(t => addTexture(c, t))));

  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tPlanksDark, normalTexture: tNormal, normalScale: 0.3, roughnessFactor: 0.75 });
  const mWall = addMaterial(c, { name: 'wall', baseColorTexture: tChecker, roughnessFactor: 0.9 });
  const propMaterials = [
    addMaterial(c, { name: 'wood', baseColorTexture: tPlanks, roughnessFactor: 0.65 }),
    addMaterial(c, { name: 'stone', baseColorTexture: tChecker, normalTexture: tNormal, roughnessFactor: 0.85 }),
    addMaterial(c, { name: 'brass', baseColorFactor: srgb(225, 180, 100), normalTexture: tNormal, ormTexture: tOrm, metallicFactor: 1, roughnessFactor: 0.6 }),
    addMaterial(c, { name: 'iron', baseColorFactor: srgb(150, 150, 155), metallicFactor: 1, roughnessFactor: 0.45 }),
    addMaterial(c, { name: 'ceramic', baseColorTexture: tUv, roughnessFactor: 0.25 }),
    addMaterial(c, { name: 'cloth red', baseColorFactor: srgb(150, 30, 30), roughnessFactor: 0.95 }),
    addMaterial(c, { name: 'cloth green', baseColorFactor: srgb(40, 100, 50), roughnessFactor: 0.95 }),
    addMaterial(c, { name: 'pewter', baseColorFactor: srgb(170, 170, 160), metallicFactor: 1, roughnessFactor: 0.3 }),
  ];
  const mGold = addMaterial(c, { name: 'gold', baseColorFactor: srgb(255, 200, 90), metallicFactor: 1, roughnessFactor: 0.28 });
  const mTinted = addMaterial(c, { name: 'tinted', baseColorFactor: [1, 1, 1, 1], roughnessFactor: 0.4 });
  const mFace = addMaterial(c, { name: 'panel face', baseColorTexture: tFace, roughnessFactor: 0.45 });
  const mBack = addMaterial(c, { name: 'panel back', baseColorTexture: tBack, roughnessFactor: 0.45 });
  const mGlass = addMaterial(c, { name: 'glass', baseColorFactor: [0.6, 0.8, 1, 0.35], roughnessFactor: 0.08, alphaMode: 'blend' });
  const mSkin = addMaterial(c, { name: 'figure', baseColorFactor: srgb(160, 120, 96), roughnessFactor: 0.6 });
  const mSlab = addMaterial(c, { name: 'slab', baseColorTexture: tPlanks, normalTexture: tNormal, normalScale: 0.2, roughnessFactor: 0.5 });
  const mCloth = addMaterial(c, { name: 'cloth', baseColorFactor: srgb(30, 90, 50), roughnessFactor: 1 });

  let b = builder(); plane(b, 24, 24, 4, 4, 12);
  const floor = addMesh(c, finish(b, 'floor', { material: mFloor }));
  b = builder(); box(b, 24, 6, 0.3, 1, 6);
  const wall = addMesh(c, finish(b, 'wall', { material: mWall }));
  b = builder(); cylinder(b, 1.6, 0.12, 64, 1, 2);
  const slabTop = addMesh(c, finish(b, 'slab', { material: mSlab }));
  b = builder(); cylinder(b, 1.5, 0.02, 64, 1, 1);
  const cloth = addMesh(c, finish(b, 'cloth', { material: mCloth }));
  addStatic(c, { mesh: floor });
  addStatic(c, { mesh: wall, position: [0, 3, -12] });
  addStatic(c, { mesh: wall, position: [0, 3, 12] });
  addStatic(c, { mesh: wall, position: [-12, 3, 0], rotation: quatY(Math.PI / 2) });
  addStatic(c, { mesh: wall, position: [12, 3, 0], rotation: quatY(Math.PI / 2) });
  addStatic(c, { mesh: slabTop, position: [0, 0.8, 0] });
  addStatic(c, { mesh: cloth, position: [0, 0.87, 0] });

  // 300 distinct props, ~1.6–1.7k triangles each, on a ring of shelves around the room.
  const rng = createRng(1234);
  for (let i = 0; i < STATIC_MESHES; i++) {
    b = builder();
    const kind = i % 5, jitter = (rng() * 4) | 0;
    const size = 0.25 + rng() * 0.35;
    let lift = size;
    if (kind === 0) sphere(b, size, 34 + jitter, 25);
    else if (kind === 1) { torus(b, size * 0.8, size * 0.3, 40 + jitter, 21); lift = size * 0.3; }
    else if (kind === 2) box(b, size * 1.6, size * 1.6, size * 1.6, 12, 1 + jitter);
    else if (kind === 3) { cylinder(b, size * 0.7, size * 2, 40 + jitter, 18, 1); }
    else { capsule(b, size * 0.5, size * 2.4, 32 + jitter, 26); lift = 0; }
    const mesh = addMesh(c, finish(b, `prop${i}`, { material: propMaterials[i % propMaterials.length] }));
    const ring = Math.floor(i / 100);
    const a = ((i % 100) / 100) * Math.PI * 2 + ring * 0.031;
    const radius = 5.2 + ring * 2.1;
    const shelf = (i * 7) % 3;
    addStatic(c, {
      mesh,
      position: [Math.cos(a) * radius, lift + shelf * 0.05, Math.sin(a) * radius],
      rotation: quatY(rng() * Math.PI * 2),
    });
  }

  b = builder(); cylinder(b, 0.02, 0.004, 24, 1, 1);
  const disc = addMesh(c, finish(b, 'disc', { material: mGold }));
  b = builder(); roundedPanel(b, 0.063, 0.088, 0.0006, 0.004, 3, mFace, mBack);
  const panelMesh = addMesh(c, finish(b, 'panel'));
  b = builder(); sphere(b, 0.12, 34, 25);
  const orb = addMesh(c, finish(b, 'orb', { material: mGlass }));
  b = builder(); capsule(b, 0.25, 1.6, 32, 26, true);
  const figure = addMesh(c, finish(b, 'figure', { layout: 'skinned', material: mSkin }));

  c.lights.push(
    { kind: 'spot', position: [0, 5.5, 0.5], direction: [0, -1, -0.08], color: [1, 0.82, 0.62], intensity: 80, range: 14, innerAngle: 0.55, outerAngle: 0.85, layer: 0 },
    { kind: 'spot', position: [-9, 2.2, 6], direction: [9, -1.4, -6], color: [1, 0.5, 0.2], intensity: 60, range: 18, innerAngle: 0.5, outerAngle: 0.8, layer: 1 },
  );
  for (let k = 0; k < 10; k++) {
    const a = (k / 10) * Math.PI * 2;
    c.lights.push({ kind: 'point', position: [Math.cos(a) * 6.2, 1.6, Math.sin(a) * 6.2], color: [1, 0.62, 0.3], intensity: 2.5, range: 5, layer: 2 });
  }

  const content = finishContent(c);
  const discH = new Int32Array(DISCS), panelH = new Int32Array(PANELS), orbH = new Int32Array(ORBS), figureH = new Int32Array(FIGURES);
  const phase = new Float32Array(DISCS + PANELS + ORBS);
  for (let i = 0; i < phase.length; i++) phase[i] = rng() * Math.PI * 2;
  let jointBase = 0;
  const j1 = mat34.create(), j2 = mat34.create(), k = mat34.create();
  const rotZAbout = (out: Float32Array, angle: number, py: number): void => {
    const cs = Math.cos(angle), sn = Math.sin(angle);
    out[0] = cs; out[1] = -sn; out[2] = 0; out[3] = sn * py;
    out[4] = sn; out[5] = cs; out[6] = 0; out[7] = py * (1 - cs);
    out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0;
  };

  return {
    content,
    options: { dynamicCapacity: DISCS + PANELS + ORBS + FIGURES + 8 },
    envIntensity: 0.5,
    exposure: 1,
    orbit: { yaw: 0.5, pitch: 0.42, distance: 12, target: [0, 0.9, 0] },
    setup(scene: Scene) {
      for (let i = 0; i < DISCS; i++) {
        const tinted = i % 2 === 1;
        discH[i] = scene.spawn(disc, tinted ? { materials: [mTinted], tint: DISC_TINTS[i % DISC_TINTS.length] } : undefined);
      }
      for (let i = 0; i < PANELS; i++) panelH[i] = scene.spawn(panelMesh);
      for (let i = 0; i < ORBS; i++) orbH[i] = scene.spawn(orb);
      jointBase = scene.allocateJoints(3 * FIGURES);
      for (let i = 0; i < FIGURES; i++) {
        figureH[i] = scene.spawn(figure, { jointOffset: jointBase + i * 3 });
        const a = (i / FIGURES) * Math.PI * 2;
        scene.setTransform(figureH[i], Math.cos(a) * 2.3, 0, Math.sin(a) * 2.3, 0, 0, 0, 1, 1);
      }
      scene.exposure = 1;
      scene.envIntensity = 0.5;
    },
    update(scene: Scene, t: number) {
      // Discs: spinning rings above the slab.
      for (let i = 0; i < DISCS; i++) {
        const ring = i % 20, slot = (i / 20) | 0;
        const a = (slot / 50) * Math.PI * 2 + t * (0.2 + ring * 0.015) + phase[i] * 0.02;
        const r = 0.35 + ring * 0.055;
        const spin = t * 3 + phase[i];
        const h = 0.92 + ring * 0.035 + 0.02 * Math.sin(t * 2 + phase[i]);
        // Disc stands on its edge and rolls about its local Y (tilted 90° about X).
        const sx = Math.sin(spin * 0.5), cx = Math.cos(spin * 0.5);
        scene.setTransform(discH[i], Math.cos(a) * r, h, Math.sin(a) * r, 0.7071 * cx, 0.7071 * sx, 0.7071 * sx, 0.7071 * cx, 1);
      }
      // Panels: a slow vortex, each tumbling.
      for (let i = 0; i < PANELS; i++) {
        const p = phase[DISCS + i];
        const a = (i / PANELS) * Math.PI * 2 * 7 + t * 0.35;
        const r = 1.0 + (i / PANELS) * 2.2;
        const h = 1.4 + 0.9 * Math.sin(i * 0.37 + t * 0.6);
        const ang = t * 1.3 + p;
        const ax = Math.sin(p), az = Math.cos(p);
        const s = Math.sin(ang / 2);
        scene.setTransform(panelH[i], Math.cos(a) * r, h, Math.sin(a) * r, ax * s * 0.8, 0.6 * s, az * s * 0.8, Math.cos(ang / 2), 1);
      }
      for (let i = 0; i < ORBS; i++) {
        const a = (i / ORBS) * Math.PI * 2 - t * 0.2;
        scene.setTransform(orbH[i], Math.cos(a) * 3.6, 1.2 + 0.3 * Math.sin(t + phase[DISCS + PANELS + i]), Math.sin(a) * 3.6, 0, 0, 0, 1, 1);
      }
      for (let i = 0; i < FIGURES; i++) {
        rotZAbout(j1, 0.3 * Math.sin(t * 1.3 + i), 1.6 * 0.25);
        rotZAbout(k, 0.45 * Math.sin(t * 1.3 + i + 0.8), 1.6 * 0.6);
        mat34.mul(j2, j1, k);
        mat34.write(scene.joints, (jointBase + i * 3 + 1) * 12, j1);
        mat34.write(scene.joints, (jointBase + i * 3 + 2) * 12, j2);
      }
      scene.markJoints(jointBase, 3 * FIGURES);
      scene.setLayerIntensity(0, 1);
      scene.setLayerIntensity(1, 0.8 + 0.12 * Math.sin(t * 11.3) + 0.08 * Math.sin(t * 23.9 + 0.7));
      scene.setLayerIntensity(2, 0.85 + 0.1 * Math.sin(t * 17.0));
    },
    shotCamera(camera: Camera, frame: number) {
      const yaw = 0.5 + (frame / 600) * Math.PI * 0.5;
      const d = 12, pitch = 0.42;
      lookAt(camera, Math.sin(yaw) * Math.cos(pitch) * d, 0.9 + Math.sin(pitch) * d, Math.cos(yaw) * Math.cos(pitch) * d, 0, 0.9, 0);
    },
  };
}
