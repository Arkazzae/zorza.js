// `scene=uvanim`: per-instance UV transforms of dynamic instances (Instance.uvScale and Instance.uvOffset, ARCHITECTURE §5, §8), under a
// shadowed spot light:
//   back row    eight billboards of one unlit, blended material whose texture is a sprite sheet of 4 × 4 flame frames
//               (generated here; each cell carries a white bar as long as its frame number, so a shot shows which
//               frame each one draws), every instance at a frame offset and a frame rate of its own (spriteCell)
//   floor       three conveyor belts of one material that tiles its chevrons ×6 along the belt (uvScaleOffset), two
//               scrolled per instance on top of that, at different speeds and in opposite directions, one still
//   canopy      two grilles of one alpha-tested material lying flat above the floor, its holes tiled ×3 by the
//               material: the left one scrolled per instance, the right one still. The shadow under the left one moves
//               with its holes (shadow depth tests the base colour's alpha with the same record), the right one's not
//   right       a lit panel whose normal map the material places on its own (tiled ×2, the placed variant), scrolled
//               per instance: base colour and normal map move together, as one material
// Every transform is a function of the simulation time (no accumulated dt), so shots repeat.

import type { Instance } from '../../src/scene/instance.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import { spriteCell, type Scene } from '../../src/engine.ts';
import { builder, finish, plane, quad } from './mesh-gen.ts';
import { bitmapTexture, checker, grille, rivetNormal, uvGrid, type Pixel } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatX, quatY, type DemoScene } from './content.ts';

const COLUMNS = 4, ROWS = 4;

/**
 * A sprite sheet of COLUMNS × ROWS flame frames, top left first: a teardrop flame whose height, width and lean change
 * from frame to frame (yellow-white core, red edges, alpha falling off to the sides), and a white bar along the bottom
 * of each cell as long as its frame number (1 to 16 sixteenths). Cells keep a transparent margin, so filtering at a
 * cell's edge does not reach into its neighbour.
 */
function flameSheet(size: number): Pixel {
  const cell = size / COLUMNS;
  return (x, y, o, i) => {
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), k = cy * COLUMNS + cx;
    const u = (x - cx * cell + 0.5) / cell, v = (y - cy * cell + 0.5) / cell;
    o[i] = 0; o[i + 1] = 0; o[i + 2] = 0; o[i + 3] = 0;
    if (v > 0.93 && v < 0.97 && u > 0.04 && u < 0.04 + 0.92 * (k + 1) / (COLUMNS * ROWS)) { o[i] = 255; o[i + 1] = 255; o[i + 2] = 255; o[i + 3] = 255; return; }
    const phase = (k / (COLUMNS * ROWS)) * 2 * Math.PI;
    const h = 0.62 + 0.2 * Math.sin(phase * 2), w = 0.2 + 0.05 * Math.sin(phase * 3 + 1), lean = 0.1 * Math.sin(phase);
    const t = (0.88 - v) / h; // 0 at the base, 1 at the tip
    if (t < 0 || t > 1) return;
    const r = w * Math.sqrt(1 - t) * Math.min(1, 0.35 + 2.5 * t);
    const d = Math.abs(u - 0.5 - lean * t * t) / Math.max(r, 1e-3);
    if (d >= 1) return;
    const a = 1 - d, core = Math.max(0, 1 - d * 1.8 - t * 0.9);
    o[i] = 255; o[i + 1] = Math.round(60 + 195 * Math.min(1, core + a * 0.35)); o[i + 2] = Math.round(30 + 200 * core);
    o[i + 3] = Math.round(255 * Math.min(1, a * 1.6) * (1 - t * t * 0.6));
  };
}

/** Chevrons pointing along +U: yellow on dark grey, two per texture width. */
function chevrons(size: number): Pixel {
  return (x, y, o, i) => {
    const u = (x + 0.5) / size, v = (y + 0.5) / size;
    const s = (u * 2 - Math.abs(v - 0.5) + 4) % 1;
    const on = s < 0.32;
    o[i] = on ? 230 : 44; o[i + 1] = on ? 186 : 44; o[i + 2] = on ? 40 : 48; o[i + 3] = 255;
  };
}

/** x mod 1 in [0, 1): an offset kept small, where float32 still resolves a texel. */
const wrap = (x: number): number => x - Math.floor(x);

