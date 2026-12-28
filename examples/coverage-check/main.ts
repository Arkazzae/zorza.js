// GPU check of MaterialDesc.alphaToCoverage: a disk cut out of a quad by a mask material. With multisampling its edge
// takes intermediate values that the plain cut-off does not have; with one sample the two frames are the same; the
// shadow it casts is the plain material's; and what stands behind shows through the cut. ?backend=webgl2 runs on WebGL 2.
//   node tools/build.ts && node tools/shot.ts --page examples/coverage-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type MaterialDesc, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, TEXELS = 64;
const PARAMS = new URLSearchParams(location.search);
const BACKEND = PARAMS.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
type Tier = 'low' | 'medium';

/** Alpha falls from the centre of the texture, crossing one half on a circle of radius 0.375. */
const disk = (): Uint8Array => Uint8Array.from(Array.from({ length: TEXELS * TEXELS }, (_, i) => {
  const d = Math.hypot((i % TEXELS + 0.5) / TEXELS - 0.5, (Math.floor(i / TEXELS) + 0.5) / TEXELS - 0.5);
  return [255, 255, 255, Math.round(Math.min(1, Math.max(0, 0.5 + (0.375 - d) * 4)) * 255)];
}).flat());

const quad = buildMesh({
  name: 'quad', positions: [-1, 1, 0, 1, 1, 0, 1, -1, 0, -1, -1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
});

/**
 * The cut disk in front of a green quad; or, `shadowed`, over a floor the camera looks at with the disk out of view.
 * `reversed` lists the cut material after the other one.
 */
function content(extra: Partial<MaterialDesc>, shadowed = false, reversed = false): SceneContent {
  const half = Math.SQRT1_2, cut = reversed ? 1 : 0, other = 1 - cut;
  const materials = [
    { name: 'cut', unlit: true, doubleSided: true, alphaMode: 'mask', colorTexture: 0, ...extra },
    { name: 'other', unlit: !shadowed, color: shadowed ? [0.8, 0.8, 0.8] : [0, 0.6, 0], doubleSided: true },
  ];
  return {
    textures: [{ name: 'disk', usage: 'color', mipmaps: false, image: { width: TEXELS, height: TEXELS, data: disk() } }],
    meshes: [quad],
    materials: reversed ? materials.reverse() : materials,
    statics: shadowed
      ? [
        { mesh: 0, materials: [cut], position: [0, 6, 0], rotation: [-half, 0, 0, half], scale: [1.5, 1.5, 1] },
        { mesh: 0, materials: [other], position: [0, -1, 0], rotation: [-half, 0, 0, half], scale: [3, 3, 1] },
      ]
      : [
        { mesh: 0, materials: [cut], position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1.2, 1.2, 1] },
        { mesh: 0, materials: [other], position: [1.5, 0, -1], rotation: [0, 0, 0, 1], scale: [1, 2, 1] },
      ],
    lights: shadowed ? [{ kind: 'directional', direction: [0.05, -1, 0.05], color: [1, 1, 1], intensity: 3, castShadows: true }] : [],
  } as unknown as SceneContent;
}

interface Shot { pixels: Uint8ClampedArray; late: number; errors: number }

/** Particles and lines in front of everything, both drawn after the scene's opaque and mask surfaces. */
const AFTER = { lines: true, particles: [{ name: 'motes', capacity: 200, life: 4, rate: 400, size: 0.25, speed: 0.6, spread: 2, color: [1, 0.5, 0.1, 0.5], blend: 'premultiplied' }] };

function addAfter(scene: Scene): void {
  scene.addEmitter('motes', { position: [0.9, 0, 0.5] });
  scene.createLines({
    kind: 'segments', color: [0.2, 0.4, 1, 0.5], size: 5,
    positions: Array.from({ length: 6 }, (_, i) => [-1.5, -0.9 + i * 0.3, 0.6, 1.8, -0.6 + i * 0.3, 0.6]).flat(),
  });
}

/** Pixels that differ between `a` and `b` and lie more than a pixel from every pixel that differs between `c` and `d`. */
function elsewhere(a: Shot, b: Shot, c: Shot, d: Shot): number {
  const differs = (x: Shot, y: Shot, i: number, by: number): boolean => [0, 1, 2].some(k => Math.abs(x.pixels[i + k] - y.pixels[i + k]) > by);
  let n = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = (y * W + x) * 4;
    if (!differs(a, b, i, 2)) continue;
    let edge = false;
    for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) edge ||= differs(c, d, i + (v * W + u) * 4, 0);
    if (!edge) n++;
  }
  return n;
}

