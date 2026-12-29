// What a water's surface meets (called by main.ts after the pools): things drawn after it, under it and over it; fog;
// a clipped view through a door and one behind a mirror, each against the same view without the clip; and, on WebGPU,
// ambient occlusion and screen reflections in the same frame.
import { createEngine, lookAt, type Camera, type CameraView, type Engine, type SceneContent, type SceneOptions } from '../../src/index.ts';
import { createWaters, type WaterDesc } from '../../src/water/index.ts';
import { ambientOcclusion, screenReflections } from '../../src/screen-effects/index.ts';
import { reflectCamera } from '../../src/materials/reflection.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, diffImages, harness, readCanvas } from '../lifecycle/harness.ts';
import { W, H, panel } from '../weather-check/shared.ts';

type Vec = [number, number, number];

/** A horizontal rectangle facing up, from (x0, z0) to (x1, z1) at height y. */
const flat = (name: string, material: number, x0: number, z0: number, x1: number, z1: number, y: number) => buildMesh({
  name, material, positions: [x0, y, z0, x1, y, z0, x1, y, z1, x0, y, z1], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2],
});
const content = (materials: SceneContent['materials'], meshes: SceneContent['meshes'], textures: SceneContent['textures'] = []): SceneContent =>
  ({ textures, materials, meshes, statics: meshes.map((_, mesh) => ({ mesh })) });
const still = { waves: 0, foam: 0, refraction: 0 };

interface Rig { readonly canvas: HTMLCanvasElement; readonly engine: Engine; readonly camera: Camera; errors: number }

async function open(backend: 'webgpu' | 'webgl2', tier: 'low' | 'medium'): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  Object.assign(engine.post, { toneMapper: 'none', directOutput: false, dither: 0, sharpen: 0, taa: false, autoExposure: false, bloom: 0, vignette: 0, grain: 0 });
  const camera = engine.createCamera({ near: 0.1, far: 60, fovY: Math.PI / 3 });
  lookAt(camera, 0, 4, 6, 0, 0, 0);
  return { canvas, engine, camera, errors: 0 };
}

let time = 0;

/** A scene of its own, run for a few frames: its picture. */
async function shot(rig: Rig, scene: SceneContent, options: SceneOptions, waters: readonly WaterDesc[],
  setUp: (s: Awaited<ReturnType<Engine['createScene']>>) => void = () => {}, frames = 4): Promise<Uint8ClampedArray> {
  const made = await rig.engine.createScene(scene, options);
  setUp(made);
  if (waters.length > 0) await createWaters(made, waters);
  let image!: Uint8ClampedArray;
  for (let i = 0; i < frames; i++) {
    rig.engine.frame(made, rig.camera, time += 1000 / 60);
    rig.errors += rig.engine.stats.gpuErrors + rig.engine.stats.lateCompiles;
    image = readCanvas(rig.canvas);
  }
  // Errors arrive a while after the frame that made them.
  await new Promise(resolve => setTimeout(resolve, 100));
  rig.engine.frame(made, rig.camera, time += 1000 / 60);
  rig.errors += rig.engine.stats.gpuErrors;
  made.destroy();
  return image;
}

