// GPU check of CameraView.clip (src/render/view-clip.ts). A mirror camera below a floor looks up into a texture. The
// floor's slab, pipes under it and boxes under those stand in the way. Above it: forty lamps (light clusters), a sun
// with cascades, depth fog, glass, particles; in further runs a box of medium that reaches below the floor (lamps and
// sun shadows in it, glass through it, a volumeFade veil and particles), also with nearFade. Also lit particles beside the
// lamps, and views with `volumes: false` against a scene without medium. The reference is the same mirror camera, unclipped, in a scene in which
// nothing stands below the floor, so what the clipped view gets wrong about view depth shows as a difference. At the
// camera heights 1.5 m and 5 cm, with 4 samples (tier high) and 1 (low).
// What reads the scene's depth is checked the same way: a screen pass of the game's own that paints each pixel by the
// place sceneWorldAt gives (and by the ray where nothing is drawn) and, on WebGPU, ambient occlusion with screen-space
// reflections.
// The effects are also compared in the view of a wall mirror, the viewer half a metre from the wall.
// ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/view-clip-check/index.html [--url-params backend=webgl2]

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type CameraView, type Engine, type Scene, type SceneContent, type Tier } from '../../src/engine.ts';
import { reflectCamera } from '../../src/materials/reflection.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { ambientOcclusion, screenReflections } from '../../src/screen-effects/index.ts';
import type { ScreenPassDesc } from '../../src/render/hook-core.ts';
import { check, diffImages, fail, finishChecks, harness, checks, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 480, H = 270, MIRROR = 1, PANEL = 2, FRAMES = 40;
type Vec = [number, number, number];
type Mist = 'none' | 'mist' | 'mist with nearFade';
/** The clip plane's height: the view keeps what is above it. */
const LEVEL = 0.005;

const cube = box(1, 1, 1);
const PALETTE: readonly Vec[] = [[0.9, 0.2, 0.2], [0.2, 0.8, 0.3], [0.2, 0.35, 0.9], [0.85, 0.75, 0.2], [0.7, 0.7, 0.7]];
const GLASS = PALETTE.length, BELOW = GLASS + 1, SCREEN = BELOW + 1, VEIL = SCREEN + 1;

/** `below`: the floor's slab and what hangs under it, which the clipped view must leave out. */
function content(below: boolean): SceneContent {
  const statics: object[] = [];
  const put = (position: Vec, scale: Vec, material: number) => statics.push({ mesh: 0, position, scale, materials: [material] });
  // Stacked boxes over the floor, near and far, none touching the plane.
  for (let i = 0; i < 60; i++) {
    const x = (i % 10) * 1.3 - 6, z = -Math.floor(i / 10) * 3.5;
    put([x, 0.45 + (i % 3) * 0.2, z], [0.6, 0.6, 0.6], i % PALETTE.length);
    put([x + 0.25, 1.7 + (i % 4) * 0.3, z - 0.3], [0.9, 0.12, 0.9], (i + 2) % PALETTE.length);
  }
  put([0, 3.4, -12], [16, 0.2, 5], 4);
  put([-1.2, 1, 1], [1.2, 1.2, 0.05], GLASS);
  put([1.6, 0.8, -0.5], [1.4, 1, 0.05], VEIL);
  if (below) {
    put([0, -0.1, -8], [30, 0.2, 40], BELOW);
    for (let i = 0; i < 8; i++) put([0, -0.4 - (i % 2) * 0.3, 3 - i * 2.5], [20, 0.18, 0.18], BELOW);
    for (let i = 0; i < 40; i++) put([(i % 8) * 1.6 - 5.6, -1.2 - (i % 3) * 0.5, 2 - Math.floor(i / 8) * 2], [0.9, 0.5, 0.9], BELOW);
  }
  // The panel that shows the mirror's texture to the canvas view, far from everything.
  statics.push({ mesh: 1, position: [0, -200, 0], visibility: PANEL });
  return {
    meshes: [
      buildMesh({ name: 'box', positions: cube.positions, normals: cube.normals, uvs: cube.uvs, indices: cube.indices }),
      buildMesh({
        name: 'panel', positions: [-W / H, -1, 0, W / H, -1, 0, W / H, 1, 0, -W / H, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: SCREEN,
      }),
    ],
    textures: [{ name: 'mirror', usage: 'color', target: { width: W, height: H } }],
    materials: [
      ...PALETTE.map(color => ({ color, roughness: 0.6 })),
      { color: [0.8, 0.9, 1], roughness: 0, glass: { transmission: 1 } },
      { color: [1, 0, 1], roughness: 0.5 },
      { unlit: true, fog: false, colorTexture: 0 },
      { unlit: true, alphaMode: 'blend', color: [0.1, 0.6, 0.9], alpha: 0.5, volumeFade: true },
    ],
    statics,
    lights: [
      { kind: 'directional', direction: [-0.45, -1, -0.35], color: [1, 0.95, 0.9], intensity: 2.5, castShadows: true, shadow: { cascades: 3, distance: 30 } },
      ...Array.from({ length: 40 }, (_, i) => ({
        kind: 'point', position: [(i % 5) * 2.6 - 5.2, 1.15, 1 - Math.floor(i / 5) * 2.6], range: 2.2, color: PALETTE[i % 4], intensity: 4,
      })),
    ],
  } as unknown as SceneContent;
}

/**
 * The medium: from under the floor up where something stands below it, so that the clipped view's rays have to start at
 * the plane; from the plane up in the reference.
 */
function medium(below: boolean, mist: Mist) {
  const bottom = below ? -2 : LEVEL, top = 3;
  return {
    name: 'mist', size: { width: 8, height: 8, depth: 8 }, density: new Uint8Array(512).fill(255), position: [0, (bottom + top) / 2, -6] as Vec, halfSize: [8, (top - bottom) / 2, 11] as Vec,
    medium: { scattering: [0.05, 0.05, 0.06] as Vec, extinction: 0.07, emission: [0.02, 0.015, 0.03] as Vec },
    // Uniform detail noise changes nothing to see, but holds the march at the tier's step count: the two boxes then
    // take their samples at the same places, whatever their grids' texels measure.
    detail: { size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64).fill(255), scale: 1 },
    localLights: true, receiveShadows: true, glass: true, ...(mist === 'mist with nearFade' ? { nearFade: [1, 5] } : {}),
  };
}

/** What a depth check adds to a scene. */
interface Extra { screen?: ScreenPassDesc[] }

async function sceneFor(engine: Engine, below: boolean, mist: Mist, emit = true, smoke = false, steam = mist !== 'none', extra: Extra = {}): Promise<Scene> {
  const scene = await engine.createScene(content(below), {
    ...(extra.screen === undefined ? {} : { screen: extra.screen }),
    mergeStatics: false, ...(mist === 'none' ? {} : { volumes: [medium(below, mist)] }), fog: { color: [0.25, 0.3, 0.4], density: 0.06 },
    particles: [{
      name: 'sparks', capacity: 300, rate: 200, life: [0.8, 1.4], shape: { kind: 'sphere', radius: 0.3 }, speed: [0.5, 1.5], spread: 1,
      size: 0.12, color: [2, 1.2, 0.4, 1], blend: 'additive',
    }, ...(!steam ? [] : [{
      name: 'steam', capacity: 100, rate: 60, life: [0.8, 1.4] as [number, number], shape: { kind: 'sphere' as const, radius: 0.3 },
      speed: [0.3, 0.8] as [number, number], spread: 1, size: 0.25, color: [0.6, 0.6, 0.7, 0.5] as [number, number, number, number],
      blend: 'premultiplied' as const, volumeFade: true,
    }]), ...(smoke ? [{
      name: 'smoke', capacity: 600, rate: 40, life: [0.8, 1.4] as [number, number], shape: { kind: 'sphere' as const, radius: 0.35 },
      speed: [0.1, 0.3] as [number, number], spread: 1, size: 0.5, color: [0.8, 0.8, 0.8, 0.6] as [number, number, number, number],
      blend: 'premultiplied' as const, lit: true,
    }] : [])],
  });
  scene.clearColor.set([0.03, 0.04, 0.06]);
  if (!emit) return scene;
  // Beside lamps from near to far, so that the depth slice each one falls in matters.
  if (smoke) for (let row = 0; row < 8; row++) scene.addEmitter('smoke', { position: [((row * 2) % 5) * 2.6 - 4.7, 1.15, 1 - row * 2.6] });
  scene.addEmitter('sparks', { position: [1, 1.3, 0.5] });
  scene.addEmitter('sparks', { position: [-2, 1, -5] });
  if (steam) scene.addEmitter('steam', { position: [-0.5, 1, -1.5] });
  return scene;
}

/** What the mirror view of `below` or bare scene draws with the camera `height` above the floor, clipped or not. */
async function picture(engine: Engine, canvas: HTMLCanvasElement, below: boolean, clipped: boolean, height: number, mist: Mist, smoke = false, extra: Extra = {}): Promise<Uint8ClampedArray> {
  const scene = await sceneFor(engine, below, mist, true, smoke, mist !== 'none', extra);
  const source = engine.createCamera(), mirror = engine.createCamera();
  const flat = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 10 });
  lookAt(source, 0, height, 4, 0, height < 0.5 ? 0.6 : 0.4, -3);
  reflectCamera(source, mirror, [0, 1, 0, 0]);
  lookAt(flat, 0, -200, 2, 0, -200, 0);
  const view: CameraView = { camera: mirror, destination: 0, mask: MIRROR, ...(clipped ? { clip: [0, 1, 0, -LEVEL] } : {}) };
  const list = await engine.prepareViews(scene, [view, { camera: flat, mask: PANEL }]);
  for (let i = 0; i < FRAMES; i++) {
    engine.frameViews(scene, list, i * 16);
    await new Promise(requestAnimationFrame);
  }
  engine.frameViews(scene, list, FRAMES * 16);
  const image = readCanvas(canvas);
  list.release();
  scene.destroy();
  return image;
}

