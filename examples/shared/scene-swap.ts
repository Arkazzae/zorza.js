// `scene=swap`: material swaps on live dynamic instances (Scene.setMaterial, ARCHITECTURE §15), under a shadowed spot:
//   grid      fifteen field tiles raised above the floor, each stepping through seven materials at a rate of its own:
//             grass (tiled ×4), dry soil (normal-mapped, tiled ×2 and shifted), wet soil (its normal map placed on its
//             own, the placed variant), an alpha-tested grille (its shadow gets holes), glass (blended), glow
//             (additive, unlit) and a specular metal: within a class and across opaque, mask, blend and additive;
//             every fourth tile also scrolls its texture per instance (setUvTransform), which each swap keeps
//   planters  three two-submesh planters whose soil (submesh 1) steps through grass, dry and wet soil, the wooden
//             body (submesh 0) untouched
//   posts     two posts of a mesh listed in SceneOptions.stretch, stretched, one mirrored, stepping through dry soil,
//             the grille, the metal and glass: they keep their scale and mirror through every swap
// update calls setMaterial for every instance every frame with the material of the moment, so most calls repeat the
// material the instance has (no write, no upload). Every choice is a function of the simulation time, so shots repeat.
// `freshAt` (viewer fresh=1): spawn every instance with the materials it has at that time and never swap, the scene a
// swapping one must equal at that time (the viewer passes its hold time).

import { lookAt, type Camera } from '../../src/scene/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { beginSubmesh, box, builder, finish, plane } from './mesh-gen.ts';
import { bitmapTexture, checker, grille, planks, rivetNormal, uvGrid } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, srgb, type DemoScene } from './content.ts';

const COLUMNS = 5, ROWS = 3, TILES = COLUMNS * ROWS, PLANTERS = 3, POSTS = 2;
/** x mod 1 in [0, 1). */
const wrap = (x: number): number => x - Math.floor(x);

