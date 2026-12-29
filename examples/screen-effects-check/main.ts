// zorzajs/screen-effects' ambient occlusion and screen-space reflections on a GPU: occlusion darkens a corner and
// leaves open ground and direct light alone; a mirror floor shows the box standing on it, and keeps the environment's
// reflection where the screen has nothing. Both at 4x MSAA (tier high) and without (tier low, render scale 0.85), with
// temporal antialiasing, after a resize, and with volumes, glass and decals in the frame.
// node tools/build.ts && node tools/shot.ts --page examples/screen-effects-check/index.html
// With ?cost=1 the page times the effects instead (cost.ts).
import { createEngine, lookAt, type Camera, type Engine, type SceneContent, type SceneOptions, type ScreenPassDesc } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createBackground } from '../../src/render/background.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { probeBoxes } from '../../src/render/probe-boxes.ts';
import { createStereoCamera } from '../../src/scene/controls.ts';
import { ambientOcclusion, screenReflections } from '../../src/screen-effects/index.ts';
import { measureCost } from './cost.ts';
import { check, checks, fail, finishChecks, harness, meanLuma, readCanvas, diffImages } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 320, height = 240;

/** A quad from four corners, counter-clockwise seen from the side it faces. */
const quad = (name: string, material: number, a: number[], b: number[], c: number[], d: number[]) =>
  buildMesh({ name, positions: [...a, ...b, ...c, ...d], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material });

/** A box of five faces (no bottom) on the floor at (x, z). */
function box(name: string, material: number, x: number, z: number, w: number, h: number) {
  const x0 = x - w / 2, x1 = x + w / 2, z0 = z - w / 2, z1 = z + w / 2;
  return [
    quad(`${name} front`, material, [x0, 0, z1], [x1, 0, z1], [x1, h, z1], [x0, h, z1]),
    quad(`${name} back`, material, [x1, 0, z0], [x0, 0, z0], [x0, h, z0], [x1, h, z0]),
    quad(`${name} left`, material, [x0, 0, z0], [x0, 0, z1], [x0, h, z1], [x0, h, z0]),
    quad(`${name} right`, material, [x1, 0, z1], [x1, 0, z0], [x1, h, z0], [x1, h, z1]),
    quad(`${name} top`, material, [x0, h, z1], [x1, h, z1], [x1, h, z0], [x0, h, z0]),
  ];
}

/** A floor and a wall at z = -2 meeting it, with a box standing on the floor. `mirror` makes the floor a mirror. */
function room(mirror: boolean): SceneContent {
  const meshes = [
    quad('floor', 0, [-4, 0, 3], [4, 0, 3], [4, 0, -2], [-4, 0, -2]),
    quad('wall', 1, [-4, 0, -2], [4, 0, -2], [4, 3, -2], [-4, 3, -2]),
    ...box('red', 2, 0, -0.2, 0.9, 1),
  ];
  return {
    materials: [
      { name: 'floor', color: [0.7, 0.7, 0.7], roughness: mirror ? 0.04 : 0.9, metallic: mirror ? 1 : 0 },
      { name: 'wall', color: [0.7, 0.7, 0.7], roughness: 0.9, metallic: 0 },
      { name: 'red', color: [0.9, 0.05, 0.05], roughness: 0.8, metallic: 0 },
    ],
    meshes,
    statics: meshes.map((_, mesh) => ({ mesh })),
  };
}

const sheet = document.createElement('canvas');
sheet.width = 4 * width; sheet.height = 10 * height;
let shown = 0;
function show(px: Uint8ClampedArray, label: string): void {
  if (shown === 0) document.body.prepend(sheet);
  const at = sheet.getContext('2d', { willReadFrequently: true })!, x = (shown % 4) * width, y = Math.floor(shown / 4) * height;
  const opaque = new Uint8ClampedArray(px);
  for (let i = 3; i < opaque.length; i += 4) opaque[i] = 255;
  at.putImageData(new ImageData(opaque, width, height), x, y);
  harness.stats[`pixel ${label}`] = [...px.subarray(px.length / 2, px.length / 2 + 4)].join();
  at.fillStyle = '#fff'; at.fillText(label, x + 4, y + 12);
  shown++;
}

const clean = (engine: Engine): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;

async function makeEngine(tier: 'low' | 'high'): Promise<{ engine: Engine; canvas: HTMLCanvasElement; camera: Camera }> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { directOutput: false, autoExposure: false, dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
  const camera = engine.createCamera({ position: [0, 2.2, 4.2], target: [0, 0.4, -0.5] });
  return { engine, canvas, camera };
}

type Rig = Awaited<ReturnType<typeof makeEngine>>;

async function shoot(rig: Rig, content: SceneContent, options: SceneOptions, frames = 3): Promise<Uint8ClampedArray> {
  const scene = await rig.engine.createScene(content, options);
  let pixels!: Uint8ClampedArray;
  for (let i = 0; i < frames; i++) { rig.engine.frame(scene, rig.camera, i * 16); pixels = readCanvas(rig.canvas); }
  scene.destroy();
  return pixels;
}