/** The pixel a world point falls on in `shot`'s camera. */
function pixel(rig: Rig, image: Uint8ClampedArray, p: Vec): Vec {
  const m = rig.camera.viewProj, w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  const x = Math.floor((0.5 + 0.5 * (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w) * W);
  const y = Math.floor((0.5 - 0.5 * (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w) * H);
  const i = 4 * (y * W + x);
  return [image[i], image[i + 1], image[i + 2]];
}

/** Leaves pictures on the page, side by side; `&images=1` also puts them in the run's stats. */
function show(name: string, ...pictures: readonly Uint8ClampedArray[]): void {
  const sheet = document.createElement('canvas');
  sheet.width = W * pictures.length; sheet.height = H; sheet.title = name; document.body.append(sheet);
  const at = sheet.getContext('2d', { willReadFrequently: true })!;
  pictures.forEach((picture, i) => at.putImageData(new ImageData(new Uint8ClampedArray(picture.map((v, k) => k % 4 === 3 ? 255 : v)), W, H), i * W, 0));
  if (new URLSearchParams(location.search).has('images')) ((harness.stats.images ??= {}) as Record<string, string>)[name] = sheet.toDataURL();
}

const apart = (a: Vec, b: Vec): number => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

/** A blended card and a particle: hidden by the surface from below it, drawn over it from above. */
async function cover(rig: Rig, label: (text: string) => string): Promise<void> {
  const materials = [{ unlit: true, color: [0.4, 0.4, 0.4] as Vec }, { unlit: true, color: [1, 0, 0] as Vec, alpha: 0.6, alphaMode: 'blend' as const }];
  const pool: WaterDesc = { ...still, bounds: [-3, -3, 3, 3], reflectance: 0, absorption: [1, 1, 1], scatter: [0, 0.1, 0.4] };
  const ground = flat('floor', 0, -4, -4, 4, 4, -0.8);
  const options: SceneOptions = { particles: { mote: { capacity: 8, life: 100, size: 0.7, speed: 0, color: [0, 1, 0, 1] } } };
  for (const kind of ['card', 'particle'] as const) {
    const picture = (at: number | null, wet: boolean): Promise<Uint8ClampedArray> => shot(rig,
      content(materials, at === null || kind === 'particle' ? [ground] : [ground, flat('card', 1, -0.6, -0.6, 0.6, 0.6, at)]),
      options, wet ? [pool] : [], at === null || kind === 'card' ? () => {} : (s) => { s.addEmitter('mote', { position: [0, at, 0], rate: 60 }); }, 8);
    const bare = await picture(null, true), dry = await picture(null, false);
    const under = await picture(-0.45, true), seen = await picture(-0.45, false), over = await picture(0.45, true);
    const hidden = diffImages(bare, under, W, 2), shown = diffImages(dry, seen, W, 8).pixels, covering = diffImages(bare, over, W, 8).pixels;
    check(label(`a ${kind} under the surface is hidden by it`), hidden.pixels === 0 && shown > 100, { differing: hidden.pixels, maxDiff: hidden.maxDiff, withoutWater: shown });
    check(label(`a ${kind} above the surface is drawn over it`), covering > 100, { covering });
  }
}

/** In a fog thick enough to hide the ground, the water beside it is the fog's colour as well. */
async function fog(rig: Rig, label: (text: string) => string): Promise<void> {
  const color: Vec = [0.2, 0.45, 0.7];
  const scene = content([{ unlit: true, color: [0.1, 0.1, 0.1] }],
    [flat('ground', 0, -5, -3, 0, 3, 0), flat('bed', 0, 0, -3, 2.5, 3, -0.3)]);
  const waters: WaterDesc[] = [
    { bounds: [0, -3, 2.5, 3], sky: [1, 1, 1], reflectance: 0.5, foam: 0.5, scatter: [0.5, 0, 0] },
    { bounds: [2.5, -3, 5, 3], sky: [1, 1, 1], depth: 1, scatter: [0.5, 0, 0] },
  ];
  const paint = (s: Awaited<ReturnType<Engine['createScene']>>): void => { s.clearColor.set(color); };
  const at: Vec[] = [[1, 0, 0], [2.2, 0, -2], [3.5, 0, 1], [1.5, 0, 2]];
  const thick = await shot(rig, scene, { fog: { color, density: 3 } }, waters, paint);
  const ground = pixel(rig, thick, [-2, 0, 0]);
  const worst = Math.max(...at.map((p) => apart(pixel(rig, thick, p), ground)));
  const clear = await shot(rig, scene, { fog: { color, density: 0.001 } }, waters, paint);
  show(label('fog'), thick, clear);
  const visible = Math.min(...at.map((p) => apart(pixel(rig, clear, p), pixel(rig, clear, [-2, 0, 0]))));
  check(label('in thick fog the water goes to the fog colour like the ground beside it'), worst <= 1 && visible > 10,
    { ground: ground.join(), worst, inThinFog: visible });
}

/** Views into textures shown side by side: each clipped view against the same view without the clip. */
async function clipped(rig: Rig, label: (text: string) => string): Promise<void> {
  const size = { width: W / 2, height: H / 2 };
  const names = ['door', 'door plain', 'mirror', 'mirror plain'];
  const half = W / H / 2;
  const scene = await rig.engine.createScene({
    textures: names.map((name) => ({ name, usage: 'color' as const, target: size })),
    materials: [{ unlit: true, color: [0.05, 0.5, 0.1] }, { unlit: true, color: [0.6, 0.3, 0.05] },
      ...names.map((_, i) => ({ unlit: true, color: [1, 1, 1] as Vec, colorTexture: i }))],
    meshes: [flat('bed', 0, -3, -2, 3, 2, -0.6), panel('wall', 3, 0.4, 1), ...names.map((name, i) => panel(name, half, 0.5, i + 2))],
    statics: [{ mesh: 0, visibility: 1 }, { mesh: 1, position: [0, 0.3, -2], visibility: 1 },
      ...names.map((_, i) => ({ mesh: i + 2, position: [i % 2 === 0 ? -half : half, i < 2 ? 100.5 : 99.5, 0] as Vec, visibility: 2 }))],
  });
  const source = rig.engine.createCamera({ near: 0.1, far: 60, fovY: Math.PI / 3 });
  const mirrored = rig.engine.createCamera({ near: 0.1, far: 60, fovY: Math.PI / 3 });
  const front = rig.engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 30 });
  lookAt(source, 0, 3, 8, 0, 0, 0);
  lookAt(front, 0, 100, 10, 0, 100, 0);
  // A wall mirror at z = -3: the mirrored eye stands beyond it and keeps what lies before it.
  reflectCamera(source, mirrored, [0, 0, 1, 3]);
  const [water] = (await createWaters(scene, [{ bounds: [-2.5, -1.8, 2.5, 1.8], reflectance: 0.3, sky: [0.3, 0.5, 1] }])).list;
  const views: CameraView[] = [
    { camera: source, destination: 0, mask: 1, clip: [0, 0, -1, 4] }, { camera: source, destination: 1, mask: 1 },
    { camera: mirrored, destination: 2, mask: 1, clip: [0, 0, 1, 3] }, { camera: mirrored, destination: 3, mask: 1 },
    { camera: front, mask: 2 },
  ];
  const prepared = await rig.engine.prepareViews(scene, views);
  const frame = (): Uint8ClampedArray => {
    rig.engine.frameViews(scene, prepared, time += 1000 / 60);
    rig.errors += rig.engine.stats.gpuErrors + rig.engine.stats.lateCompiles;
    return readCanvas(rig.canvas);
  };
  frame();
  const wet = frame();
  water.visible = false;
  const dry = frame();
  show(label('clipped views'), wet, dry);
  /** Quadrant (column, row) of a picture. */
  const quarter = (image: Uint8ClampedArray, column: number, row: number): Uint8ClampedArray => {
    const out = new Uint8ClampedArray(W * H);
    for (let y = 0; y < H / 2; y++) {
      const from = 4 * ((y + row * H / 2) * W + column * W / 2);
      out.set(image.subarray(from, from + 2 * W), y * 2 * W);
    }
    return out;
  };
  // The march may land a pixel along a reflected outline on the other side of it (the two views start their rays at
  // different points): allowed in 1 of 800 pixels. With reflections off the pictures are equal.
  for (const [row, name] of [[0, 'a clipped door view'], [1, 'a clipped mirror view']] as const) {
    const difference = diffImages(quarter(wet, 0, row), quarter(wet, 1, row), W / 2, 3);
    const covered = diffImages(quarter(wet, 0, row), quarter(dry, 0, row), W / 2, 8).pixels;
    check(label(`${name} draws the water as the view without the clip does`), difference.pixels <= W * H / 800 && covered > 100,
      { differing: difference.pixels, maxDiff: difference.maxDiff, at: difference.at, water: covered });
  }
  prepared.release();
  scene.destroy();
}