export async function buildSwapScene(freshAt: number | null = null): Promise<DemoScene> {
  const c = contentBuilder();
  const [tFloor, tGrass, tSoil, tRivets, tGrille, tGlow, tWood] = (await Promise.all([
    bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [128, 124, 118], [96, 92, 88])),
    bitmapTexture('grass', 'baseColor', 256, checker(16, 256, [70, 140, 50], [96, 170, 64])),
    bitmapTexture('soil', 'baseColor', 256, checker(4, 256, [120, 86, 52], [98, 70, 44])),
    bitmapTexture('rivets.normal', 'normal', 256, rivetNormal(256, 4, 2)),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 2)),
    bitmapTexture('glow', 'baseColor', 256, uvGrid(256)),
    bitmapTexture('wood', 'baseColor', 256, planks(256, [150, 110, 70])),
  ])).map(t => addTexture(c, t));

  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.9, uvScaleOffset: [3, 2, 0, 0] });
  const mGrass = addMaterial(c, { name: 'grass', baseColorTexture: tGrass, roughnessFactor: 0.85, uvScaleOffset: [4, 4, 0, 0] });
  const mDry = addMaterial(c, { name: 'dry soil', baseColorTexture: tSoil, normalTexture: tRivets, roughnessFactor: 0.95, uvScaleOffset: [2, 2, 0.5, 0] });
  const mWet = addMaterial(c, {
    name: 'wet soil', baseColorTexture: tSoil, normalTexture: tRivets, baseColorFactor: srgb(150, 140, 135), roughnessFactor: 0.25,
    normalUv: affineOfTransform({ offset: [0.25, 0], rotation: 0, scale: [3, 3] }),
  });
  const mGrille = addMaterial(c, {
    name: 'grille', baseColorTexture: tGrille, baseColorFactor: [1, 0.85, 0.7, 1], alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true,
    metallicFactor: 0.6, roughnessFactor: 0.45, uvScaleOffset: [3, 3, 0, 0],
  });
  const mGlass = addMaterial(c, { name: 'glass', baseColorFactor: [0.55, 0.75, 1, 0.35], alphaMode: 'blend', roughnessFactor: 0.1 });
  const mGlow = addMaterial(c, { name: 'glow', baseColorTexture: tGlow, baseColorFactor: [2, 1.2, 0.5, 0.8], alphaMode: 'additive', unlit: true, doubleSided: true });
  const mMetal = addMaterial(c, { name: 'metal', baseColorFactor: srgb(200, 205, 215), metallicFactor: 0.2, roughnessFactor: 0.3, specular: { factor: 0.8, colorFactor: [1, 0.7, 0.5] } });
  const mWood = addMaterial(c, { name: 'wood', baseColorTexture: tWood, roughnessFactor: 0.7 });

  let b = builder(); plane(b, 14, 10, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: mFloor })), position: [0, 0, 0] });
  b = builder(); box(b, 1.6, 0.12, 1.6);
  const tile = addMesh(c, finish(b, 'tile', { material: mGrass }));
  // A planter: the wooden body, then the soil on top as a submesh of its own.
  b = builder();
  beginSubmesh(b, mWood); box(b, 1.2, 0.5, 0.8);
  beginSubmesh(b, mGrass);
  const first = b.pos.length / 3;
  plane(b, 1.1, 0.7, 1, 1, 1);
  for (let v = first; v < b.pos.length / 3; v++) b.pos[v * 3 + 1] += 0.26;
  const planter = addMesh(c, finish(b, 'planter'));
  b = builder(); box(b, 0.35, 1.6, 0.35);
  const post = addMesh(c, finish(b, 'post', { material: mDry }));

  c.lights.push(
    { kind: 'spot', position: [0.5, 7, 2.5], direction: [-0.05, -1, -0.35], color: [1, 0.95, 0.85], intensity: 160, range: 16, innerAngle: 0.7, outerAngle: 0.95, layer: 0, castShadows: true },
    { kind: 'point', position: [-5, 3, 4], color: [0.6, 0.7, 1], intensity: 14, range: 14, layer: 0 },
  );

  const CYCLE = [mGrass, mDry, mWet, mGrille, mGlass, mGlow, mMetal];
  const SOIL = [mGrass, mDry, mWet];
  const POST_CYCLE = [mDry, mGrille, mMetal, mGlass];
  // Swaps per second of each instance: a rate of its own, from one every 2 s to 2.5 a second; at 5 s (the viewer's
  // default hold) the tiles show all seven materials.
  const tileMaterial = (i: number, t: number): number => CYCLE[(i * 3 + Math.floor(t * (0.5 + (i % 5) * 0.5))) % CYCLE.length];
  const soilMaterial = (i: number, t: number): number => SOIL[(i + Math.floor(t * (0.8 + i * 0.4))) % SOIL.length];
  const postMaterial = (i: number, t: number): number => POST_CYCLE[(i + Math.floor(t * 0.9)) % POST_CYCLE.length];
  const t0 = freshAt ?? 0;

  const tiles: number[] = [], planters: number[] = [], posts: number[] = [];
  const soilOnly: number[] = [mWood, 0];
  return {
    content: finishContent(c),
    options: { dynamicCapacity: 32, stretch: ['post'] },
    envIntensity: 0.35,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.55, distance: 11, target: [0, 0.4, 0] },
    setup(scene: Scene) {
      for (let i = 0; i < TILES; i++) {
        const h = scene.spawn(tile, { materials: [tileMaterial(i, t0)] });
        // Raised above the floor, so their shadows (a grille's with its holes) fall where they can be seen.
        scene.setPosition(h, -4 + (i % COLUMNS) * 2, 0.5, -2.4 + Math.floor(i / COLUMNS) * 1.9);
        tiles.push(h);
      }
      for (let i = 0; i < PLANTERS; i++) {
        soilOnly[1] = soilMaterial(i, t0);
        const h = scene.spawn(planter, { materials: soilOnly });
        scene.setPosition(h, -3 + i * 3, 0.25, 3.3);
        planters.push(h);
      }
      for (let i = 0; i < POSTS; i++) {
        const h = scene.spawn(post, { materials: [postMaterial(i, t0)] });
        scene.setPosition(h, i === 0 ? -6 : 6, 0.8, 0);
        // A stretched post and a mirrored one: the swaps keep both.
        if (i === 0) scene.setScale(h, 1.5, 1.2, 0.8); else scene.setScale(h, -1.2, 1, 1.4);
        posts.push(h);
      }
    },
    update(scene: Scene, t: number) {
      if (freshAt === null) {
        for (let i = 0; i < TILES; i++) scene.setMaterial(tiles[i], tileMaterial(i, t));
        for (let i = 0; i < PLANTERS; i++) scene.setMaterial(planters[i], soilMaterial(i, t), 1);
        for (let i = 0; i < POSTS; i++) scene.setMaterial(posts[i], postMaterial(i, t));
      }
      // Every fourth tile scrolls its texture, whatever material it has.
      for (let i = 1; i < TILES; i += 4) scene.setUvTransform(tiles[i], 1, 1, wrap(0.15 * t), wrap(-0.1 * t));
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 6.2, 8.4, 0, 0.2, 0.2);
    },
  };
}
