// `scene=water`: material animation (Scene.setTextureTransform, MaterialDesc.animatedUv; ARCHITECTURE §8, Material
// animation), under a shadowed spot light:
//   pools       two static pools (merged statics) and three spawned water tiles of one lit water material, its base
//               colour tiled ×3 and scrolled one way, its normal map tiled ×4.5, turning slowly and scrolled another way:
//               every item of the material moves together, from one call per slot per frame. The left tile also tiles
//               its texture ×2 per instance (setUvTransform; on an animated material it applies before the material's
//               placement, so its water flows as fast as the others' on the texture), and the right one swaps between
//               the water and a stone material every 1.5 s (setMaterial into and out of an animated material)
//   canopy      a static alpha-tested grille above the floor whose base colour scrolls; its shadow is alpha-tested at
//               the mesh's UVs, without the placement (the shadow pass does not place an animated base colour)
//   waterfall   a static unlit blended sheet whose base colour falls down
// Every transform is a function of the simulation time (no accumulated dt), so shots repeat. Comparisons (the viewer
// passes its hold time as `at`):
//   track=still   never calls setTextureTransform: the materials stay at their build-time placements (time 0)
//   track=const   calls it every frame with the build-time placements: the same picture as track=still
//   static=1      the same materials without animatedUv, placed statically at the transforms of time `at`
//   tile=0        no tiling (uvScaleOffset absent): with track=still and static=1 at=0 every placement is the identity

import { lookAt, type Camera } from '../../src/scene/camera.ts';
import type { MaterialDesc, Scene } from '../../src/engine.ts';
import * as uvAffine from '../../src/core/math/uv-affine.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { builder, finish, plane, quad } from './mesh-gen.ts';
import { bitmapTexture, checker, grille, type Pixel } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, quatX, srgb, type DemoScene } from './content.ts';

/** x mod 1 in [0, 1): an offset kept small, where float32 still resolves a texel. */
const wrap = (x: number): number => x - Math.floor(x);
const TAU = 2 * Math.PI;

/** Tileable water colour: two crossing ripple bands over deep blue, and a pale mark in one corner that shows the motion. */
function waterColor(size: number): Pixel {
  return (x, y, o, i) => {
    const u = (x + 0.5) / size, v = (y + 0.5) / size;
    const r = 0.5 + 0.25 * Math.sin(TAU * (2 * u + v)) + 0.25 * Math.sin(TAU * (3 * v - u));
    const mark = u < 0.12 && v < 0.12;
    o[i] = mark ? 220 : Math.round(20 + 50 * r);
    o[i + 1] = mark ? 235 : Math.round(70 + 90 * r);
    o[i + 2] = mark ? 240 : Math.round(120 + 100 * r);
    o[i + 3] = 255;
  };
}