/**
 * One list of views while the plane of the clipped one turns through its eye and back, its array written in place:
 * clipped, drawn whole (the eye on the cut side), clipped again. Each picture is compared with a view that never had
 * the other state.
 */
async function turning(engine: Engine, canvas: HTMLCanvasElement, tier: Tier): Promise<void> {
  // No particles: they would move between the pictures.
  const scene = await sceneFor(engine, true, 'none', false);
  const source = engine.createCamera(), mirror = engine.createCamera();
  const flat = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 10 });
  lookAt(source, 0, 1.5, 4, 0, 0.4, -3);
  reflectCamera(source, mirror, [0, 1, 0, 0]);
  lookAt(flat, 0, -200, 2, 0, -200, 0);
  const plane = [0, 1, 0, -LEVEL], panel: CameraView = { camera: flat, mask: PANEL };
  const open = (clip: boolean) => engine.prepareViews(scene, [{ camera: mirror, destination: 0, mask: MIRROR, ...(clip ? { clip: plane } : {}) }, panel]);
  const list = await open(true), whole = await open(false);
  let time = 0;
  const shot = async (views: Awaited<ReturnType<typeof open>>): Promise<Uint8ClampedArray> => {
    for (let i = 0; i < 4; i++) { engine.frameViews(scene, views, time); await new Promise(requestAnimationFrame); }
    engine.frameViews(scene, views, time);
    return readCanvas(canvas);
  };
  for (let i = 0; i < FRAMES; i++) { time = i * 16; engine.frameViews(scene, list, time); await new Promise(requestAnimationFrame); }
  const before = await shot(list), reference = await shot(whole);
  const compiles = engine.stats.pipelines;
  // Keeps what is below the floor, where the mirror's eye is, then what is above y = -1 m: both sides of the eye at -1.5 m.
  plane[3] = 1;
  const shallow = await shot(list);
  plane[3] = 1.6;
  const through = await shot(list);
  plane[3] = -LEVEL;
  const after = await shot(list);
  const cut = diffImages(before, reference, W), turned = diffImages(shallow, reference, W);
  const drawn = diffImages(through, reference, W), back = diffImages(before, after, W);
  check(`${tier}, turning plane: clipped differs from whole`, cut.pixels > W * H / 4, { ...cut });
  check(`${tier}, turning plane: a plane in front of the eye still cuts`, turned.pixels > 0, { ...turned });
  check(`${tier}, turning plane: the eye on the cut side draws the view whole`, drawn.pixels === 0, { ...drawn });
  check(`${tier}, turning plane: clipped again as before`, back.pixels === 0, { ...back });
  check(`${tier}, turning plane: no pipeline made`, engine.stats.pipelines === compiles, { made: engine.stats.pipelines - compiles });
  list.release();
  whole.release();
  scene.destroy();
}