async function shot(world: SceneContent, tier: Tier, eye: readonly [number, number, number] = [0, 0, 4], after = false): Promise<Shot> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { tier, fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    engine.post.bloom = 0;
    engine.post.taa = false;
    engine.post.vignette = 0;
    const scene = await engine.createScene(world, (after ? AFTER : {}) as SceneOptions);
    if (after) addAfter(scene);
    const camera = engine.createCamera();
    lookAt(camera, eye[0], eye[1], eye[2], 0, eye[1] > 0 ? -1 : 0, 0);
    engine.frame(scene, camera, 0);
    engine.frame(scene, camera, 250);
    const pixels = readCanvas(canvas);
    await new Promise(resolve => setTimeout(resolve, 100));
    engine.frame(scene, camera, 500);
    await new Promise(resolve => setTimeout(resolve, 100));
    const late = engine.stats.lateCompiles, errors = engine.stats.gpuErrors;
    scene.destroy();
    return { pixels, late, errors };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** Pixels of the left half, where the background is black, that are neither black nor the disk's full white. */
function between(a: Shot): number {
  let n = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W / 2; x++) {
    const i = (y * W + x) * 4, v = a.pixels[i], full = a.pixels[(H / 2 * W + W / 2) * 4];
    if (v > a.pixels[0] + 20 && v < full - 20) n++;
  }
  return n;
}

async function main(): Promise<void> {
  const shots: Shot[] = [];
  const take = async (world: SceneContent, tier: Tier, eye?: readonly [number, number, number], after?: boolean): Promise<Shot> => {
    const s = await shot(world, tier, eye, after);
    shots.push(s);
    return s;
  };
  const coverage: Partial<MaterialDesc> = { alphaToCoverage: true };
  const plain = await take(content({}), 'medium'), soft = await take(content(coverage), 'medium');
  const counts = { plain: between(plain), soft: between(soft), ...diffImages(plain.pixels, soft.pixels, W, 2) };
  check('multisampled: the cut edge takes intermediate values', counts.plain < 20 && counts.soft > 60, counts);
  // Away from the edge nothing differs: the pixels that do form a thin ring.
  check('only the edge differs', counts.pixels > 100 && counts.pixels < 1500, counts);
  // The cut material listed first and last: its draws are followed by the particles and lines in either order.
  for (const reversed of [false, true]) {
    const a = await take(content({}, false, reversed), 'medium', undefined, true);
    const b = await take(content(coverage, false, reversed), 'medium', undefined, true);
    const seen = diffImages(plain.pixels, a.pixels, W, 8).pixels, leaked = elsewhere(a, b, plain, soft);
    check(`particles and lines after it are not masked${reversed ? ', materials reversed' : ''}`, seen > 500 && leaked === 0, { seen, leaked });
  }
  const low = await take(content({}), 'low'), lowSoft = await take(content(coverage), 'low');
  const single = diffImages(low.pixels, lowSoft.pixels, W, 0);
  check('one sample: the plain cut-off', single.pixels <= 4, single);
  const eye = [0, 2, 4] as const;
  const shadow = await take(content({}, true), 'medium', eye), shadowSoft = await take(content(coverage, true), 'medium', eye);
  const unshadowed = await take(content({ alphaCutoff: 1.01 }, true), 'medium', eye);
  const same = diffImages(shadow.pixels, shadowSoft.pixels, W, 0), cast = diffImages(shadow.pixels, unshadowed.pixels, W, 8);
  check('the shadow it casts is the plain cut-off\'s', same.pixels === 0 && cast.pixels > 500, { ...same, cast: cast.pixels });
  const lit = { unlit: false, color: [0.8, 0.5, 0.3] as const, sheen: { color: [0.4, 0.4, 0.4] as const } };
  const lobed = await take(content(lit), 'medium'), lobedSoft = await take(content({ ...lit, ...coverage }), 'medium');
  const both = diffImages(lobed.pixels, lobedSoft.pixels, W, 2);
  check('beside a lit material with sheen', both.pixels > 100 && both.pixels < 1500, both);
  check('no late compiles or GPU errors', shots.every(s => s.late === 0 && s.errors === 0), { errors: shots.map(s => s.errors).join(''), late: shots.map(s => s.late).join('') });
  let refusal = '';
  try {
    await shot(content({ alphaMode: 'blend', alphaToCoverage: true }), 'medium');
  } catch (e) {
    refusal = e instanceof Error ? e.message : String(e);
  }
  check('without mask mode it is refused', /alphaToCoverage needs alphaMode 'mask'/.test(refusal), { refusal });
  finishChecks();
  // tools/shot.ts waits for frames to pass.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? e.stack ?? e.message : String(e);
  harness.ready = true;
});
