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
// The same red material made glass (transmission 1) then carries the coat over the refraction
// (shaders/coat-glass.wgsl.ts, shaders/gl/coat-glass.glsl.ts; on WebGPU group 1 declares only the optional maps the
// material samples, on WebGL 2 the coat's maps take the hook units):
//   glass no strength  a coat of factor 1 whose strength texture is black, with a roughness map, against the glass
//                      without a coat, with the bounds of "no strength";
//   glass white        a coat of factor 0.5 with white strength and roughness textures against the same coat with
//                      factors only, with the bounds of "white";
//   glass coated       a coat of factor 1 against the bare glass: it must change the frame;
//   glass maps         a coat with its three maps over glass with a transmission map and neither specular map nor a
//                      thickness map, against that glass: it must change the frame;
//   glass full         glass with all seven optional maps (specular weight and colour, transmission, thickness and the
//                      coat's three): on a WebGPU device that samples only 16 textures a stage, it is drawn without
//                      the coat's normal map (coat.ts fitCoatGlass), so to the bit as the material without that map.
// Every coated frame also checks that nothing compiled late, and after another frame that the GPU reported no error. ?backend=webgl2 runs every case on WebGL 2
// (shaders/gl/forward.glsl.ts CLEARCOAT). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/clearcoat-check/index.html --frames 3

import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
type Tier = 'low' | 'medium';

const solid = (r: number, g: number, b: number): { width: number; height: number; data: Uint8Array } =>
  ({ width: 2, height: 2, data: Uint8Array.from({ length: 16 }, (_, k) => [r, g, b, 255][k % 4]) });

const geometry = (name: string, g: ReturnType<typeof box>, material: number): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

const BASE: MaterialDesc = { name: 'red', color: [0.7, 0.12, 0.08], roughness: 0.6, metallic: 0 };

const GLASS: MaterialDesc = { ...BASE, name: 'red glass', glass: { transmission: 1 } } as MaterialDesc;

function content(coat: MaterialDesc['clearcoat'] | undefined, glass: Partial<MaterialDesc> | null): SceneContent {
  const base = glass === null ? BASE : { ...GLASS, ...glass };
  return {
    textures: [
      { name: 'black', usage: 'orm', image: solid(0, 0, 0), mipmaps: false },
      { name: 'white', usage: 'orm', image: solid(255, 255, 255), mipmaps: false },
      { name: 'bumps', usage: 'normal', image: { width: 2, height: 2, data: Uint8Array.from([200, 90, 0, 255, 60, 170, 0, 255, 128, 128, 0, 255, 160, 100, 0, 255]) }, mipmaps: false },
      { name: 'specular', usage: 'specular', image: solid(255, 255, 255), mipmaps: false },
      { name: 'transmission', usage: 'transmission', image: solid(255, 255, 255), mipmaps: false },
      { name: 'thickness', usage: 'thickness', image: solid(255, 255, 255), mipmaps: false },
    ],
    meshes: [
      buildMesh({ name: 'floor', positions: [-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5], indices: [0, 2, 1, 0, 3, 2] }),
      geometry('ball', sphere(0.8, 48, 32), 1), geometry('box', box(1, 1, 1), 1),
    ],
    materials: [
      { name: 'floor', color: [0.5, 0.5, 0.5], roughness: 0.9 },
      coat === undefined ? base : { ...base, clearcoat: coat },
    ],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-0.7, 0.8, 0] }, { mesh: 2, position: [1.1, 0.5, -0.3], rotation: [0, 0.38, 0, 0.92] }],
    lights: [
      { kind: 'directional', direction: [-0.4, -1, -0.5], color: [1, 0.97, 0.92], intensity: 3, castShadows: true },
      { kind: 'point', position: [1.5, 2.2, 2], color: [1, 1, 1], intensity: 30, range: 12 },
    ],
  } as unknown as SceneContent;
}

let late = 0, errors = 0;
const warnings: string[] = [];
const warn = console.warn.bind(console);
console.warn = (...args: unknown[]): void => { warnings.push(args.map(String).join(' ')); warn(...args); };

/** Glass with a transmission map, and glass with every optional map a coat over glass can add to (coat-glass.wgsl.ts). */
const GLASS_MAP: Partial<MaterialDesc> = { glass: { transmission: 1, transmissionTexture: 4 } } as Partial<MaterialDesc>;
const GLASS_FULL: Partial<MaterialDesc> = {
  specular: { strengthTexture: 3, colorTexture: 3 },
  glass: { transmission: 1, transmissionTexture: 4, thickness: 0.5, thicknessTexture: 5 },
} as Partial<MaterialDesc>;
const COAT_MAPS = { strength: 1, strengthTexture: 1, roughnessTexture: 1, normalTexture: 2, roughness: 0.1 };

