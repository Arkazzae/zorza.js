// `scene=sun`: an outdoor layout lit by a directional light with cascaded
// shadows. A 12 × 12 grid of city blocks (buildings of mixed proportions),
// rows of trees and fences along the streets, cars driving loops around the
// blocks and spinning rotors on some roofs (dynamic casters into cached
// cascades), and a camera flying a fixed loop down the streets at about
// 10 m, so the near cascade covers the street ahead and the far ones the
// blocks beyond.

import { createRng } from '../../src/core/math/scalar.ts';
import { lookAt, type Camera } from '../../src/scene/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, cylinder, finish, plane, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, planks } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, srgb, type DemoScene } from './content.ts';

const BLOCKS = 12;
const SPACING = 26;
const CARS = 48;
const ROTORS = 12;
export const SUN_DIRECTION = [-0.45, -0.72, -0.53];

export async function buildSunScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tGround, tWood] = await Promise.all([
    bitmapTexture('ground', 'baseColor', 512, checker(16, 512, [150, 146, 136], [128, 124, 116])),
    bitmapTexture('wood', 'baseColor', 256, planks(256, [150, 110, 76])),
  ].map(p => p.then(t => addTexture(c, t))));
  const mGround = addMaterial(c, { name: 'ground', baseColorTexture: tGround, roughnessFactor: 0.95 });
  const walls = [
    addMaterial(c, { name: 'stucco', baseColorFactor: srgb(214, 200, 176), roughnessFactor: 0.85 }),
    addMaterial(c, { name: 'brick', baseColorFactor: srgb(160, 82, 62), roughnessFactor: 0.8 }),
    addMaterial(c, { name: 'concrete', baseColorFactor: srgb(170, 172, 170), roughnessFactor: 0.7 }),
    addMaterial(c, { name: 'slate', baseColorFactor: srgb(95, 104, 118), roughnessFactor: 0.6 }),
  ];
  const mTrunk = addMaterial(c, { name: 'trunk', baseColorTexture: tWood, roughnessFactor: 0.8 });
  const mLeaves = addMaterial(c, { name: 'leaves', baseColorFactor: srgb(70, 118, 52), roughnessFactor: 0.9 });
  const mFence = addMaterial(c, { name: 'fence', baseColorTexture: tWood, roughnessFactor: 0.7 });
  const mCar = addMaterial(c, { name: 'car', baseColorFactor: srgb(200, 60, 40), metallicFactor: 0.4, roughnessFactor: 0.35 });
  const mRotor = addMaterial(c, { name: 'rotor', baseColorFactor: srgb(230, 230, 225), roughnessFactor: 0.5 });

  const size = BLOCKS * SPACING + 60;
  let b = builder(); plane(b, size, size, 8, 8, size / 4);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: mGround })) });
  // 24 building shapes, each placed several times (instanced) with random yaw.
  const rng = createRng(2024);
  const shapes: { mesh: number; h: number }[] = [];
  for (let i = 0; i < 24; i++) {
    const w = 6 + rng() * 8, d = 6 + rng() * 8, h = 4 + rng() * 16;
    b = builder(); box(b, w, h, d, 1, 1);
    shapes.push({ mesh: addMesh(c, finish(b, `building${i}`, { material: walls[i % walls.length] })), h });
  }
  const half = ((BLOCKS - 1) * SPACING) / 2;
  const roofs: number[] = [];
  for (let gz = 0; gz < BLOCKS; gz++) for (let gx = 0; gx < BLOCKS; gx++) {
    const s = shapes[(rng() * shapes.length) | 0];
    const x = gx * SPACING - half, z = gz * SPACING - half;
    addStatic(c, { mesh: s.mesh, position: [x, s.h / 2, z], rotation: quatY(((rng() * 4) | 0) * Math.PI * 0.5 + (rng() - 0.5) * 0.3) });
    if (roofs.length < ROTORS * 3 && rng() < 0.15) roofs.push(x, s.h, z);
  }
  // Trees along the streets, on 6 m slots so no two crowns intersect.
  b = builder(); cylinder(b, 0.25, 3, 12, 1);
  const trunk = addMesh(c, finish(b, 'trunk', { material: mTrunk }));
  b = builder(); sphere(b, 1.6, 20, 14);
  const crown = addMesh(c, finish(b, 'crown', { material: mLeaves }));
  const taken = new Set<number>();
  for (let i = 0; i < 260; i++) {
    const street = (rng() * (BLOCKS - 1)) | 0, slot = (rng() * (((BLOCKS - 1) * SPACING) / 6)) | 0, along = slot * 6 - half;
    const side = rng() < 0.5 ? 0 : 1, swap = rng() < 0.5 ? 0 : 1;
    const key = ((street * 1000 + slot) * 2 + side) * 2 + swap;
    if (taken.has(key)) continue;
    taken.add(key);
    const across = street * SPACING - half + SPACING / 2 + (side === 0 ? -3.2 : 3.2);
    const [x, z] = swap === 0 ? [across, along] : [along, across];
    const sc = 0.8 + rng() * 0.5;
    addStatic(c, { mesh: trunk, position: [x, 1.5 * sc, z], scale: sc });
    addStatic(c, { mesh: crown, position: [x, (3 + 1.1) * sc, z], scale: sc });
  }
  // Thin fences (4 cm boards).
  b = builder(); box(b, 8, 1.2, 0.04, 1, 1);
  const fence = addMesh(c, finish(b, 'fence', { material: mFence }));
  for (let i = 0; i < 60; i++) {
    const gx = (rng() * (BLOCKS - 1)) | 0, gz = (rng() * BLOCKS) | 0;
    addStatic(c, { mesh: fence, position: [gx * SPACING - half + SPACING / 2, 0.6, gz * SPACING - half + 4.5], rotation: quatY(Math.PI / 2) });
  }
  b = builder(); box(b, 2, 1.4, 4.2, 1, 1);
  const car = addMesh(c, finish(b, 'car', { material: mCar }));
  b = builder(); box(b, 7, 0.15, 0.6, 1, 1);
  const rotor = addMesh(c, finish(b, 'rotor', { material: mRotor }));
  const l = Math.hypot(SUN_DIRECTION[0], SUN_DIRECTION[1], SUN_DIRECTION[2]);
  c.lights.push({
    kind: 'directional', position: [0, 0, 0], direction: SUN_DIRECTION.map(v => v / l), color: [1, 0.93, 0.82], intensity: 3.2, range: 0, layer: 0,
    castShadows: true, shadow: { cascades: 4, distance: 110, split: 0.8, blend: 0.15 },
  });
  const content = finishContent(c);
  const cars = new Int32Array(CARS), rotors = new Int32Array(roofs.length / 3);
  const carStreet = new Int32Array(CARS), carPhase = new Float32Array(CARS), carSpeed = new Float32Array(CARS);
  for (let i = 0; i < CARS; i++) { carStreet[i] = i % (BLOCKS - 1); carPhase[i] = rng(); carSpeed[i] = (6 + rng() * 6) * (i % 2 === 0 ? 1 : -1); }
  const span = (BLOCKS - 1) * SPACING;

  // A loop along the streets x = ±52 and z = ±52 (a superellipse: straight runs, rounded corners)
  // at 9–11 m, looking ahead and slightly down, so the near cascades sweep the street.
  const loop = (theta: number, out: Float64Array): void => {
    const c = Math.cos(theta), s = Math.sin(theta), e = 2 / 16;
    out[0] = 52 * Math.sign(c) * Math.pow(Math.abs(c), e);
    out[1] = 52 * Math.sign(s) * Math.pow(Math.abs(s), e);
  };
  const p0 = new Float64Array(2), p1 = new Float64Array(2);
  const path = (camera: Camera, t: number): void => {
    const theta = 0.35 + t * 0.11;
    loop(theta, p0); loop(theta + 0.05, p1);
    let fx = p1[0] - p0[0], fz = p1[1] - p0[1];
    const l = Math.sqrt(fx * fx + fz * fz) || 1;
    fx /= l; fz /= l;
    const y = 10 + Math.sin(t * 0.37);
    lookAt(camera, p0[0], y, p0[1], p0[0] + fx * 20, y - 5, p0[1] + fz * 20);
  };
  return {
    content,
    options: { dynamicCapacity: CARS + ROTORS + 8, chunkSize: 32 },
    envIntensity: 0.45,
    exposure: 0.9,
    autoCamera: true,
    orbit: { yaw: 0.6, pitch: 0.5, distance: 120, target: [0, 0, 0] },
    setup(scene: Scene) {
      for (let i = 0; i < CARS; i++) cars[i] = scene.spawn(car);
      for (let i = 0; i < rotors.length; i++) rotors[i] = scene.spawn(rotor);
      scene.envIntensity = 0.45;
      scene.exposure = 0.9;
    },
    update(scene: Scene, t: number) {
      for (let i = 0; i < CARS; i++) {
        // Drive along street lines, x-aligned for even cars and z-aligned for odd ones, wrapping around.
        let u = (carPhase[i] * span + t * carSpeed[i]) % span;
        if (u < 0) u += span;
        const along = u - half, across = carStreet[i] * SPACING - half + SPACING / 2 + (carSpeed[i] > 0 ? 1.6 : -1.6);
        if (i % 4 < 2) scene.setTransform(cars[i], along, 0.7, across, 0, Math.SQRT1_2, 0, Math.SQRT1_2, 1);
        else scene.setTransform(cars[i], across, 0.7, along, 0, 0, 0, 1, 1);
      }
      for (let i = 0; i < rotors.length; i++) {
        const a = t * 1.5 + i;
        scene.setTransform(rotors[i], roofs[i * 3], roofs[i * 3 + 1] + 1.2, roofs[i * 3 + 2], 0, Math.sin(a / 2), 0, Math.cos(a / 2), 1);
      }
    },
    shotCamera(camera: Camera, frame: number) { path(camera, frame / 60); },
  };
}