/** Ambient occlusion and screen reflections around a pool: the bank's corner darkens, the water's picture stays. */
async function effects(rig: Rig, label: (text: string) => string): Promise<void> {
  const room = content(
    [{ color: [0.7, 0.7, 0.7], roughness: 0.9, metallic: 0 }, { color: [0.9, 0.9, 0.9], roughness: 0.04, metallic: 1 }],
    [flat('bank', 0, -4, -2, 1.5, 0, 0), flat('glossy', 1, 1.5, -2, 4, 0, 0), panel('wall', 4, 1.5), flat('bed', 0, -4, 0, 4, 3, -0.5)],
  );
  const scene: SceneContent = { ...room, statics: room.statics!.map((x) => x.mesh === 2 ? { mesh: 2, position: [0, 1.5, -2] } : x) };
  const waters: WaterDesc[] = [{ ...still, bounds: [-2, 0, 2, 2], reflectance: 1, sky: [0, 0, 0], absorption: [0, 0, 0] }];
  const without = await shot(rig, scene, {}, waters);
  const dry = await shot(rig, scene, {}, []);
  const both = await shot(rig, scene, { screen: [...ambientOcclusion({ radius: 0.8, intensity: 2 }), ...screenReflections()] }, waters);
  show(label('screen effects'), without, both, dry);
  const corner: Vec = [-1.5, 0, -1.95], water: Vec = [0, 0, 1.2], glossy: Vec = [2.3, 0, -1];
  check(label('occlusion darkens the bank beside the pool'), pixel(rig, without, corner)[1] - pixel(rig, both, corner)[1] > 8,
    { without: pixel(rig, without, corner).join(), with: pixel(rig, both, corner).join() });
  check(label('screen reflections change the glossy bank'), apart(pixel(rig, without, glossy), pixel(rig, both, glossy)) > 8,
    { without: pixel(rig, without, glossy).join(), with: pixel(rig, both, glossy).join() });
  check(label('the water reflects once: its picture is the one without the effects'),
    apart(pixel(rig, without, water), pixel(rig, both, water)) <= 4 && apart(pixel(rig, without, water), pixel(rig, dry, water)) > 20,
    { without: pixel(rig, without, water).join(), with: pixel(rig, both, water).join(), bed: pixel(rig, dry, water).join() });
}

export async function surfaces(backend: 'webgpu' | 'webgl2', tier: 'low' | 'medium'): Promise<void> {
  const label = (text: string): string => `${tier} surfaces: ${text}`;
  const rig = await open(backend, tier);
  try {
    await cover(rig, label);
    await fog(rig, label);
    await clipped(rig, label);
    // The screen effects are WebGPU's.
    if (backend === 'webgpu') await effects(rig, label);
    check(label('no GPU errors and nothing compiled late'), rig.errors === 0, { errors: rig.errors });
    harness.stats.backend = rig.engine.backend;
  } finally { rig.engine.destroy(); rig.canvas.remove(); }
}