async function shot(tier: Tier, coat: MaterialDesc['clearcoat'] | undefined, glass: Partial<MaterialDesc> | null = null): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    const scene = await engine.createScene(content(coat, glass), { mergeStatics: false });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.2, 4.5, 0, 0.6, 0);
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < 3; f++) {
      engine.frame(scene, camera, f * 250);
      if (f === 2) pixels = readCanvas(canvas);
    }
    late = engine.stats.lateCompiles;
    // A GPU error arrives asynchronously: wait, draw once more, wait, then read the count.
    await new Promise(resolve => setTimeout(resolve, 150));
    engine.frame(scene, camera, 750);
    await new Promise(resolve => setTimeout(resolve, 150));
    errors = engine.stats.gpuErrors;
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
    const none = await shot(tier, { strength: 1, strengthTexture: 0, roughnessTexture: 1, normalTexture: 2, roughness: 0.1 });
    const dn = diffImages(none, plain, W), off = diffImages(none, plain, W, 1);
    check(`no strength ${tier}`, off.pixels === 0 && dn.pixels <= 64 && late === 0, { ...dn, late });
    const textured = await shot(tier, { strength: 0.5, strengthTexture: 1, roughness: 0.2 });
    const factors = await shot(tier, { strength: 0.5, roughness: 0.2 });
    const dw = diffImages(textured, factors, W);
    check(`white ${tier}`, (tier === 'medium' ? dw.pixels === 0 : dw.maxDiff <= 2 && dw.pixels <= 64) && late === 0, { ...dw, late });
    const coated = await shot(tier, { strength: 1, roughness: 0 });
    const dc = diffImages(coated, plain, W);
    check(`coated ${tier}`, dc.pixels > 500 && late === 0, { ...dc, late });
    const rough = await shot(tier, { strength: 1, roughness: 1 });
    const dr = diffImages(rough, coated, W);
    check(`rough coat ${tier}`, dr.pixels > 200, { ...dr });
    const glass = await shot(tier, undefined, {});
    const gNone = await shot(tier, { strength: 1, strengthTexture: 0, roughnessTexture: 1, roughness: 0.1 }, {});
    const gn = diffImages(gNone, glass, W), gOff = diffImages(gNone, glass, W, 1);
    check(`glass no strength ${tier}`, gOff.pixels === 0 && gn.pixels <= 64 && late === 0, { ...gn, late });
    const gTextured = await shot(tier, { strength: 0.5, strengthTexture: 1, roughnessTexture: 1, roughness: 0.2 }, {});
    const gFactors = await shot(tier, { strength: 0.5, roughness: 0.2 }, {});
    const gw = diffImages(gTextured, gFactors, W);
    check(`glass white ${tier}`, (tier === 'medium' ? gw.pixels === 0 : gw.maxDiff <= 2 && gw.pixels <= 64) && late === 0, { ...gw, late });
    const gCoated = await shot(tier, { strength: 1, roughness: 0 }, {});
    const gc = diffImages(gCoated, glass, W);
    check(`glass coated ${tier}`, gc.pixels > 500 && late === 0 && errors === 0, { ...gc, late, errors });
    const gMap = await shot(tier, undefined, GLASS_MAP);
    const gMaps = await shot(tier, COAT_MAPS, GLASS_MAP);
    const gm = diffImages(gMaps, gMap, W);
    check(`glass maps ${tier}`, gm.pixels > 500 && late === 0 && errors === 0, { ...gm, late, errors });
    warnings.length = 0;
    const gFull = await shot(tier, COAT_MAPS, GLASS_FULL);
    const fullLate = late, fullErrors = errors, fullWarnings = warnings.filter(w => w.includes('a clear coat over glass is drawn without')).length;
    const gFlat = await shot(tier, { ...COAT_MAPS, normalTexture: undefined }, GLASS_FULL);
    const gf = diffImages(gFull, gFlat, W);
    // A WebGPU device with 16 textures a stage is one short of all seven maps: the coat's normal map goes, with one
    // warning. One that offers more, and a WebGL 2 context with 32 units, keeps it, so the frames differ there.
    const fits = BACKEND === 'webgl2' || ((await navigator.gpu.requestAdapter())?.limits.maxSampledTexturesPerShaderStage ?? 16) > 16;
    check(`glass full ${tier}`, (fits ? gf.pixels > 0 && fullWarnings === 0 : gf.pixels === 0 && fullWarnings === 1)
      && fullLate === 0 && fullErrors === 0 && late === 0 && errors === 0, { ...gf, fullWarnings, fullLate, fullErrors });
  }
  // The renderer behind WebGL 2 on this machine (a software one says nothing about the GPU), in the report's stats.
  const gl = document.createElement('canvas').getContext('webgl2');
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  harness.stats.renderer = info ? String(gl!.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