/** Lit particles take their lamps from the light cluster at their view depth, which a tilted near plane does not give. */
async function lampLit(engine: Engine, canvas: HTMLCanvasElement, tier: Tier): Promise<void> {
  for (const height of [1.5, 0.05]) {
    const label = `${tier}, lit particles beside lamps, camera ${height} m above the floor`;
    const shot = (below: boolean, clipped: boolean, smoke = true) => picture(engine, canvas, below, clipped, height, 'none', smoke);
    const reference = await shot(false, false), shows = diffImages(reference, await shot(false, false, false), W);
    check(`${label}: they show`, shows.pixels > W * H / 200, { ...shows });
    const d = diffImages(reference, await shot(true, true), W);
    check(`${label}: clipped as unclipped without the floor`, d.maxDiff <= 2 || d.pixels < W * H / 500, { ...d });
  }
}

/**
 * CameraView.volumes: a view that leaves the volumes out draws as the same view of a scene without medium, its glass,
 * volumeFade veil and particles with it, also in the list where another view draws them; the flag is read every frame.
 */
async function leftOut(engine: Engine, canvas: HTMLCanvasElement, tier: Tier): Promise<void> {
  const source = engine.createCamera(), mirror = engine.createCamera();
  const flat = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 10 });
  lookAt(source, 0, 1.5, 4, 0, 0.4, -3);
  reflectCamera(source, mirror, [0, 1, 0, 0]);
  lookAt(flat, 0, -200, 2, 0, -200, 0);
  const panel: CameraView = { camera: flat, mask: PANEL };
  const into: CameraView = { camera: mirror, destination: 0, mask: MIRROR, clip: [0, 1, 0, -LEVEL] };
  const onto: CameraView = { camera: source, mask: MIRROR };
  const draw = async (mist: Mist, views: CameraView[], change?: () => void): Promise<Uint8ClampedArray> => {
    // The volumeFade steam also without medium, where it fades against nothing: the picture to reach has it.
    const scene = await sceneFor(engine, true, mist, true, false, true);
    const list = await engine.prepareViews(scene, views);
    change?.();
    for (let i = 0; i < FRAMES; i++) {
      engine.frameViews(scene, list, i * 16);
      await new Promise(requestAnimationFrame);
    }
    engine.frameViews(scene, list, FRAMES * 16);
    const image = readCanvas(canvas);
    list.release();
    scene.destroy();
    return image;
  };
  const same = (name: string, a: Uint8ClampedArray, b: Uint8ClampedArray): void => {
    const d = diffImages(a, b, W);
    // The glass of a scene with a box in it is another shader text: a step of rounding.
    check(`${tier}, volumes left out: ${name}`, d.maxDiff <= 2 && d.pixels < W * H / 50, { ...d });
  };
  for (const [name, views] of [['a texture view', (v: boolean) => [{ ...into, volumes: v }, panel]], ['a canvas view', (v: boolean) => [{ ...onto, volumes: v }]]] as const) {
    const without = await draw('none', views(true)), within = await draw('mist', views(true));
    const shows = diffImages(without, within, W);
    check(`${tier}, volumes left out: ${name} shows the medium by default`, shows.pixels > W * H / 4, { ...shows });
    same(`${name} draws none of it`, without, await draw('mist', views(false)));
    const live = views(true) as { volumes?: boolean }[];
    same(`${name} takes a flag cleared after prepare`, without, await draw('mist', live as CameraView[], () => { live[0].volumes = false; }));
  }
  same('after a view with the medium in the same list', await draw('none', [into, panel]),
    await draw('mist', [into, { ...into, volumes: false }, panel]));
  const both = await draw('mist', [{ ...into, volumes: false }, into, panel]);
  same('the view after it has the medium again', await draw('mist', [into, panel]), both);
}

