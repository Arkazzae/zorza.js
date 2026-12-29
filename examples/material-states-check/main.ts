// GPU check of the separate occlusion map (MaterialDesc.occlusion): a flat quad facing the camera, lit by the ambient
// light alone, whose occlusion texture is sampled on the second UV set (u and v exchanged) at its own placement and
// with its own sampler. At points worked out from the camera and the UVs, the frame must equal that of a material
// whose ORM red channel holds the one value the point's texel has, within one 8-bit step; the same placement on the
// first UV set must give other values, and direct light alone must not be darkened. Every scene also holds a mesh with
// one UV set, hidden behind the quad. ?backend=webgl2 runs on WebGL 2.
//   node tools/build.ts && node tools/shot.ts --page examples/material-states-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { FogDesc } from '../../src/render/fog.ts';
import { createEngine, type Engine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { areaLight } from '../../src/lights/index.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, DISTANCE = 3, STRENGTH = 0.75;
const PARAMS = new URLSearchParams(location.search);
const BACKEND = PARAMS.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
/** The occlusion texture's four columns. */
const COLUMNS = [0, 80, 170, 255] as const;
/** The occlusion map's placement on its UV set: u' = u, v' = v / 2. */
const PLACEMENT = [1, 0, 0, 0.5, 0, 0] as const;
const BASE: MaterialDesc = { name: 'clay', color: [0.7, 0.5, 0.35], roughness: 0.8, metallic: 0, occlusionStrength: STRENGTH };

const texture = (name: string, width: number, texel: (x: number) => readonly number[]) => ({
  name, usage: 'orm', mipmaps: false, image: { width, height: 1, data: Uint8Array.from(Array.from({ length: width }, (_, x) => texel(x)).flat()) },
});

/** The quad spans [-1, 1]; uv0 runs right and down, the second set exchanges u and v. */
const CORNERS = [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const;
const uv0 = (x: number, y: number): [number, number] => [(x + 1) / 2, (1 - y) / 2];
const uv1 = (x: number, y: number): [number, number] => { const [u, v] = uv0(x, y); return [v, u]; };

function content(material: MaterialDesc, lit = false, secondSet = true): SceneContent {
  const quad = buildMesh({
    name: 'quad', positions: CORNERS.flatMap(([x, y]) => [x, y, 0]), uvs: CORNERS.flatMap(([x, y]) => uv0(x, y)), indices: [0, 1, 2, 0, 2, 3],
  });
  const second = new Uint8Array(new Float32Array(CORNERS.flatMap(([x, y]) => uv1(x, y))).buffer);
  return {
    textures: [
      texture('occlusion columns', 4, x => [COLUMNS[x], 9, 9, 255]),
      ...COLUMNS.map(v => texture(`occlusion ${v} in ORM`, 1, () => [v, 255, 255, 255])),
    ],
    // A second quad with one UV set, hidden behind the first: its pipelines are compiled for every material, too.
    meshes: [secondSet ? { ...quad, secondaryUv: second } : quad, { ...quad, name: 'behind', submeshes: quad.submeshes.map(s => ({ ...s, material: 1 })) }],
    materials: [material, { name: 'behind' }],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 0, -0.5] }],
    lights: lit ? [{ kind: 'directional', direction: [-0.3, -0.4, -0.85], color: [1, 1, 1], intensity: 3 }] : [],
  } as unknown as SceneContent;
}

interface Shot { pixels: Uint8ClampedArray; late: number; errors: number; fov: number }

async function shot(world: SceneContent, envIntensity = 1, fog?: FogDesc): Promise<Shot> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { tier: 'medium', fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    const scene = await engine.createScene(world, { mergeStatics: false, fog });
    scene.envIntensity = envIntensity;
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, DISTANCE, 0, 0, 0);
    engine.frame(scene, camera, 0);
    engine.frame(scene, camera, 250);
    const pixels = readCanvas(canvas);
    await new Promise(resolve => setTimeout(resolve, 150));
    engine.frame(scene, camera, 500);
    await new Promise(resolve => setTimeout(resolve, 150));
    const late = engine.stats.lateCompiles, errors = engine.stats.gpuErrors;
    scene.destroy();
    return { pixels, late, errors, fov: camera.fovY };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** The pixel over world point (x, y, 0), and the point under that pixel's centre. */
function probe(fov: number, x: number, y: number): { at: number; x: number; y: number } {
  const half = DISTANCE * Math.tan(fov / 2);
  const px = Math.floor((x / (half * W / H) + 1) / 2 * W), py = Math.floor((1 - y / half) / 2 * H);
  return { at: (py * W + px) * 4, x: (((px + 0.5) / W) * 2 - 1) * half * W / H, y: (1 - ((py + 0.5) / H) * 2) * half };
}

/** The column of the occlusion texture the placed UV of `set` reads at a world point, nearest, repeating. */
function column(set: typeof uv0, x: number, y: number): number {
  const [u, v] = set(x, y);
  return Math.floor((((PLACEMENT[0] * u + PLACEMENT[1] * v + PLACEMENT[4]) % 1) + 1) % 1 * 4);
}

