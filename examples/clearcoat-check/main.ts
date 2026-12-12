// GPU check of KHR_materials_clearcoat (materials.ts FEATURE_CLEARCOAT; shaders/forward.wgsl.ts MODULE_CLEARCOAT): a
// sphere, a box and a floor under a shadowed directional light, a point light and the environment, at tiers medium
// (MSAA, shadow maps) and low. The cases:
//   no strength   a coat of factor 1 whose strength texture is black, with its roughness and normal maps, against the
//                 material without a coat: the coat text must leave the material's own light as it was. Within one
//                 8-bit step on at most 64 pixels: the coat's line in the light loops can change how the compiler
//                 rounds the material's own sum there (measured: none at medium, 6 pixels of the highlight at low);
//   white         a coat of factor 0.5 with a white strength texture, against the same coat with no texture: to the bit
//                 at medium; at low within two 8-bit steps on at most 64 pixels, as the two programs differ only in a
//                 sampled 1.0 the compiler may fold differently (measured since frame-set pipelines: 23 pixels by 2);
//   coated        a coat of factor 1 against none: it must change the frame (a highlight and the Fresnel dimming);
//   rough coat    roughness 0 against 1: the coat's highlight must change with it.
// Every coated frame also checks that nothing compiled late. ?backend=webgl2 runs every case on WebGL 2
// (shaders/gl/forward.glsl.ts CLEARCOAT). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/clearcoat-check/index.html --frames 3

import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
type Tier = 'low' | 'medium';

const solid = (r: number, g: number, b: number): { width: number; height: number; data: Uint8Array } =>
  ({ width: 2, height: 2, data: Uint8Array.from({ length: 16 }, (_, k) => [r, g, b, 255][k % 4]) });

const geometry = (name: string, g: ReturnType<typeof box>, material: number): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

const BASE: MaterialDesc = { name: 'red', baseColorFactor: [0.7, 0.12, 0.08, 1], roughnessFactor: 0.6, metallicFactor: 0 };

function content(coat: MaterialDesc['clearcoat'] | undefined): SceneContent {
  return {
    textures: [
      { name: 'black', usage: 'orm', image: solid(0, 0, 0), mipmaps: false },
      { name: 'white', usage: 'orm', image: solid(255, 255, 255), mipmaps: false },
      { name: 'bumps', usage: 'normal', image: { width: 2, height: 2, data: Uint8Array.from([200, 90, 0, 255, 60, 170, 0, 255, 128, 128, 0, 255, 160, 100, 0, 255]) }, mipmaps: false },
    ],
    meshes: [
      buildMesh({ name: 'floor', positions: [-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5], indices: [0, 2, 1, 0, 3, 2] }),
      geometry('ball', sphere(0.8, 48, 32), 1), geometry('box', box(1, 1, 1), 1),
    ],
    materials: [
      { name: 'floor', baseColorFactor: [0.5, 0.5, 0.5, 1], roughnessFactor: 0.9 },
      coat === undefined ? BASE : { ...BASE, clearcoat: coat },
    ],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-0.7, 0.8, 0] }, { mesh: 2, position: [1.1, 0.5, -0.3], rotation: [0, 0.38, 0, 0.92] }],
    lights: [
      { kind: 'directional', direction: [-0.4, -1, -0.5], color: [1, 0.97, 0.92], intensity: 3, castShadows: true },
      { kind: 'point', position: [1.5, 2.2, 2], color: [1, 1, 1], intensity: 30, range: 12 },
    ],
  } as unknown as SceneContent;
}

let late = 0;

async function shot(tier: Tier, coat: MaterialDesc['clearcoat'] | undefined): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    const scene = await engine.createScene(content(coat), { mergeStatics: false });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.2, 4.5, 0, 0.6, 0);
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < 3; f++) {
      engine.frame(scene, camera, f * 250);
      if (f === 2) pixels = readCanvas(canvas);
    }
    late = engine.stats.lateCompiles;
    scene.destroy();
    return pixels!;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

async function main(): Promise<void> {
  for (const tier of ['medium', 'low'] as const) {
    const plain = await shot(tier, undefined);
    const none = await shot(tier, { factor: 1, texture: 0, roughnessTexture: 1, normalTexture: 2, roughnessFactor: 0.1 });
    const dn = diffImages(none, plain, W), off = diffImages(none, plain, W, 1);
    check(`no strength ${tier}`, off.pixels === 0 && dn.pixels <= 64 && late === 0, { ...dn, late });
    const textured = await shot(tier, { factor: 0.5, texture: 1, roughnessFactor: 0.2 });
    const factors = await shot(tier, { factor: 0.5, roughnessFactor: 0.2 });
    const dw = diffImages(textured, factors, W);
    check(`white ${tier}`, (tier === 'medium' ? dw.pixels === 0 : dw.maxDiff <= 2 && dw.pixels <= 64) && late === 0, { ...dw, late });
    const coated = await shot(tier, { factor: 1, roughnessFactor: 0 });
    const dc = diffImages(coated, plain, W);
    check(`coated ${tier}`, dc.pixels > 500 && late === 0, { ...dc, late });
    const rough = await shot(tier, { factor: 1, roughnessFactor: 1 });
    const dr = diffImages(rough, coated, W);
    check(`rough coat ${tier}`, dr.pixels > 200, { ...dr });
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