/**
 * A screen pass that paints each pixel by the place the depth gives, as a pass that stops at the scene would use it:
 * the place itself where something is drawn, the direction to it where nothing is. The panel's own view, far below,
 * is left alone.
 */
const STOP: ScreenPassDesc = { name: 'stop', textureViews: true, hook: { name: 'stop', depth: true, wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
  let world = sceneWorldAt(c.uv, max(sceneDepthAt(c.uv), 0.000001));
  if (length(world - vec3f(0.0, -200.0, 0.0)) < 50.0) { return hdr; }
  if (length(world) > 10000.0) { return normalize(world) * 0.5 + vec3f(0.5); }
  return sin(world * 0.6) * 0.5 + vec3f(0.5);
}` } };

/**
 * What reads the scene's depth: clipped, with the floor, as unclipped without it. With multisampling a pass reads one
 * sample's depth for the pixel, and in a clipped view depth also changes across a pixel with the near plane's tilt: the
 * places are then a little off, the more so the closer the camera is to the plane (camera-and-views.md). So the high
 * tier is compared from 1.5 m only, with a wider bound.
 */
async function readsDepth(engine: Engine, canvas: HTMLCanvasElement, tier: Tier): Promise<void> {
  const effects = (): ScreenPassDesc[] => [...ambientOcclusion({ radius: 0.6, textureViews: true }), ...screenReflections({ textureViews: true, maxRoughness: 0.7, resolution: 1 })];
  const cases: [string, Extra, Extra][] = [['a screen pass that stops at the depth', { screen: [STOP] }, {}]];
  if (BACKEND === 'webgpu') cases.push(['ambient occlusion and reflections', { screen: effects() }, {}]);
  const msaa = engine.stats.msaa > 1;
  for (const height of msaa ? [1.5] : [1.5, 0.05]) for (const [name, on, off] of cases) {
    const label = `${tier}, ${name}, camera ${height} m above the floor`;
    const shot = (below: boolean, clipped: boolean, extra: Extra) => picture(engine, canvas, below, clipped, height, 'none', false, extra);
    const reference = await shot(false, false, on), shows = diffImages(await shot(false, false, off), reference, W, 3);
    check(`${label}: it shows`, shows.pixels > W * H / 400, { ...shows });
    // The effects read sample 0 and stay close; a resolved depth is the nearest sample's.
    const d = diffImages(reference, await shot(true, true, on), W, msaa ? 32 : 8);
    check(`${label}: clipped as unclipped without the floor`, d.pixels < W * H / 200, { ...d });
  }
}

/**
 * A wall mirror at x = 0 with the viewer half a metre from it: its near plane is steep, so one depth covers far places
 * from one side of the picture to the other. Ambient occlusion and reflections, clipped with blocks behind the mirror,
 * as unclipped without them. WebGPU only.
 */
async function wallMirror(engine: Engine, canvas: HTMLCanvasElement, tier: Tier): Promise<void> {
  const room = (behind: boolean): SceneContent => {
    const base = content(false) as unknown as { statics: object[] };
    const statics: object[] = [];
    const put = (position: Vec, scale: Vec, material: number) => statics.push({ mesh: 0, position, scale, materials: [material] });
    // Both stop short of the plane: a side face there would be in the reference and cut from the clipped view.
    put([4.05, -0.1, -1], [7.9, 0.2, 10], PALETTE.length - 1);
    put([4.05, 1.5, -5], [7.9, 3, 0.2], 0);
    for (let i = 0; i < 12; i++) put([0.5 + (i % 3) * 1.1, 0.3, 0.8 - Math.floor(i / 3) * 1.4], [0.6, 0.6, 0.6], i % 4);
    if (behind) for (let i = 0; i < 6; i++) put([-0.4 - (i % 2) * 0.5, 1, 2 - i], [0.3, 2, 0.6], BELOW);
    statics.push(base.statics[base.statics.length - 1]);
    return { ...base, statics } as unknown as SceneContent;
  };
  const effects = (): ScreenPassDesc[] => [...ambientOcclusion({ radius: 0.6, textureViews: true }), ...screenReflections({ textureViews: true, maxRoughness: 0.7, resolution: 1 })];
  const shot = async (behind: boolean, clipped: boolean, screen: ScreenPassDesc[] | undefined): Promise<Uint8ClampedArray> => {
    const data = room(behind);
    // Glossy enough for the floor to show what stands on it.
    (data.materials as { roughness?: number }[])[PALETTE.length - 1] = { color: PALETTE[PALETTE.length - 1], roughness: 0.15, metallic: 1 } as { roughness: number };
    const scene = await engine.createScene(data, { mergeStatics: false, ...(screen === undefined ? {} : { screen }) });
    const source = engine.createCamera(), mirror = engine.createCamera();
    const flat = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 10 });
    lookAt(source, 0.5, 1.5, 2.5, 0, 0.6, -0.5);
    reflectCamera(source, mirror, [1, 0, 0, 0]);
    lookAt(flat, 0, -200, 2, 0, -200, 0);
    const view: CameraView = { camera: mirror, destination: 0, mask: MIRROR, ...(clipped ? { clip: [1, 0, 0, -LEVEL] } : {}) };
    const list = await engine.prepareViews(scene, [view, { camera: flat, mask: PANEL }]);
    for (let i = 0; i < 8; i++) { engine.frameViews(scene, list, i * 16); await new Promise(requestAnimationFrame); }
    engine.frameViews(scene, list, 8 * 16);
    const image = readCanvas(canvas);
    list.release();
    scene.destroy();
    return image;
  };
  const label = `${tier}, wall mirror, viewer 0.5 m from it`;
  const reference = await shot(false, false, effects()), shows = diffImages(await shot(false, false, undefined), reference, W, 3);
  check(`${label}: the effects show`, shows.pixels > W * H / 50, { ...shows });
  const hidden = diffImages(reference, await shot(true, false, effects()), W);
  check(`${label}: without clip the blocks behind hide the view`, hidden.pixels > W * H / 8, { ...hidden });
  // Two steps are the tilted projection's rounding, as above. With multisampling, silhouettes differ by more in a few
  // hundred pixels: the unclipped view places sample 0's depth at the pixel's centre, the clipped one at the sample.
  const d = diffImages(reference, await shot(true, true, effects()), W, 2);
  check(`${label}: clipped as unclipped without the blocks`, d.pixels < W * H / 200, { ...d });
}

async function run(tier: Tier): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend: BACKEND, fixedDt: 1 / 60 });
  Object.assign(engine.post, { toneMapper: 'none', dither: 0, sharpen: 0, renderScale: 1, bloom: 0, dynamicResolution: false, autoExposure: false, depthOfField: false, taa: false, directOutput: false });
  for (const mist of ['none', 'mist', 'mist with nearFade'] as const) for (const height of [1.5, 0.05]) {
    const label = `${tier}, ${mist === 'none' ? 'no medium' : mist}, camera ${height} m above the floor`;
    const shot = (below: boolean, clipped: boolean, what: Mist = mist) => picture(engine, canvas, below, clipped, height, what);
    const bare = await shot(false, false), again = await shot(false, false), unclipped = await shot(true, false);
    const clippedBare = await shot(false, true), clipped = await shot(true, true);
    const control = diffImages(bare, again, W), hidden = diffImages(bare, unclipped, W);
    const own = diffImages(bare, clippedBare, W), all = diffImages(bare, clipped, W), left = diffImages(clippedBare, clipped, W);
    check(`${label}: the reference repeats`, control.pixels === 0, { ...control });
    check(`${label}: without clip the floor hides the mirror's view`, hidden.pixels > W * H / 4, { ...hidden });
    // Without a medium, the rounding of the tilted projection. With one, its march runs below the picture's size, and a
    // surface that the rays graze is filled from the march's samples a little differently: see the numbers.
    const near = (d: typeof own) => d.maxDiff <= 2 || (mist === 'none' ? d.pixels < W * H / 500 : d.maxDiff <= 24 && d.pixels < W * H / 32);
    check(`${label}: clipped, nothing below: as unclipped`, near(own), { ...own });
    check(`${label}: clipped, with the floor: as unclipped without`, near(all), { ...all });
    check(`${label}: clipped: what stands below changes nothing`, left.maxDiff <= 2 || left.pixels < W * H / 500, { ...left });
    if (mist !== 'none') {
      const without = diffImages(bare, await shot(false, false, 'none'), W);
      check(`${label}: the medium shows`, without.pixels > W * H / 4, { ...without });
    }
  }
  await turning(engine, canvas, tier);
  await leftOut(engine, canvas, tier);
  await lampLit(engine, canvas, tier);
  await readsDepth(engine, canvas, tier);
  if (BACKEND === 'webgpu') await wallMirror(engine, canvas, tier);
  const errors = engine.stats.gpuErrors + engine.stats.lateCompiles;
  check(`${tier}: no GPU errors or late compiles`, errors === 0, { errors });
  engine.destroy();
  canvas.remove();
}

async function main(): Promise<void> {
  harness.stats.backend = BACKEND;
  harness.stats.checks = checks;
  await run('high');
  await run('low');
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