/** Tileable wave height in [−1, 1] and its tangent-space normal map (+Y green up, glTF; v down the image). */
const waveHeight = (u: number, v: number): number => 0.6 * Math.sin(TAU * (u + 2 * v)) + 0.4 * Math.sin(TAU * (3 * u - v));
function waterNormal(size: number, strength: number): Pixel {
  return (x, y, o, i) => {
    const e = 1 / size, u = (x + 0.5) / size, v = (y + 0.5) / size;
    const dhu = (waveHeight(u + e, v) - waveHeight(u - e, v)) / (2 * e), dhv = (waveHeight(u, v + e) - waveHeight(u, v - e)) / (2 * e);
    let nx = -dhu * strength, ny = dhv * strength, nz = 1;
    const l = Math.hypot(nx, ny, nz);
    nx /= l; ny /= l; nz /= l;
    o[i] = Math.round((nx * 0.5 + 0.5) * 255); o[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
    o[i + 2] = Math.round((nz * 0.5 + 0.5) * 255); o[i + 3] = 255;
  };
}

/** Falling streaks: pale blue, alpha from the streak pattern, tileable in V. */
function streaks(size: number): Pixel {
  return (x, y, o, i) => {
    const u = (x + 0.5) / size, v = (y + 0.5) / size;
    const s = 0.5 + 0.5 * Math.sin(TAU * (7 * u + 0.6 * Math.sin(TAU * v))) * Math.sin(TAU * (2 * v + 3 * u));
    o[i] = 190; o[i + 1] = 225; o[i + 2] = 255; o[i + 3] = Math.round(60 + 180 * s * s);
  };
}

/** A slot's transform at time t, as KHR_texture_transform gives it, into out: [offsetU, offsetV, rotation, scaleU, scaleV]. */
type Track = (out: Float64Array, t: number) => Float64Array;

function tracks(tile: number): { waterBase: Track; waterNormal: Track; grille: Track; fall: Track } {
  const put = (out: Float64Array, ou: number, ov: number, r: number, su: number, sv: number): Float64Array => {
    out[0] = ou; out[1] = ov; out[2] = r; out[3] = su; out[4] = sv;
    return out;
  };
  return {
    waterBase: (out, t) => put(out, wrap(0.06 * t), wrap(0.025 * t), 0, tile, tile),
    // About the texture's centre (0.5, 0.5): offset = c − R·S·c, so the turn does not sweep the tiles away.
    waterNormal: (out, t) => {
      const r = 0.05 * t, s = 1.5 * tile, c = Math.cos(r), n = Math.sin(r);
      return put(out, wrap(0.5 - s * (c * 0.5 + n * 0.5) - 0.04 * t), wrap(0.5 - s * (-n * 0.5 + c * 0.5) + 0.05 * t), r, s, s);
    },
    grille: (out, t) => put(out, wrap(0.13 * t), 0, 0, 1, 1),
    fall: (out, t) => put(out, 0, wrap(-0.35 * t), 0, 1, 1),
  };
}

/** The transform a slot's values give (texture-transform.ts affineOfTransform). */
const affine = (v: Float64Array): number[] => affineOfTransform({ offset: [v[0], v[1]], rotation: v[2], scale: [v[3], v[4]] });

export async function buildWaterScene(opts: { track?: string; static?: boolean; tile?: boolean; at?: number } = {}): Promise<DemoScene> {
  const track = opts.track ?? 'moving', staticMode = opts.static === true, tiled = opts.tile !== false;
  const tile = tiled ? 3 : 1;
  const tr = tracks(tile);
  const c = contentBuilder();
  const [tFloor, tWater, tWaves, tGrille, tFall, tStone] = (await Promise.all([
    bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [150, 146, 140], [112, 108, 102])),
    bitmapTexture('water', 'baseColor', 256, waterColor(256)),
    bitmapTexture('waves.normal', 'normal', 256, waterNormal(256, 0.12)),
    bitmapTexture('grille', 'baseColor', 256, grille(256, 2)),
    bitmapTexture('streaks', 'baseColor', 256, streaks(256)),
    bitmapTexture('stone', 'baseColor', 256, checker(4, 256, [120, 118, 112], [92, 90, 86])),
  ])).map(t => addTexture(c, t));

  // Build-time placements are those of time 0 (track=still draws them), or of time `at` in static mode, where the
  // materials are not animated and carry the transforms as static placements: the base colour's as the fold, the
  // normal map's relative to it, as MaterialDesc has them.
  const at = staticMode ? opts.at ?? 0 : 0;
  const slot = (): Float64Array => new Float64Array(5);
  const base = tr.waterBase(slot(), at), normal = tr.waterNormal(slot(), at), grilleT = tr.grille(slot(), at), fallT = tr.fall(slot(), at);
  const fold = (v: Float64Array): number[] | undefined => v[0] === 0 && v[1] === 0 && v[3] === 1 && v[4] === 1 ? undefined : [v[3], v[4], v[0], v[1]];
  const relative = (slot: Float64Array, basis: Float64Array): number[] => {
    const f = affine(basis);
    return uvAffine.compose(uvAffine.create(), affine(slot), uvAffine.invert(uvAffine.create(), f)!);
  };
  const animated = (slots: MaterialDesc['animatedUv']): Partial<MaterialDesc> => (staticMode ? {} : { animatedUv: slots });
  const scaleOffset = (v: Float64Array): Partial<MaterialDesc> => {
    const so = fold(v);
    return so === undefined ? {} : { uvScaleOffset: so };
  };

  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.9, uvScaleOffset: [4, 3, 0, 0] });
  const mWater = addMaterial(c, {
    name: 'water', baseColorTexture: tWater, normalTexture: tWaves, roughnessFactor: 0.18, metallicFactor: 0, normalScale: 1,
    ...scaleOffset(base), normalUv: relative(normal, base), ...animated(['baseColor', 'normal']),
  });
  const mGrille = addMaterial(c, {
    name: 'grille', baseColorTexture: tGrille, baseColorFactor: [1, 0.85, 0.7, 1], alphaMode: 'mask', alphaCutoff: 0.5, doubleSided: true,
    roughnessFactor: 0.5, metallicFactor: 0.6, ...scaleOffset(grilleT), ...animated(['baseColor']),
  });
  const mFall = addMaterial(c, {
    name: 'waterfall', unlit: true, baseColorTexture: tFall, baseColorFactor: [1.4, 1.5, 1.6, 0.85], alphaMode: 'blend', doubleSided: true,
    ...scaleOffset(fallT), ...animated(['baseColor']),
  });
  const mStone = addMaterial(c, { name: 'stone', baseColorTexture: tStone, baseColorFactor: srgb(255, 250, 240), roughnessFactor: 0.8 });

  let b = builder(); plane(b, 12, 8, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })), position: [0, 0, 0] });
  b = builder(); plane(b, 3, 2, 1, 1, 1);
  const pool = addMesh(c, finish(b, 'pool', { material: mWater }));
  addStatic(c, { mesh: pool, position: [-2.2, 0.02, 1.6] });
  addStatic(c, { mesh: pool, position: [1.4, 0.02, 1.6] });
  b = builder(); plane(b, 1.2, 1.2, 1, 1, 1);
  const tileMesh = addMesh(c, finish(b, 'water tile', { material: mWater }));
  b = builder(); quad(b, 2.2, 2.2);
  addStatic(c, { mesh: addMesh(c, finish(b, 'canopy', { material: mGrille })), position: [-1.6, 1.7, -0.9], rotation: quatX(-Math.PI / 2) });
  b = builder(); quad(b, 1.6, 2.6);
  addStatic(c, { mesh: addMesh(c, finish(b, 'waterfall', { material: mFall })), position: [2.6, 1.4, -1.6] });

  c.lights.push(
    { kind: 'spot', position: [-0.6, 4.6, 0.8], direction: [0, -1, -0.2], color: [1, 0.94, 0.85], intensity: 80, range: 11, innerAngle: 0.6, outerAngle: 0.9, layer: 0, castShadows: true },
    { kind: 'point', position: [3, 2.2, 2.8], color: [0.7, 0.8, 1], intensity: 10, range: 10, layer: 0 },
  );

  const tiles: number[] = [];
  const v = slot();
  const set = (scene: Scene, material: number, name: 'baseColor' | 'normal', track: Track, t: number): void => {
    track(v, t);
    scene.setTextureTransform(material, name, v[0], v[1], v[2], v[3], v[4]);
  };

  return {
    content: finishContent(c),
    options: { dynamicCapacity: 16 },
    envIntensity: 0.35,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.42, distance: 7.6, target: [0, 0.6, 0.4] },
    setup(scene: Scene) {
      for (let i = 0; i < 3; i++) {
        const h = scene.spawn(tileMesh);
        scene.setPosition(h, -2.4 + i * 2.4, 0.35 + 0.1 * i, -0.2);
        tiles.push(h);
      }
      // Tiled ×2 per instance. On the animated material it applies before the material's placement T (T ∘ P); in
      // static mode the material folds T and the instance's transform applies after it (P ∘ T), so that mode gives the
      // instance the P' with P' ∘ T = T ∘ P: the same scale, offset (1 − 2) × T's offset.
      if (staticMode) scene.setUvTransform(tiles[0], 2, 2, -base[0], -base[1]);
      else scene.setUvTransform(tiles[0], 2, 2, 0, 0);
      scene.envIntensity = 0.35;
    },
    update(scene: Scene, t: number) {
      // Into and out of the animated material: water for 1.5 s, stone for 1.5 s.
      scene.setMaterial(tiles[2], Math.floor(t / 1.5) % 2 === 0 ? mWater : mStone);
      if (staticMode || track === 'still') return;
      const time = track === 'const' ? 0 : t;
      set(scene, mWater, 'baseColor', tr.waterBase, time);
      set(scene, mWater, 'normal', tr.waterNormal, time);
      set(scene, mGrille, 'baseColor', tr.grille, time);
      set(scene, mFall, 'baseColor', tr.fall, time);
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 4.2, 6.4, 0, 0.5, 0.2);
    },
  };
}
