// GPU check of MaterialDesc.depthTest and depthWrite: a marker behind a wall shows only without a depth test, and a
// blended surface that writes depth hides the blended surface behind it that is drawn after it. ?backend=webgl2 runs on
// WebGL 2.
//   node tools/build.ts && node tools/shot.ts --page examples/render-states-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type MaterialDesc, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { ambientOcclusion } from '../../src/screen-effects/index.ts';
import { check, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240;
const PARAMS = new URLSearchParams(location.search);
const BACKEND = PARAMS.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

const quad = buildMesh({
  name: 'quad', positions: [-1, 1, 0, 1, 1, 0, 1, -1, 0, -1, -1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
});

/** A red wall with a smaller green marker behind it. */
const behindWall = (marker: Partial<MaterialDesc>): SceneContent => ({
  textures: [], meshes: [quad], lights: [],
  materials: [{ name: 'wall', unlit: true, color: [0.6, 0, 0] }, { name: 'marker', unlit: true, color: [0, 0.6, 0], ...marker }],
  statics: [{ mesh: 0, materials: [0] }, { mesh: 0, materials: [1], position: [0, 0, -1], scale: [0.5, 0.5, 1] }],
}) as unknown as SceneContent;

/**
 * Two half-clear sheets that cross: the green one, whose middle is farther and so is drawn first, comes in front of the
 * blue one on its right half.
 */
const crossed = (green: Partial<MaterialDesc>): SceneContent => ({
  textures: [], meshes: [quad], lights: [],
  materials: [
    { name: 'green', unlit: true, color: [0, 0.6, 0], alphaMode: 'blend', alpha: 0.5, doubleSided: true, ...green },
    { name: 'blue', unlit: true, color: [0, 0, 0.6], alphaMode: 'blend', alpha: 0.5, doubleSided: true },
  ],
  statics: [
    { mesh: 0, materials: [0], position: [0, 0, -0.2], rotation: [0, -Math.sin(0.3), 0, Math.cos(0.3)] },
    { mesh: 0, materials: [1] },
  ],
}) as unknown as SceneContent;

/** A wall of one colour and a smaller sheet in front of it; `fog`: the scene has fog, which both take. */
const sheet = (over: Partial<MaterialDesc> | null, wall: readonly number[] = [0.6, 0.5, 0.4]): SceneContent => ({
  textures: [], meshes: [quad], lights: [],
  materials: [{ name: 'wall', unlit: true, color: wall }, { name: 'sheet', unlit: true, ...over }],
  statics: [{ mesh: 0, materials: [0], scale: [1.5, 1.2, 1] }, ...(over === null ? [] : [{ mesh: 0, materials: [1], position: [0, 0, 0.5], scale: [0.5, 0.5, 1] }])],
}) as unknown as SceneContent;

const FOG = { fog: { color: [0.1, 0.3, 0.8], density: 0.15 } } as unknown as SceneOptions;

interface Shot { pixels: Uint8ClampedArray; late: number; errors: number }

async function shot(world: SceneContent, options: SceneOptions = {}): Promise<Shot> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { tier: 'medium', fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    engine.post.bloom = 0;
    engine.post.taa = false;
    engine.post.vignette = 0;
    engine.post.toneMapper = 'none';
    const scene = await engine.createScene(world, options);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 4, 0, 0, 0);
    engine.frame(scene, camera, 0);
    await new Promise(resolve => setTimeout(resolve, 100));
    engine.frame(scene, camera, 250);
    const pixels = readCanvas(canvas);
    await new Promise(resolve => setTimeout(resolve, 100));
    const late = engine.stats.lateCompiles, errors = engine.stats.gpuErrors;
    scene.destroy();
    return { pixels, late, errors };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

const at = (a: Shot, x: number, y: number): number[] => Array.from(a.pixels.slice((y * W + x) * 4, (y * W + x) * 4 + 3));

async function main(): Promise<void> {
  const shots: Shot[] = [];
  const take = async (world: SceneContent, options?: SceneOptions): Promise<Shot> => {
    const s = await shot(world, options);
    shots.push(s);
    return s;
  };
  const centre = [W / 2, H / 2] as const;
  const hidden = await take(behindWall({ alphaMode: 'blend', alpha: 1 }));
  const seen = await take(behindWall({ alphaMode: 'blend', alpha: 1, depthTest: false }));
  check('behind a wall the marker is hidden', at(hidden, ...centre)[1] < 20, { centre: String(at(hidden, ...centre)) });
  check('without a depth test it shows through', at(seen, ...centre)[1] > 100 && at(seen, ...centre)[0] < 40, { centre: String(at(seen, ...centre)) });
  check('the wall beside it is as before', at(seen, W / 2 + 60, H / 2)[0] === at(hidden, W / 2 + 60, H / 2)[0], { side: String(at(seen, W / 2 + 60, H / 2)) });

  const plain = await take(crossed({})), writing = await take(crossed({ depthWrite: true }));
  const right = [W / 2 + 30, H / 2] as const, left = [W / 2 - 30, H / 2] as const;
  check('without depth writes both sheets show on either side', [left, right].every(p => at(plain, ...p)[1] > 40 && at(plain, ...p)[2] > 40),
    { left: String(at(plain, ...left)), right: String(at(plain, ...right)) });
  check('the sheet that writes depth hides the one behind it', at(writing, ...right)[1] > 40 && at(writing, ...right)[2] < 20, { right: String(at(writing, ...right)) });
  check('and not the one in front of it', at(writing, ...left).every((v, k) => Math.abs(v - at(plain, ...left)[k]) <= 2), { left: String(at(writing, ...left)) });

  // Each mode against an opaque sheet of the colour the mode should arrive at, worked out here.
  const near = (a: Shot, b: Shot): boolean => at(a, ...centre).every((v, k) => Math.abs(v - at(b, ...centre)[k]) <= 2);
  const compare = async (name: string, over: Partial<MaterialDesc>, expected: readonly number[], options?: SceneOptions): Promise<void> => {
    const drawn = await take(sheet(over), options), reference = await take(sheet({ color: expected as [number, number, number] }), options);
    check(name, near(drawn, reference), { drawn: String(at(drawn, ...centre)), expected: String(at(reference, ...centre)) });
  };
  await compare('multiply scales what lies behind', { alphaMode: 'multiply', color: [0.5, 1, 0.25] }, [0.3, 0.5, 0.1]);
  await compare('by as much as its alpha says', { alphaMode: 'multiply', color: [0.5, 1, 0.25], alpha: 0.5 }, [0.45, 0.5, 0.25]);
  await compare('premultiplied adds its colour over what the alpha leaves', { alphaMode: 'premultiplied', color: [0.2, 0.1, 0], alpha: 0.5 }, [0.5, 0.35, 0.2]);
  await compare('and glows with no alpha', { alphaMode: 'premultiplied', color: [0.2, 0.1, 0], alpha: 0 }, [0.8, 0.6, 0.4]);
  await compare('premultiplied at alpha one is opaque under fog', { alphaMode: 'premultiplied', color: [0.2, 0.7, 0.1] }, [0.2, 0.7, 0.1], FOG);
  // Behind a white multiplier the fogged wall stays as it was, but for the half metre of fog between the two.
  const through = await take(sheet({ alphaMode: 'multiply', color: [1, 1, 1] }), FOG), bare = await take(sheet(null), FOG);
  check('a white multiplier changes nothing under fog', near(through, bare) && at(bare, ...centre)[2] > at(bare, ...centre)[0],
    { through: String(at(through, ...centre)), bare: String(at(bare, ...centre)) });

  // Alpha hash: a sheet that fills a square of pixels, in white over black.
  const hashed = (alpha: number): SceneContent => ({
    textures: [], meshes: [quad], lights: [],
    materials: [{ name: 'hair', unlit: true, color: [1, 1, 1], alphaMode: 'mask', alphaHash: true, alpha }],
    statics: [{ mesh: 0, materials: [0], scale: [0.8, 0.8, 1] }],
  }) as unknown as SceneContent;
  /** The share of white in an 80 px square about the middle. */
  const share = (a: Shot): number => {
    let n = 0;
    for (let y = H / 2 - 40; y < H / 2 + 40; y++) for (let x = W / 2 - 40; x < W / 2 + 40; x++) if (a.pixels[(y * W + x) * 4] > 128) n++;
    return n / 6400;
  };
  const shares: number[] = [];
  for (const alpha of [0, 0.25, 0.75, 1]) shares.push(share(await take(hashed(alpha))));
  check('as many pixels remain as the alpha says', shares[0] === 0 && Math.abs(shares[1] - 0.25) < 0.02 && Math.abs(shares[2] - 0.75) < 0.02 && shares[3] === 1,
    { shares: String(shares) });
  // With a fading cutoff, which dithers by the same function: the sheet, about 150 px high, is half gone.
  const fade = { cutoff: { size: { hideBelow: 100, showAbove: 204 }, fade: true } } as unknown as SceneOptions;
  const faded: number[] = [];
  for (const alpha of [0.25, 1]) faded.push(share(await take(hashed(alpha), fade)));
  check('with a fading cutoff the smaller share remains', Math.abs(faded[0] - 0.25) < 0.02 && faded[1] > 0.3 && faded[1] < 0.7, { faded: String(faded) });

  // With a screen effect, opaque and mask pipelines write extra targets (WebGPU only).
  if (BACKEND === 'webgpu') {
    const lit = share(await take(hashed(0.25), { screen: ambientOcclusion({ radius: 0.6 }) }));
    check('beside ambient occlusion the hash cuts the same', Math.abs(lit - 0.25) < 0.02, { share: lit });
  }

  check('no late compiles or GPU errors', shots.every(s => s.late === 0 && s.errors === 0), { errors: shots.map(s => s.errors).join(''), late: shots.map(s => s.late).join('') });
  let refusal = '';
  try {
    await shot(behindWall({ depthWrite: false }));
  } catch (e) {
    refusal = e instanceof Error ? e.message : String(e);
  }
  check('an opaque surface without depth writes is refused', /depthWrite: false needs a blended alphaMode/.test(refusal), { refusal });
  finishChecks();
  // tools/shot.ts waits for frames to pass.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? e.stack ?? e.message : String(e);
  harness.ready = true;
});