export async function buildUvAnimScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const [tFlames, tChevrons, tGrille, tGrid, tRivets, tFloor] = (await Promise.all([
    bitmapTexture('flame sheet', 'color', 512, flameSheet(512)),
    bitmapTexture('chevrons', 'color', 256, chevrons(256)),
    bitmapTexture('grille', 'color', 256, grille(256, 2)),
    bitmapTexture('uv grid', 'color', 256, uvGrid(256)),
    bitmapTexture('rivets.normal', 'normal', 256, rivetNormal(256, 3, 2.5)),
    bitmapTexture('floor', 'color', 256, checker(8, 256, [150, 146, 140], [110, 106, 100])),
  ])).map(t => addTexture(c, t));

  const mFloor = addMaterial(c, { name: 'floor', colorTexture: tFloor, roughness: 0.9, uvScaleOffset: [4, 3, 0, 0] });
  const mFlame = addMaterial(c, { name: 'flame frames', unlit: true, colorTexture: tFlames, color: [2.5, 2.2, 2], alphaMode: 'blend', doubleSided: true });
  const mBelt = addMaterial(c, { name: 'belt', colorTexture: tChevrons, roughness: 0.55, uvScaleOffset: [6, 1, 0, 0] });
  const mGrille = addMaterial(c, {
    name: 'grille', colorTexture: tGrille, color: [1, 0.85, 0.7], alphaMode: 'mask', doubleSided: true,
    roughness: 0.5, metallic: 0.6, uvScaleOffset: [3, 3, 0, 0],
  });
  const mPanel = addMaterial(c, {
    name: 'panel, normal placed', colorTexture: tGrid, normalTexture: tRivets, roughness: 0.35, metallic: 0.2,
    normalUv: affineOfTransform({ offset: [0, 0], rotation: 0, scale: [2, 2] }),
  });

  let b = builder(); plane(b, 9, 6, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });
  b = builder(); quad(b, 0.8, 0.8);
  const flame = addMesh(c, finish(b, 'flame', { material: mFlame }));
  b = builder(); plane(b, 3, 0.5, 1, 1, 1);
  const belt = addMesh(c, finish(b, 'belt', { material: mBelt }));
  b = builder(); quad(b, 1.4, 1.4);
  const canopy = addMesh(c, finish(b, 'canopy', { material: mGrille }));
  b = builder(); quad(b, 1.1, 1.1);
  const panel = addMesh(c, finish(b, 'panel', { material: mPanel }));

  c.lights.push(
    { kind: 'spot', position: [-0.3, 4.4, 0.6], direction: [0, -1, -0.12], color: [1, 0.92, 0.8], intensity: 75, range: 10, innerAngle: 0.55, outerAngle: 0.85, layer: 0, castShadows: true },
    { kind: 'point', position: [3, 2.4, 2.6], color: [0.7, 0.8, 1], intensity: 12, range: 10, layer: 0 },
  );

  const flames: Instance[] = [], belts: Instance[] = [];
  let grilleMoving: Instance, panelH: Instance;
  const cell = new Float64Array(4);
  // Per flame: first frame and frames per second.
  const FIRST = [0, 5, 10, 3, 14, 7, 1, 12], FPS = [6, 8, 10, 12, 14, 16, 9, 20];
  // Belt speeds in tiles per second (the material's tiles: its uvScaleOffset applies first).
  const SPEED = [0.7, -0.45, 0];

  return {
    content: finishContent(c),
    options: { dynamicCapacity: 32 },
    envIntensity: 0.3,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.38, distance: 7.2, target: [0, 0.8, 0] },
    setup(scene: Scene) {
      for (let i = 0; i < FIRST.length; i++) {
        const h = scene.add(flame);
        h.position.set(-2.8 + i * 0.8, 1.9, -1.6);
        flames.push(h);
      }
      for (let i = 0; i < SPEED.length; i++) {
        const h = scene.add(belt);
        h.position.set(-1.1, 0.01, 1.3 + i * 0.6);
        belts.push(h);
      }
      grilleMoving = scene.add(canopy);
      grilleMoving.position.set(-1.2, 1.35, -0.2);
      grilleMoving.quaternion.set(...(quatX(-Math.PI / 2) as [number, number, number, number]));
      const still = scene.add(canopy);
      still.position.set(0.6, 1.35, -0.2);
      still.quaternion.set(...(quatX(-Math.PI / 2) as [number, number, number, number]));
      panelH = scene.add(panel);
      panelH.position.set(2.5, 0.75, 1.2);
      panelH.quaternion.set(...(quatY(-0.45) as [number, number, number, number]));
      scene.envIntensity = 0.3;
    },
    update(_scene: Scene, t: number) {
      for (let i = 0; i < flames.length; i++) {
        spriteCell(cell, COLUMNS, ROWS, FIRST[i] + Math.floor(t * FPS[i]));
        flames[i].uvScale.set(cell[0], cell[1]);
        flames[i].uvOffset.set(cell[2], cell[3]);
      }
      // Arrows move along +X: the texture is sampled further back as time goes on.
      for (let i = 0; i < belts.length; i++) { belts[i].uvScale.set(1, 1); belts[i].uvOffset.set(wrap(-SPEED[i] * t), 0); }
      grilleMoving.uvScale.set(1, 1);
      grilleMoving.uvOffset.set(wrap(0.12 * t), wrap(0.07 * t));
      panelH.uvScale.set(1, 1);
      panelH.uvOffset.set(wrap(0.1 * t), wrap(-0.05 * t));
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 3.4, 5.6, 0, 0.75, -0.1);
    },
  };
}