/** The pixel a world point falls on, from the camera's matrices after a frame. */
function pixelOf(camera: Camera, p: readonly number[]): [number, number] {
  const m = camera.viewProj, w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  const x = (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w, y = (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w;
  return [Math.round((x * 0.5 + 0.5) * width), Math.round((0.5 - y * 0.5) * height)];
}

const around = (px: Uint8ClampedArray, at: readonly [number, number], r = 3): number => meanLuma(px, width, at[0] - r, at[1] - r, at[0] + r + 1, at[1] + r + 1);
const rgb = (px: Uint8ClampedArray, at: readonly [number, number]): number[] => [...px.subarray((at[1] * width + at[0]) * 4, (at[1] * width + at[0]) * 4 + 3)];

async function occlusion(tier: 'low' | 'high'): Promise<void> {
  const rig = await makeEngine(tier);
  const named = (name: string, pass: boolean, measured: Record<string, number | string | boolean>): void => check(`${tier}: ${name}`, pass, measured);
  const content = room(false);
  const before = rig.engine.stats.targetBytes;
  const plain = await shoot(rig, content, {});
  const passes: ScreenPassDesc[] = ambientOcclusion({ radius: 0.6 });
  const scene = await rig.engine.createScene(content, { screen: passes });
  const run = (): Uint8ClampedArray => {
    let px!: Uint8ClampedArray;
    for (let i = 0; i < 3; i++) { rig.engine.frame(scene, rig.camera, i * 16); px = readCanvas(rig.canvas); }
    return px;
  };
  const occluded = run();
  const bytes = rig.engine.stats.targetBytes;
  show(plain, `${tier} plain`); show(occluded, `${tier} occlusion`);
  const corner = pixelOf(rig.camera, [1.6, 0.02, -1.95]), open = pixelOf(rig.camera, [1.8, 0, 1.2]), wall = pixelOf(rig.camera, [1.8, 1.8, -2]);
  const sky = pixelOf(rig.camera, [3.5, 3.6, -2]);
  const drop = { corner: around(plain, corner) - around(occluded, corner), open: around(plain, open) - around(occluded, open), wall: around(plain, wall) - around(occluded, wall) };
  named('occlusion darkens the corner and leaves open surfaces', drop.corner > 12 && Math.abs(drop.open) < 4 && Math.abs(drop.wall) < 4 && clean(rig.engine), { ...drop, skyDrop: around(plain, sky) - around(occluded, sky), gpuErrors: rig.engine.stats.gpuErrors, lateCompiles: rig.engine.stats.lateCompiles });
  scene.screen!.pass('ambientOcclusion').params.intensity = 0;
  const off = diffImages(plain, run(), width, 2);
  named('intensity 0 leaves the picture', off.pixels < width * height / 500, { pixels: off.pixels, maxDiff: off.maxDiff });
  scene.screen!.pass('ambientOcclusion').params.intensity = 1;
  rig.engine.resize(200, 150, 1);
  rig.engine.frame(scene, rig.camera, 100);
  rig.engine.resize(width, height, 1);
  const again = diffImages(occluded, run(), width, 3);
  named('the same picture after a resize there and back', again.pixels < width * height / 200 && clean(rig.engine), { pixels: again.pixels, maxDiff: again.maxDiff });
  scene.destroy();
  harness.stats[`${tier} occlusion targets`] = { before, bytes, msaa: rig.engine.stats.msaa };

  // Direct light only: nothing to occlude.
  const lit: SceneContent = { ...content, lights: [{ kind: 'directional', direction: [-0.3, -0.8, -0.5], color: [1, 1, 1], intensity: 2 }] };
  const dark: SceneOptions = { ambient: { sky: [0, 0, 0], ground: [0, 0, 0] } };
  const darkShot = async (screen: ScreenPassDesc[] | null): Promise<Uint8ClampedArray> => {
    const s = await rig.engine.createScene(lit, screen === null ? dark : { ...dark, screen });
    s.envIntensity = 0;
    let px!: Uint8ClampedArray;
    for (let i = 0; i < 3; i++) { rig.engine.frame(s, rig.camera, i * 16); px = readCanvas(rig.canvas); }
    s.destroy();
    return px;
  };
  const direct = diffImages(await darkShot(null), await darkShot(ambientOcclusion({ radius: 0.6 })), width, 2);
  named('direct light is never occluded', direct.pixels < width * height / 500 && clean(rig.engine), { pixels: direct.pixels, maxDiff: direct.maxDiff });

  const half = await shoot(rig, content, { screen: ambientOcclusion({ radius: 0.6, resolution: 0.5 }) });
  show(half, `${tier} half resolution`);
  const halfDrop = around(plain, corner) - around(half, corner);
  named('half resolution darkens the corner too', halfDrop > 10 && Math.abs(around(plain, open) - around(half, open)) < 4 && clean(rig.engine), { corner: halfDrop });
  rig.engine.destroy(); rig.canvas.remove();
}

async function reflections(tier: 'low' | 'high'): Promise<void> {
  const rig = await makeEngine(tier);
  const named = (name: string, pass: boolean, measured: Record<string, number | string | boolean>): void => check(`${tier}: ${name}`, pass, measured);
  const content = room(true);
  const plain = await shoot(rig, content, {});
  const scene = await rig.engine.createScene(content, { screen: screenReflections() });
  const run = (): Uint8ClampedArray => {
    let px!: Uint8ClampedArray;
    for (let i = 0; i < 3; i++) { rig.engine.frame(scene, rig.camera, i * 16); px = readCanvas(rig.canvas); }
    return px;
  };
  const reflected = run();
  show(plain, `${tier} mirror plain`); show(reflected, `${tier} mirror reflections`);
  // The box's front face (z = 0.25) is mirrored below the floor: the ray to its image crosses the floor in front of it.
  const inFront = pixelOf(rig.camera, [0, 0, 0.65]), side = pixelOf(rig.camera, [-2.6, 0, 1.4]);
  const seen = rgb(reflected, inFront), was = rgb(plain, inFront);
  named('the floor shows the red box in front of it', seen[0] - seen[1] > was[0] - was[1] + 40 && clean(rig.engine), { seen: seen.join(), was: was.join(), gpuErrors: rig.engine.stats.gpuErrors, lateCompiles: rig.engine.stats.lateCompiles });
  const miss = rgb(reflected, side), missed = rgb(plain, side);
  named('a miss keeps the environment', Math.max(...miss.map((v, i) => Math.abs(v - missed[i]))) <= 2, { seen: miss.join(), was: missed.join() });
  scene.screen!.pass('screenReflections').params.maxRoughness = 0.02;
  const rough = diffImages(plain, run(), width, 2);
  named('above maxRoughness nothing reflects', rough.pixels < width * height / 500, { pixels: rough.pixels, maxDiff: rough.maxDiff });
  scene.destroy();

  // Orthographic, its near plane further than a metre: clip w is 1 there, whatever the near distance.
  const flat = { ...rig, camera: rig.engine.createCamera({ projection: 'orthographic', height: 4.4, near: 2, far: 20, position: [0, 2.2, 4.2], target: [0, 0.4, -0.5] }) };
  const unlit = await shoot(flat, content, {});
  const straight = await shoot(flat, content, { screen: screenReflections() });
  show(straight, `${tier} orthographic`);
  const spot = pixelOf(flat.camera, [0, 0, 0.55]);
  const here = rgb(straight, spot), there = rgb(unlit, spot);
  named('under an orthographic camera the floor shows the box too', here[0] - here[1] > there[0] - there[1] + 40 && clean(rig.engine), { seen: here.join(), was: there.join() });

  const both = await shoot(rig, content, { screen: [...ambientOcclusion({ radius: 0.6 }), ...screenReflections({ resolution: 1 })] });
  show(both, `${tier} both`);
  const b = rgb(both, inFront);
  named('both effects together', b[0] - b[1] > was[0] - was[1] + 40 && clean(rig.engine), { seen: b.join() });
  rig.engine.post.taa = true;
  if (rig.engine.caps.taa) {
    const temporal = await shoot(rig, content, { screen: [...ambientOcclusion({ radius: 0.6 }), ...screenReflections()] }, 12);
    show(temporal, `${tier} both with TAA`);
    const t = rgb(temporal, inFront);
    named('with temporal antialiasing', t[0] - t[1] > was[0] - was[1] + 30 && clean(rig.engine), { seen: t.join(), gpuErrors: rig.engine.stats.gpuErrors });
  }
  rig.engine.destroy(); rig.canvas.remove();
}

/** SurfaceHookIn.screenReflection on the mirror floor: 0 the picture without the effect, 1 today's, 0.5 half way in light. */
async function share(tier: 'low' | 'high'): Promise<void> {
  const rig = await makeEngine(tier);
  Object.assign(rig.engine.post, { toneMapper: 'none' });
  const hook = { name: 'share', params: { share: 'f32' as const }, wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.screenReflection = s.params.share; return o; }' };
  const base = room(true);
  const floor = (value: number | null): SceneContent => value === null ? base
    : { ...base, materials: base.materials!.map((m, i) => i === 0 ? { ...m, hook: 'share', hookParams: { share: value } } : m) };
  const shot = (value: number | null, effect: boolean): Promise<Uint8ClampedArray> => shoot(rig, floor(value),
    { ...(value === null ? {} : { hooks: [hook] }), ...(effect ? { screen: screenReflections() } : {}) });
  const off = await shot(0, false), today = await shot(null, true), none = await shot(0, true), half = await shot(0.5, true), whole = await shot(1, true);
  show(none, `${tier} share 0`); show(half, `${tier} share 0.5`); show(whole, `${tier} share 1`);
  const nothing = diffImages(off, none, width, 0), all = diffImages(today, whole, width, 1), effect = diffImages(off, whole, width, 8);
  check(`${tier}: share 0 is the picture without the effect, to the bit`, nothing.pixels === 0 && clean(rig.engine), { pixels: nothing.pixels, maxDiff: nothing.maxDiff });
  check(`${tier}: share 1 is the effect as without the field`, all.pixels === 0 && effect.pixels > 500 && clean(rig.engine), { pixels: all.pixels, maxDiff: all.maxDiff, reflected: effect.pixels });
  // In linear light, where the composite adds: 8-bit sRGB decoded, over the pixels the effect changes.
  const linear = (v: number): number => v <= 10.31 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4;
  let moved = 0, off_ = 0;
  for (let i = 0; i < off.length; i += 4) for (let c = 0; c < 3; c++) {
    const a = linear(off[i + c]), b = linear(whole[i + c]);
    if (Math.abs(b - a) < 0.05) continue;
    moved++;
    off_ += Math.abs((linear(half[i + c]) - a) / (b - a) - 0.5);
  }
  check(`${tier}: share 0.5 is half of the difference`, moved > 500 && off_ / moved < 0.05 && clean(rig.engine), { channels: moved, meanError: off_ / Math.max(1, moved) });
  rig.engine.destroy(); rig.canvas.remove();
}

/**
 * Rough things before the polished floor under a bright panel, seen low: no pixel that shows none of the floor may
 * change when reflections are turned on, whatever their resolution. `harness.stats` counts the changed ones.
 */
async function roughThings(tier: 'low' | 'high'): Promise<void> {
  const rig = await makeEngine(tier);
  lookAt(rig.camera, 0, 1.1, 4.2, 0, 0.6, -0.5);
  const base = room(true);
  const meshes = [
    ...base.meshes,
    quad('lamp', 3, [-3, 0.1, -1.95], [3, 0.1, -1.95], [3, 1.1, -1.95], [-3, 1.1, -1.95]),
    ...box('left', 1, -1.3, 0.5, 0.5, 0.7), ...box('right', 1, 1.25, 0.9, 0.35, 0.45),
    // A thin bar over the floor, as a cable or a lamp frame is.
    quad('bar', 2, [-2.2, 0.62, 1.2], [2.2, 0.7, 1.2], [2.2, 0.72, 1.2], [-2.2, 0.64, 1.2]),
  ];
  const content = (floor: object | null): SceneContent => ({
    materials: [floor ?? base.materials![0], base.materials![1], base.materials![2], { name: 'lamp', color: [0, 0, 0], emissive: [4, 3.5, 3], roughness: 1 }] as SceneContent['materials'],
    meshes, statics: meshes.map((_, mesh) => ({ mesh })),
    lights: [{ kind: 'directional', direction: [0.2, -0.6, -0.8], color: [1, 1, 1], intensity: 3 }],
  });
  const plain = await shoot(rig, content(null), {});
  // The floor painted over: a pixel it leaves unchanged shows none of the floor.
  const painted = await shoot(rig, content({ name: 'floor', color: [1, 0, 1], unlit: true }), {});
  for (const resolution of [0.5, 1] as const) {
    const on = await shoot(rig, content(null), { screen: screenReflections({ resolution }) });
    show(on, `${tier} rough things ${resolution}`);
    let outside = 0, changed = 0, worst = 0, floor = 0;
    for (let i = 0; i < plain.length; i += 4) {
      const d = Math.max(Math.abs(on[i] - plain[i]), Math.abs(on[i + 1] - plain[i + 1]), Math.abs(on[i + 2] - plain[i + 2]));
      if (plain[i] !== painted[i] || plain[i + 1] !== painted[i + 1] || plain[i + 2] !== painted[i + 2]) { if (d > 8) floor++; continue; }
      outside++;
      if (d > 2) { changed++; worst = Math.max(worst, d); }
    }
    check(`${tier}: resolution ${resolution}, nothing off the floor changes`, changed === 0 && floor > 1000 && clean(rig.engine), { changed, worst, outside, floorReflects: floor });
  }
  rig.engine.destroy(); rig.canvas.remove();
}

/** A dark slab before a bright wall: with occlusion at 4x MSAA its edge stays a blend of the two. */
async function edges(): Promise<void> {
  const rig = await makeEngine('high');
  const meshes = [
    quad('wall', 0, [-4, -1, -1], [4, -1, -1], [4, 4, -1], [-4, 4, -1]),
    quad('slab', 1, [-0.9, 0, 0], [0.5, 0.4, 0], [0.3, 1.6, 0], [-1.1, 1.2, 0]),
  ];
  const content: SceneContent = {
    materials: [{ name: 'bright', color: [0.9, 0.9, 0.9], roughness: 1 }, { name: 'dark', color: [0.02, 0.02, 0.02], roughness: 1 }],
    meshes, statics: meshes.map((_, mesh) => ({ mesh })),
  };
  const plain = await shoot(rig, content, {});
  const occluded = await shoot(rig, content, { screen: ambientOcclusion({ radius: 0.3, intensity: 2 }) });
  show(plain, 'edge plain'); show(occluded, 'edge occlusion');
  // A pixel of the plain picture between the two colours stays between them, not darkened past them.
  const [ax, ay] = pixelOf(rig.camera, [-0.2, 1.4, 0]);
  let partial = 0, worst = 0;
  const dark = around(occluded, pixelOf(rig.camera, [-0.3, 0.8, 0]));
  for (let y = ay - 12; y <= ay + 12; y++) for (let x = ax - 12; x <= ax + 12; x++) {
    const i = (y * width + x) * 4;
    if (plain[i] > 60 && plain[i] < 180) { partial++; worst = Math.max(worst, dark - occluded[i]); }
  }
  check('high: a silhouette keeps its antialiasing under occlusion', partial > 4 && worst <= 2 && clean(rig.engine), { partial, belowDark: worst, dark });
  rig.engine.destroy(); rig.canvas.remove();
}

/** The mirror room with everything else a frame can hold around it; `mirrored` turns the box inside out in x. */
function crowded(mirrored: boolean): SceneContent {
  const base = room(true);
  const meshes = [
    ...base.meshes,
    ...box('glass', 3, -1.5, 0.2, 0.6, 0.8),
    quad('pane', 4, [1.1, 0, 0.6], [1.9, 0, 0.6], [1.9, 0.8, 0.6], [1.1, 0.8, 0.6]),
    quad('cut', 5, [-2.6, 0, -0.6], [-1.9, 0, -0.6], [-1.9, 0.9, -0.6], [-2.6, 0.9, -0.6]),
    quad('monitor', 6, [-2.6, 1.6, -1.98], [-1.2, 1.6, -1.98], [-1.2, 2.65, -1.98], [-2.6, 2.65, -1.98]),
  ];
  // The box's five faces (meshes 2 to 6) are symmetric in x, so mirrored they draw the same picture.
  return {
    materials: [
      ...base.materials!,
      { name: 'clear glass', color: [1, 1, 1], roughness: 0.05, metallic: 0, glass: { transmission: 1, thickness: 0.3 } },
      { name: 'pane', color: [0.1, 0.4, 0.9], alpha: 0.4, alphaMode: 'blend' },
      { name: 'cut', color: [0.2, 0.8, 0.2], alpha: 0.6, alphaMode: 'mask', alphaCutoff: 0.5, alphaToCoverage: true },
      { name: 'monitor', unlit: true, colorTexture: 0 },
    ],
    textures: [{ name: 'view', usage: 'color', target: { width: 128, height: 96 } }],
    meshes,
    statics: meshes.map((m, mesh) => ({ mesh, scale: mirrored && mesh >= 2 && mesh <= 6 ? [-1, 1, 1] : 1, visibility: m.name === 'monitor' ? 2 : 1 })),
  };
}

const CROWD: SceneOptions = {
  lines: true,
  // Probe boxes give the indirect light of what they hold, and what stands past 5 m fades out by dither.
  irradianceGrid: probeBoxes({ maxBoxes: 1, maxProbes: 8, boxes: [
    { id: 'room', position: [0, 1, 0], size: [9, 3, 6], probes: [2, 2, 2], fade: 0.2, irradiance: new Float32Array(8 * 18).map((_, i) => i % 3 === 2 ? 0.5 : 0.3) },
  ] }),
  cutoff: { distance: { showWithin: 5, hideBeyond: 7.5 }, fade: true },
  fog: { color: [0.3, 0.3, 0.35], density: 0.04 },
  particles: [{ name: 'motes', capacity: 100, life: 4, rate: 200, size: 0.1, speed: 0.4, spread: 2, color: [1, 0.5, 0.1, 0.5], blend: 'premultiplied' }],
  volumes: [{ position: [2.4, 0.6, -0.6], halfSize: [0.5, 0.5, 0.5], size: { width: 8, height: 8, depth: 8 }, medium: { scattering: [0.9, 0.9, 0.9], extinction: 1.2 } }],
};

async function everything(tier: 'low' | 'high'): Promise<void> {
  const rig = await makeEngine(tier);
  const named = (name: string, pass: boolean, measured: Record<string, number | string | boolean>): void => check(`${tier}: ${name}`, pass, measured);
  const effects = (textureViews = false): ScreenPassDesc[] => [...ambientOcclusion({ radius: 0.6, textureViews }), ...screenReflections({ textureViews })];
  const problems = (): Record<string, number> => ({ gpuErrors: rig.engine.stats.gpuErrors, lateCompiles: rig.engine.stats.lateCompiles });
  const open = async (mirrored: boolean, screen: ScreenPassDesc[] | undefined, up = false) => {
    const scene = await rig.engine.createScene(crowded(mirrored), screen === undefined ? CROWD : { ...CROWD, screen });
    await createBackground(scene, { sky: { width: 16, height: 8, data: new Uint8Array(16 * 8 * 4).map((_, i) => [60, 90, 200, 255][i % 4]) } });
    scene.createLines({ kind: 'segments', color: [1, 1, 0.2, 1], size: 3, positions: [-1, 1.4, 0, 1, 1.4, 0] });
    scene.addEmitter('motes', { position: [1.4, 0.6, -0.8] });
    // A decal moves the scene to another frame set after it loaded: its pipelines write the extra targets too.
    const decals = await createDecals(scene, { materials: [{ name: 'mark', color: [1, 0.35, 0, 1], roughness: 0.95, metallic: 0 }], textureSize: 4 });
    decals.add({ material: 'mark', position: [0.7, 0, 1.4], normal: [0, 1, 0], size: [0.6, 0.6, 0.3] });
    const upscaler = up ? await createUpscaler(scene) : null;
    let time = 0;
    const run = (frames = 4): Uint8ClampedArray => {
      let px!: Uint8ClampedArray;
      for (let i = 0; i < frames; i++) { rig.engine.frame(scene, rig.camera, time += 16); px = readCanvas(rig.canvas); }
      return px;
    };
    return { scene, run, upscaler };
  };

  const base = rig.engine.stats.targetBytes;
  const plain = await open(false, undefined);
  const without = plain.run();
  plain.scene.destroy();
  const released = rig.engine.stats.targetBytes;
  const full = await open(false, effects());
  const withAll = full.run();
  const bytes = rig.engine.stats.targetBytes;
  show(without, `${tier} crowd`); show(withAll, `${tier} crowd with both`);
  // The foot of the wall: the wall is rough, so only occlusion changes it, but the mirror floor beside it also takes the
  // wall's reflection, which the probe boxes make brighter than the environment's. What occlusion darkens there is
  // therefore counted from the picture with reflections alone, not from the one without effects.
  const corner = pixelOf(rig.camera, [1.6, 0.05, -2]), sky = pixelOf(rig.camera, [3.2, 3.4, -2]);
  const skyMoved = Math.max(...rgb(withAll, sky).map((v, i) => Math.abs(v - rgb(without, sky)[i])));
  harness.stats[`${tier} sky`] = `${rgb(without, sky).join()} / ${rgb(withAll, sky).join()}`;
  const mirrorOnly = await open(false, screenReflections());
  const lit = around(mirrorOnly.run(), corner);
  mirrorOnly.scene.destroy();
  harness.stats[`${tier} corner`] = { without: around(without, corner), reflections: lit, both: around(withAll, corner) };
  named('with glass, blending, coverage, lines, particles, a volume and a background', skyMoved <= 1 && lit - around(withAll, corner) > 8
    && diffImages(without, withAll, width, 2).pixels > 200 && clean(rig.engine), { skyMoved, corner: lit - around(withAll, corner), ...problems() });
  // The mark is rough: the mirror floor under it reflects nothing there, with the effects as without them.
  const mark = pixelOf(rig.camera, [0.7, 0, 1.4]), painted = rgb(withAll, mark), drawn = rgb(without, mark);
  named('a decal made after load draws under the effects', painted[0] - painted[2] > 60 && Math.max(...painted.map((v, i) => Math.abs(v - drawn[i]))) <= 6 && clean(rig.engine), { painted: painted.join(), drawn: drawn.join(), ...problems() });
  full.scene.destroy();
  named('the targets go with their scene', rig.engine.stats.targetBytes <= released + (released - base) && bytes > released, { base, released, bytes, after: rig.engine.stats.targetBytes });
  harness.stats[`${tier} crowd targets`] = { plain: released, both: bytes };

  const mirrored = await open(true, effects());
  const inside = mirrored.run();
  // The particles move with the time since their scene was made, which both runs step alike.
  const same = diffImages(withAll, inside, width, 6);
  named('a mirrored instance draws as the plain one does', same.pixels < width * height / 200 && clean(rig.engine), { pixels: same.pixels, maxDiff: same.maxDiff });
  mirrored.scene.destroy();

  // A camera cut: no history, so the frame after it is the new view's, the same as a scene that started there.
  rig.engine.post.taa = false;
  const cut = await open(false, effects());
  lookAt(rig.camera, 3, 1, 4.2, 0, 0.4, -0.5);
  cut.run();
  lookAt(rig.camera, 0, 2.2, 4.2, 0, 0.4, -0.5);
  rig.engine.cut();
  const after = cut.run(1);
  const corners = lit - around(after, corner);
  named('the first frame after a camera cut is complete', corners > 8 && clean(rig.engine), { corner: corners });
  cut.scene.destroy();

  // A view list: two canvas views side by side, and one into a texture that opted in or not.
  const views = async (textureViews: boolean): Promise<Uint8ClampedArray> => {
    const s = await open(false, effects(textureViews));
    const viewer = rig.engine.createCamera({ position: [0, 2.2, 4.2], target: [0, 0.4, -0.5] });
    const stereo = createStereoCamera({ eyeDistance: 0.05 });
    stereo.update(rig.camera, width / 2 / height);
    const list = await rig.engine.prepareViews(s.scene, [
      { camera: viewer, destination: 0, mask: 1 },
      ...stereo.sideBySide(width, height).map((v) => ({ ...v, mask: 3 })),
    ]);
    let px!: Uint8ClampedArray;
    for (let i = 0; i < 4; i++) { rig.engine.frameViews(s.scene, list, 1000 + i * 16); px = readCanvas(rig.canvas); }
    s.scene.destroy();
    return px;
  };
  const opted = await views(true), not = await views(false);
  show(opted, `${tier} view list`);
  const changed = diffImages(opted, not, width, 2);
  named('view lists draw it, into textures only when opted in', changed.pixels > 5 && changed.pixels < width * height / 8 && clean(rig.engine), { pixels: changed.pixels, ...problems() });

  const scaled = await open(false, effects(), true);
  rig.engine.post.renderScale = 0.67;
  const up = scaled.run(16);
  show(up, `${tier} upscaled`);
  const upCorner = lit - around(up, corner);
  // Tier high draws with multisampling, which the upscaler names as its reason to stay out; tier low has none.
  const expected = rig.engine.stats.msaa > 1 ? !scaled.upscaler!.active : scaled.upscaler!.active;
  named('under the upscaler below full scale', expected && upCorner > 8 && upCorner < 40 && clean(rig.engine), { active: scaled.upscaler!.active, reason: scaled.upscaler!.reason, corner: upCorner, ...problems() });
  scaled.scene.destroy();
  rig.engine.destroy(); rig.canvas.remove();
}

/**
 * A view into a texture, shown on the wall, on a tier that keeps no readable depth for it, with no volume in the scene:
 * what each effect does there follows its `textureViews`, and the browser refuses nothing.
 */
async function monitors(): Promise<void> {
  const rig = await makeEngine('low');
  const base = room(true);
  const meshes = [...base.meshes, quad('monitor', 3, [-2.6, 1.6, -1.98], [-1.2, 1.6, -1.98], [-1.2, 2.65, -1.98], [-2.6, 2.65, -1.98])];
  const content: SceneContent = {
    materials: [...base.materials!, { name: 'monitor', unlit: true, colorTexture: 0 }],
    textures: [{ name: 'view', usage: 'color', target: { width: 128, height: 96 } }],
    meshes,
    statics: meshes.map((m, mesh) => ({ mesh, visibility: m.name === 'monitor' ? 2 : 1 })),
  };
  const shoot = async (occlusion: boolean, reflections: boolean): Promise<Uint8ClampedArray> => {
    const scene = await rig.engine.createScene(content, { screen: [...ambientOcclusion({ radius: 0.6, textureViews: occlusion }), ...screenReflections({ textureViews: reflections })] });
    const viewer = rig.engine.createCamera({ position: [0, 2.2, 4.2], target: [0, 0.4, -0.5] });
    const list = await rig.engine.prepareViews(scene, [{ camera: viewer, destination: 0, mask: 1 }, { camera: rig.camera, mask: 3 }]);
    let px!: Uint8ClampedArray;
    for (let i = 0; i < 4; i++) { rig.engine.frameViews(scene, list, 5000 + i * 16); px = readCanvas(rig.canvas); }
    list.release();
    scene.destroy();
    return px;
  };
  const neither = await shoot(false, false), occluded = await shoot(true, false), reflected = await shoot(false, true);
  show(neither, 'monitor neither'); show(reflected, 'monitor reflections');
  const screen = pixelOf(rig.camera, [-1.9, 2.125, -1.98]);
  const area = (px: Uint8ClampedArray): number => around(px, screen, 14);
  const more = diffImages(neither, reflected, width, 4), less = diffImages(neither, occluded, width, 2);
  check('low: a view without a volume runs what asked for it, with nothing refused', area(neither) > 5 && more.pixels > 20 && less.pixels > 0 && clean(rig.engine),
    { screen: area(neither), reflected: more.pixels, occluded: less.pixels, gpuErrors: rig.engine.stats.gpuErrors, lateCompiles: rig.engine.stats.lateCompiles });
  rig.engine.destroy(); rig.canvas.remove();
}

/** The mirror room with a tall wall in the middle of it and rows of boxes behind, most of them hidden from the front. */
function hall(): SceneContent {
  const base = room(true);
  // One mesh instanced many times: a front, both sides and a top.
  const h = 0.15, face = (a: number[], b: number[], c: number[], d: number[]): number[] => [...a, ...b, ...c, ...d];
  const positions = [
    ...face([-h, 0, h], [h, 0, h], [h, 2 * h, h], [-h, 2 * h, h]), ...face([-h, 0, -h], [-h, 0, h], [-h, 2 * h, h], [-h, 2 * h, -h]),
    ...face([h, 0, h], [h, 0, -h], [h, 2 * h, -h], [h, 2 * h, h]), ...face([-h, 2 * h, h], [h, 2 * h, h], [h, 2 * h, -h], [-h, 2 * h, -h]),
  ];
  const crate = buildMesh({
    name: 'crate', material: 2, positions, uvs: Array.from({ length: 4 }, () => [0, 1, 1, 1, 1, 0, 0, 0]).flat(),
    indices: Array.from({ length: 4 }, (_, k) => [0, 1, 2, 0, 2, 3].map((i) => i + 4 * k)).flat(),
  });
  const meshes = [...base.meshes, quad('screen wall', 1, [-1.6, 0, 0.9], [1.6, 0, 0.9], [1.6, 1.6, 0.9], [-1.6, 1.6, 0.9]), crate];
  return {
    ...base, meshes,
    statics: [
      ...meshes.slice(0, -1).map((_, mesh) => ({ mesh })),
      ...Array.from({ length: 120 }, (_, i) => ({ mesh: meshes.length - 1, position: [(i % 12) * 0.42 - 2.3, ((i / 60) | 0) * 0.4, -1.6 + ((i / 12) % 5 | 0) * 0.45] as [number, number, number] })),
    ],
  };
}

/** Occlusion culling under the effects: the same pictures as without it while the camera walks round the wall. */
async function culled(tier: 'low' | 'high'): Promise<void> {
  const rig = await makeEngine(tier);
  const screen = (): ScreenPassDesc[] => [...ambientOcclusion({ radius: 0.6 }), ...screenReflections()];
  const off = await rig.engine.createScene(hall(), { screen: screen() });
  const on = await rig.engine.createScene(hall(), { screen: screen() });
  const culling = await createOcclusionCulling(on, { counters: true });
  let time = 0, worst = 0, pixels = 0, hidden = 0;
  const draw = async (scene: typeof on): Promise<Uint8ClampedArray> => {
    rig.engine.frame(scene, rig.camera, time += 16);
    const px = readCanvas(rig.canvas);
    // The counters come back from the GPU between frames.
    await new Promise((done) => setTimeout(done, 20));
    return px;
  };
  for (let i = 0; i < 24; i++) {
    // In front of the wall, round its side, and above it: what was hidden comes into view from one frame to the next.
    const a = i < 8 ? 0 : Math.min(1, (i - 8) / 10) * 1.2, up = i < 18 ? 1 : 1 + (i - 17) * 0.35;
    lookAt(rig.camera, Math.sin(a) * 4.6, up, Math.cos(a) * 4.6, 0, 0.4, -0.5);
    const plain = await draw(off), sparse = await draw(on);
    const diff = diffImages(plain, sparse, width, 1);
    pixels = Math.max(pixels, diff.pixels);
    worst = Math.max(worst, diff.maxDiff);
    hidden = Math.max(hidden, culling.stats.hidden);
    if (i === 7) { show(plain, `${tier} hall`); show(sparse, `${tier} hall culled`); }
  }
  check(`${tier}: occlusion culling under the effects leaves the picture as it is`, pixels === 0 && hidden > 20 && culling.stats.active && clean(rig.engine),
    { pixels, maxDiff: worst, hidden, candidates: culling.stats.candidates, gpuErrors: rig.engine.stats.gpuErrors, lateCompiles: rig.engine.stats.lateCompiles });
  off.destroy();
  on.destroy();
  rig.engine.destroy(); rig.canvas.remove();
}

async function main(): Promise<void> {
  if (new URLSearchParams(location.search).has('cost')) {
    const cost = await measureCost(hall());
    harness.stats.cost = cost;
    check('every variant was timed', Object.values(cost).every((v) => (v as { gpuMs: number | null }).gpuMs !== null), {});
  } else if (backend === 'webgl2') {
    const rig = await makeEngine('high');
    await rig.engine.createScene(room(false), { screen: ambientOcclusion() }).then(() => check('refused on WebGL 2', false, {}),
      (e: unknown) => check('refused on WebGL 2', /not drawn on WebGL 2/.test(String(e)), { error: String(e) }));
    const skipped = await shoot(rig, room(false), { screen: ambientOcclusion({ compat: 'skip' }) });
    check('compat skip draws without it on WebGL 2', around(skipped, [160, 200]) > 20 && clean(rig.engine), {});
    // A hook's share of the screen reflection compiles in the driver and changes nothing here.
    const base = room(false);
    const shared = await shoot(rig, { ...base, materials: base.materials!.map((m, i) => i === 0 ? { ...m, hook: 'share' } : m) },
      { hooks: [{ name: 'share', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.screenReflection = s.uv.x; return o; }' }] });
    const drawn = diffImages(skipped, shared, width, 1);
    check('a hook with screenReflection draws as without it on WebGL 2', drawn.pixels === 0 && clean(rig.engine), { pixels: drawn.pixels, maxDiff: drawn.maxDiff });
    rig.engine.destroy();
  } else {
    for (const tier of ['high', 'low'] as const) { await occlusion(tier); await reflections(tier); await share(tier); await roughThings(tier); }
    await edges();
    await monitors();
    for (const tier of ['high', 'low'] as const) await everything(tier);
    for (const tier of ['high', 'low'] as const) await culled(tier);
  }
  harness.stats.checks = checks.map((c) => `${c.pass ? 'ok ' : 'FAIL '}${c.name} ${JSON.stringify(c.measured)}`);
  // ?sheet=1: the pictures as a PNG, for a person to look at.
  if (new URLSearchParams(location.search).has('sheet')) harness.stats.sheet = sheet.toDataURL('image/png');
  finishChecks();
}

// The checks run in their own tasks; the runner wants the frame counter to advance meanwhile.
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);
main().catch((e: unknown) => fail(String(e instanceof Error ? e.stack : e)));
