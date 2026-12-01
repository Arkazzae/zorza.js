// `scene=fog`: exponential squared fog (ARCHITECTURE §17) on every kind of surface it applies to, at six distances
// from 6 to 160 m down a long field under a shadowed sun. Each row holds, from left to right:
//   an opaque lit sphere, a masked grille (double-sided), a blended pane in front of a white box, an unlit box and,
//   above them, a spawned spinning cube (the dynamic path);
// the rows are scaled with their distance so they look about the same size, and the fog takes them from clear to
// the fog colour. A sky dome around everything is unlit, painted with vertex colours from the fog colour at the
// horizon to blue at the zenith, and opts out of the fog (MaterialDesc.fog false): unfogged, it is what lies beyond
// the fog, and the fully fogged far ground meets it at the horizon in the same colour. The clear colour is the fog
// colour too. URL: fogdensity=, fogcolor=r,g,b (linear); fog=0 builds it without fog.

import { lookAt, type Camera } from '../../src/scene/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { box, builder, finish, plane, quad, sphere } from './mesh-gen.ts';
import { bitmapTexture, checker, grille } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatY, srgb, type DemoScene } from './content.ts';
import { painted } from './scene-unlit.ts';

/** Row distances in metres. */
const ROWS = [6, 14, 28, 50, 90, 160];
/** Linear fog colour: a pale blue-grey. */
export const FOG_COLOR = srgb(178, 192, 206).slice(0, 3);
/** 1 − exp(−(ρ·d)²): 3 % of fog at 14 m, 12 % at 28 m, 32 % at 50 m, 72 % at 90 m, 98 % at 160 m. */
export const FOG_DENSITY = 0.0125;

export async function buildFogScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tGround, tGrille] = await Promise.all([
    bitmapTexture('ground', 'baseColor', 512, checker(16, 512, [120, 132, 104], [98, 110, 86])),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 3)),
  ].map(p => p.then(t => addTexture(c, t))));
  const mGround = addMaterial(c, { name: 'ground', baseColorTexture: tGround, roughnessFactor: 0.95 });
  const mSphere = addMaterial(c, { name: 'lit sphere', baseColorFactor: srgb(200, 70, 50), roughnessFactor: 0.4 });
  const mGrille = addMaterial(c, { name: 'grille', baseColorTexture: tGrille, alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true, roughnessFactor: 0.6 });
  const mGlass = addMaterial(c, { name: 'glass', baseColorFactor: [0.05, 0.25, 0.9, 0.5], alphaMode: 'blend', doubleSided: true, roughnessFactor: 0.15 });
  const mWhite = addMaterial(c, { name: 'white', baseColorFactor: srgb(235, 235, 230), roughnessFactor: 0.7 });
  const mUnlit = addMaterial(c, { name: 'unlit', unlit: true, baseColorFactor: [0.9, 0.55, 0.05, 1] });
  const mSpin = addMaterial(c, { name: 'spinner', baseColorFactor: srgb(60, 170, 90), metallicFactor: 0.3, roughnessFactor: 0.35 });
  const mSky = addMaterial(c, { name: 'sky', unlit: true, doubleSided: true, fog: false });

  let b = builder(); plane(b, 900, 900, 8, 8, 900 / 4);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: mGround })) });
  // The dome: from the fog colour at the horizon (and below it) to a blue zenith.
  const zenith = srgb(92, 140, 204);
  b = builder(); sphere(b, 400, 48, 24);
  const dome = addMesh(c, painted(finish(b, 'sky dome', { material: mSky }), (_x, y) => {
    const t = Math.min(1, Math.max(0, y / 400)) ** 0.6;
    return [0, 1, 2].map(i => FOG_COLOR[i] + (zenith[i] - FOG_COLOR[i]) * t).concat(1);
  }));
  addStatic(c, { mesh: dome, castShadows: false });

  b = builder(); sphere(b, 0.5, 32, 20);
  const ball = addMesh(c, finish(b, 'ball', { material: mSphere }));
  b = builder(); quad(b, 1, 1);
  const panel = addMesh(c, finish(b, 'panel', { material: mGrille }));
  b = builder(); box(b, 1, 1, 1);
  const cube = addMesh(c, finish(b, 'cube', { material: mWhite }));
  for (const d of ROWS) {
    const s = d / 10, z = -d;
    addStatic(c, { mesh: ball, position: [-3 * s, 0.5 * s, z], scale: s });
    addStatic(c, { mesh: panel, position: [-1.5 * s, 0.6 * s, z], rotation: quatY(0.3), scale: s });
    addStatic(c, { mesh: cube, position: [0.2 * s, 0.4 * s, z - 0.6 * s], scale: 0.8 * s });
    addStatic(c, { mesh: panel, position: [0.2 * s, 0.55 * s, z + 0.1 * s], scale: 1.1 * s, materials: [mGlass] });
    addStatic(c, { mesh: cube, position: [1.9 * s, 0.4 * s, z], rotation: quatY(0.6), scale: 0.8 * s, materials: [mUnlit] });
  }
  c.lights.push({
    kind: 'directional', position: [0, 0, 0], direction: [-0.4, -0.75, -0.53], color: [1, 0.95, 0.86], intensity: 3, range: 0, layer: 0,
    castShadows: true, shadow: { cascades: 4, distance: 180, split: 0.8, blend: 0.15 },
  });
  const spinners = new Int32Array(ROWS.length);
  return {
    content: finishContent(c),
    options: { dynamicCapacity: 16, chunkSize: 32, fog: { color: FOG_COLOR, density: FOG_DENSITY } },
    envIntensity: 0.4,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.12, distance: 10, target: [0, 2, -6] },
    setup(scene: Scene) {
      for (let i = 0; i < ROWS.length; i++) spinners[i] = scene.spawn(cube, { materials: [mSpin] });
      scene.clearColor.set(FOG_COLOR);
      scene.envIntensity = 0.4;
    },
    update(scene: Scene, t: number) {
      for (let i = 0; i < ROWS.length; i++) {
        const s = ROWS[i] / 10, a = t * 0.8 + i;
        scene.setTransform(spinners[i], 3.6 * s, 0.9 * s, -ROWS[i], 0, Math.sin(a / 2), 0, Math.cos(a / 2), 0.6 * s);
      }
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 2.2, 4, 0, 1.6, -40);
    },
  };
}