async function main(): Promise<void> {
  const occlusion = { texture: 0, uv: PLACEMENT, sampler: { magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'none' } } as const;
  const mapped = await shot(content({ ...BASE, occlusion, secondaryUv: ['occlusion'] }));
  const onFirst = await shot(content({ ...BASE, occlusion }));
  const plain = await shot(content(BASE));
  const references: Shot[] = [];
  for (let k = 0; k < 4; k++) references.push(await shot(content({ ...BASE, ormTexture: 1 + k })));
  const clean = (...shots: Shot[]): boolean => shots.every(s => s.late === 0 && s.errors === 0);
  check('no late compiles or GPU errors', clean(mapped, onFirst, plain, ...references), { errors: mapped.errors, late: mapped.late });
  // Points at the middle of each quarter of the quad in y (the second set's u) and x (the first set's u).
  const places = [-0.75, -0.25, 0.25, 0.75];
  for (const [name, frame, set] of [['second UV set', mapped, uv1], ['first UV set', onFirst, uv0]] as const) {
    let worst = 0, told = '';
    const seen = new Set<number>();
    for (const wx of places) for (const wy of places) {
      const p = probe(frame.fov, wx, wy), k = column(set, p.x, p.y);
      seen.add(k);
      for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(frame.pixels[p.at + c] - references[k].pixels[p.at + c]));
      if (told.length < 120) told += `${k}:${frame.pixels[p.at]}/${references[k].pixels[p.at]} `;
    }
    check(`occlusion on the ${name} is the texel's value`, worst <= 1 && seen.size === 4, { worst, columns: seen.size, told });
  }
  // The values are apart: occlusion 0.25 (texel 0 at strength 0.75) against 1 (texel 255).
  const centre = probe(plain.fov, -0.25, 0.25).at;
  check('the four values differ', references[3].pixels[centre] - references[0].pixels[centre] > 30, { dark: references[0].pixels[centre], white: references[3].pixels[centre] });
  const moved = diffImages(mapped.pixels, onFirst.pixels, W, 4);
  check('the second UV set is not the first', moved.pixels > 2000, { pixels: moved.pixels });
  const full = diffImages(references[3].pixels, plain.pixels, W, 1);
  check('a white value is no occlusion', full.pixels === 0, { pixels: full.pixels });
  // Occlusion darkens ambient light only: with the ambient light off, the direct light is what it was.
  const lit = await shot(content(BASE, true), 0), litMapped = await shot(content({ ...BASE, occlusion, secondaryUv: ['occlusion'] }, true), 0);
  const direct = diffImages(lit.pixels, litMapped.pixels, W, 1);
  check('direct light is not darkened', direct.pixels === 0 && lit.pixels[probe(lit.fov, 0, 0).at] > 30 && clean(lit, litMapped), { pixels: direct.pixels, centre: lit.pixels[probe(lit.fov, 0, 0).at] });
  // With the other material families.
  const both = await shot(content({ ...BASE, occlusion, secondaryUv: ['occlusion'], sheen: { color: [0.4, 0.4, 0.4] }, clearcoat: { strength: 1 } }));
  const bare = await shot(content({ ...BASE, sheen: { color: [0.4, 0.4, 0.4] }, clearcoat: { strength: 1 } }));
  const combined = diffImages(both.pixels, bare.pixels, W, 2);
  check('with sheen and a coat it still darkens', combined.pixels > 2000 && clean(both, bare), { pixels: combined.pixels, errors: both.errors });
  const fog: FogDesc = { color: [0.4, 0.5, 0.6], density: 0.2 };
  const foggy = await shot(content({ ...BASE, occlusion, secondaryUv: ['occlusion'] }), 1, fog), foggyBare = await shot(content(BASE), 1, fog);
  const inFog = diffImages(foggy.pixels, foggyBare.pixels, W, 2);
  check('in fog it still darkens', inFog.pixels > 2000 && clean(foggy, foggyBare), { pixels: inFog.pixels, errors: foggy.errors });
  const panel = areaLight({ position: [0, 0, 1.2], direction: [0, 0, -1], width: 1.2, height: 0.6, intensity: 2, range: 40 });
  const under = (m: MaterialDesc): SceneContent => ({ ...content(m), lights: [panel] });
  const lamped = await shot(under({ ...BASE, occlusion, secondaryUv: ['occlusion'] })), lampedBare = await shot(under(BASE));
  const inLamp = diffImages(lamped.pixels, lampedBare.pixels, W, 2);
  check('under an area light it still darkens', inLamp.pixels > 2000 && clean(lamped, lampedBare), { pixels: inLamp.pixels, errors: lamped.errors });
  let refusal = '';
  try {
    await shot(content({ ...BASE, occlusion, secondaryUv: ['occlusion'] }, false, false));
  } catch (e) {
    refusal = e instanceof Error ? e.message : String(e);
  }
  check('a mesh without the second set is refused', /material 0 needs the mesh's secondary UV stream/.test(refusal), { refusal });
  finishChecks();
  // tools/shot.ts waits for frames to pass.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? e.stack ?? e.message : String(e);
  harness.ready = true;
});
