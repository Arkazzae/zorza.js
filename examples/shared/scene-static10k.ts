// `scene=static10k`: 10,000 distinct static meshes (every one generated with
// its own shape and tessellation) spread over a 400 m field, 48 point lights,
// and a camera flying through at low height. Exercises chunked static bundles
// and per-frame chunk culling at scale.

import { createRng } from '../../src/core/math/scalar.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, capsule, cylinder, finish, plane, sphere, torus } from './mesh-gen.ts';
import { bitmapTexture, checker, planks, rivetNormal, uvGrid } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, srgb, type DemoScene } from './content.ts';

export const STATIC_COUNT = 10000;
const GRID = 100;
const SPACING = 4;

export async function buildStatic10kScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tPlanks, tChecker, tUv, tNormal] = await Promise.all([
    bitmapTexture('planks', 'baseColor', 256, planks(256, [170, 125, 85])),
    bitmapTexture('checker', 'baseColor', 256, checker(8, 256, [200, 196, 186], [90, 86, 80])),
    bitmapTexture('uvgrid', 'baseColor', 256, uvGrid(256)),
    bitmapTexture('rivets.normal', 'normal', 256, rivetNormal(256, 4, 1.2)),
  ].map(p => p.then(t => addTexture(c, t))));
  const ground = addMaterial(c, { name: 'ground', baseColorTexture: tChecker, roughnessFactor: 0.9 });
  const mats = [
    addMaterial(c, { name: 'wood', baseColorTexture: tPlanks, roughnessFactor: 0.6 }),
    addMaterial(c, { name: 'tiles', baseColorTexture: tUv, normalTexture: tNormal, roughnessFactor: 0.35 }),
    addMaterial(c, { name: 'steel', baseColorFactor: srgb(170, 172, 178), metallicFactor: 1, roughnessFactor: 0.35 }),
    addMaterial(c, { name: 'brass', baseColorFactor: srgb(225, 182, 105), normalTexture: tNormal, metallicFactor: 1, roughnessFactor: 0.5 }),
    addMaterial(c, { name: 'red', baseColorFactor: srgb(170, 40, 35), roughnessFactor: 0.7 }),
    addMaterial(c, { name: 'teal', baseColorFactor: srgb(40, 130, 130), roughnessFactor: 0.5 }),
    addMaterial(c, { name: 'stone', baseColorTexture: tChecker, normalTexture: tNormal, roughnessFactor: 0.85 }),
    addMaterial(c, { name: 'ivory', baseColorFactor: srgb(225, 215, 190), roughnessFactor: 0.3 }),
  ];
  let b = builder(); plane(b, GRID * SPACING + 20, GRID * SPACING + 20, 8, 8, 60);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: ground })) });

  const rng = createRng(77);
  for (let i = 0; i < STATIC_COUNT; i++) {
    b = builder();
    const kind = (rng() * 5) | 0, j = (rng() * 6) | 0;
    const size = 0.35 + rng() * 0.9;
    if (kind === 0) sphere(b, size, 10 + j, 7 + (j >> 1));
    else if (kind === 1) torus(b, size * 0.8, size * 0.3, 12 + j, 6 + (j >> 1));
    else if (kind === 2) box(b, size * 1.6, size * (1 + rng() * 2), size * 1.6, 1 + (j & 1), 1);
    else if (kind === 3) cylinder(b, size * 0.6, size * (1.5 + rng()), 10 + j, 1 + (j & 1));
    else capsule(b, size * 0.45, size * (2 + rng()), 10 + j, 8 + (j >> 1));
    const mesh = addMesh(c, finish(b, `prop${i}`, { material: mats[(rng() * mats.length) | 0] }));
    const gx = i % GRID, gz = (i / GRID) | 0;
    const m = c.meshes[mesh];
    // Rest the mesh on the ground: its AABB bottom at y = 0.
    const y = -m.aabbMin[1];
    addStatic(c, {
      mesh,
      position: [(gx - GRID / 2 + 0.5) * SPACING + (rng() - 0.5) * 2, y, (gz - GRID / 2 + 0.5) * SPACING + (rng() - 0.5) * 2],
      rotation: quatY(rng() * Math.PI * 2),
    });
  }
  for (let k = 0; k < 48; k++) {
    const a = rng() * Math.PI * 2, r = 20 + rng() * 170;
    c.lights.push({ kind: 'point', position: [Math.cos(a) * r, 3 + rng() * 3, Math.sin(a) * r], color: [1, 0.7 + rng() * 0.3, 0.5 + rng() * 0.5], intensity: 25, range: 16, layer: k % 4 });
  }
  c.lights.push({ kind: 'spot', position: [0, 120, 40], direction: [0, -1, -0.3], color: [0.95, 0.9, 0.85], intensity: 9000, range: 400, innerAngle: 0.9, outerAngle: 1.2, layer: 0 });

  const path = (camera: Camera, t: number): void => {
    // A closed, smooth flight over the field at 5–9 m, looking ahead and slightly down.
    const x = 150 * Math.sin(0.05 * t), z = 150 * Math.sin(0.034 * t + 1);
    const dx = 150 * 0.05 * Math.cos(0.05 * t), dz = 150 * 0.034 * Math.cos(0.034 * t + 1);
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    const y = 7 + 2 * Math.sin(0.3 * t);
    lookAt(camera, x, y, z, x + (dx / l) * 20, y - 3, z + (dz / l) * 20);
  };
  return {
    content: finishContent(c),
    options: { dynamicCapacity: 1 },
    envIntensity: 0.7,
    exposure: 1,
    autoCamera: true,
    orbit: { yaw: 0.6, pitch: 0.5, distance: 240, target: [0, 0, 0] },
    setup(scene: Scene) { scene.envIntensity = 0.7; },
    update() {},
    shotCamera(camera: Camera, frame: number) { path(camera, frame / 60); },
  };
}
