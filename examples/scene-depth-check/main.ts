// sceneDepthAt in a blended material's hook, on both backends: a sheet in front of two walls and of empty background
// outputs how far behind it the opaque scene lies. Held against the same sheet drawn with those values as constants,
// for a static placed at load, one added by an edit and a spawned instance, on every tier, at a smaller render scale,
// with a temporal view, and with a hook that samples nothing else. Also seen by a camera view into a texture, under
// zorzajs/occlusion, beside zorzajs/decals, under an irradiance grid, in a clipped view, over a pool (zorzajs/water) and by a reflection capture. A frame that draws no such sheet keeps the main pass whole.
// Refusals by name; nothing compiles inside a frame.
//   node tools/build.ts && node tools/shot.ts --page examples/scene-depth-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createCubeCapture } from '../../src/render/cube-capture.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { createWaters } from '../../src/water/index.ts';
import { createEngine, lookAt, type Engine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 480, H = 160, FRAMES = 8;

// The sheet is at z = 0.5; its emissive is the depth along z to what lies behind it, at most 1: along z, so that the
// capture's perspective cameras give the same as the orthographic ones.
const HOOKS: HookDesc[] = [{
  name: 'gap',
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  let p = sceneProject(s.world);
  let wall = sceneWorldAt(p.xy / p.w, sceneDepthAt(p.xy / p.w));
  o.emissive = vec3f(clamp(abs(wall.z - s.world.z), 0.0, 1.0) * 0.8);
  o.base = vec3f(0.0);
  return o;
}`,
}, {
  name: 'drop',
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var o = s;
  let p = sceneProject(s.world);
  let below = sceneWorldAt(p.xy / p.w, sceneDepthAt(p.xy / p.w));
  o.emissive = vec3f(clamp(length(below - s.world), 0.0, 1.0) * 0.8);
  o.base = vec3f(0.0);
  return o;
}`,
}];
const GAP: MaterialDesc = { name: 'gap', hook: 'gap', alphaMode: 'blend' };
const flat = (name: string, v: number): MaterialDesc => ({ name, color: [0, 0, 0], emissive: [v, v, v], alphaMode: 'blend' });

const quad = (name: string, x: number, half: number, z: number, material: number) => buildMesh({
  name, material, positions: [x - half, -1, z, x + half, -1, z, x + half, 1, z, x - half, 1, z], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  indices: [0, 1, 2, 0, 2, 3],
});

type Way = 'static' | 'edit' | 'spawn' | 'constant';

async function shot(engine: Engine, canvas: HTMLCanvasElement, way: Way, temporal: boolean, clock: { now: number; errors: number }): Promise<Uint8ClampedArray> {
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  // The walls stand 0.25 and 0.75 behind the sheet, over the left and the middle third; the right third is open.
  const meshes = [quad('near', -2, 1, 0.25, 0), quad('far', 0, 1, -0.25, 0),
    ...(way === 'constant' ? [quad('a', -2, 1, 0.5, 2), quad('b', 0, 1, 0.5, 3), quad('c', 2, 1, 0.5, 4)] : [quad('sheet', 0, 3, 0.5, way === 'edit' ? 0 : 1)])];
  const sheets = meshes.slice(2).map((_, i) => ({ mesh: 2 + i, ...still }));
  const scene = await engine.createScene({
    meshes, textures: [],
    materials: [{ name: 'wall', color: [0.1, 0.2, 0.4], emissive: [0.02, 0.05, 0.1], roughness: 1 }, ...(way === 'edit' ? [] : [GAP]),
      ...(way === 'constant' ? [flat('a', 0.2), flat('b', 0.6), flat('c', 0.8)] : [])],
    statics: [{ mesh: 0, ...still }, { mesh: 1, ...still }, ...(way === 'static' || way === 'constant' ? sheets : [])],
    lights: [],
  } as unknown as SceneContent, { hooks: HOOKS, editable: true });
  const views = temporal ? await engine.prepareViews(scene, [{ camera, temporalScale: 1 }]) : null;
  const draw = (): void => {
    const t = clock.now += 1000 / 60;
    if (views === null) engine.frame(scene, camera, t); else engine.frameViews(scene, views, t);
    clock.errors += engine.stats.gpuErrors;
  };
  draw();
  if (way === 'spawn') scene.add('sheet');
  if (way === 'edit') {
    const edit = scene.edit();
    const first = edit.addMaterials([GAP]);
    edit.addStatics(sheets.map((p) => ({ ...p, materials: [first] })));
    const done = edit.commit();
    let published = false;
    void done.then(() => { published = true; }, () => { published = true; });
    for (let k = 0; k < 240 && !published; k++) { draw(); await new Promise((r) => setTimeout(r, 0)); }
    await done;
  }
  for (let i = 0; i < (temporal ? 48 : FRAMES); i++) draw();
  const pixels = readCanvas(canvas);
  views?.release();
  scene.destroy();
  return pixels;
}

const walls = () => [quad('near', -2, 1, 0.25, 0), quad('far', 0, 1, -0.25, 0)];
const WALL: MaterialDesc = { name: 'wall', color: [0.1, 0.2, 0.4], emissive: [0.02, 0.05, 0.1], roughness: 1 };
const still = { position: [0, 0, 0] as [number, number, number] };

/** The walls and the sheet, or its constants, or neither sheet. */
const sheetScene = (way: 'static' | 'constant' | 'bare') => ({
  meshes: [...walls(), ...(way === 'constant' ? [quad('a', -2, 1, 0.5, 2), quad('b', 0, 1, 0.5, 3), quad('c', 2, 1, 0.5, 4)] : way === 'static' ? [quad('sheet', 0, 3, 0.5, 1)] : [])],
  materials: [WALL, GAP, flat('a', 0.2), flat('b', 0.6), flat('c', 0.8)],
});

/** What a camera view into a texture shows of the sheet, put on a panel in front of the canvas camera. */
async function throughView(engine: Engine, canvas: HTMLCanvasElement, way: 'static' | 'constant', clock: { now: number; errors: number }): Promise<Uint8ClampedArray> {
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const { meshes, materials } = sheetScene(way);
  const scene = await engine.createScene({
    meshes: [...meshes, buildMesh({ name: 'screen', material: materials.length, positions: [-3, -1, 0, 3, -1, 0, 3, 1, 0, -3, 1, 0],
      normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] })],
    textures: [{ name: 'map', usage: 'emissive', target: { width: W, height: H } }],
    materials: [...materials, { name: 'screen', color: [0, 0, 0], emissive: [1, 1, 1], emissiveTexture: 0 }],
    statics: [...meshes.map((_, i) => ({ mesh: i, ...still, visibility: 1 })), { mesh: meshes.length, ...still, visibility: 2 }],
    lights: [],
  } as unknown as SceneContent, { hooks: HOOKS });
  const views = await engine.prepareViews(scene, [{ camera, destination: 0, mask: 1 }, { camera, mask: 2 }]);
  for (let i = 0; i < FRAMES; i++) { engine.frameViews(scene, views, clock.now += 1000 / 60); clock.errors += engine.stats.gpuErrors; }
  const pixels = readCanvas(canvas);
  views.release();
  scene.destroy();
  return pixels;
}

/** The canvas picture with occlusion culling attached to the scene. */
async function culled(engine: Engine, canvas: HTMLCanvasElement, way: 'static' | 'constant', clock: { now: number; errors: number }): Promise<Uint8ClampedArray> {
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const { meshes, materials } = sheetScene(way);
  const scene = await engine.createScene({ meshes, textures: [], materials, statics: meshes.map((_, i) => ({ mesh: i, ...still })), lights: [] } as unknown as SceneContent, { hooks: HOOKS });
  await createOcclusionCulling(scene);
  for (let i = 0; i < FRAMES * 3; i++) { engine.frame(scene, camera, clock.now += 1000 / 60); clock.errors += engine.stats.gpuErrors; await new Promise((r) => setTimeout(r, 0)); }
  // Read in the task that drew: the canvas keeps no picture past it.
  engine.frame(scene, camera, clock.now += 1000 / 60);
  const pixels = readCanvas(canvas);
  scene.destroy();
  return pixels;
}

/** A wall wider than anything the sheet covers, and the sheet or its constant before it: one gap, 0.25, anywhere. */
function roomScene(way: 'static' | 'constant' | 'bare') {
  const wall = buildMesh({ name: 'back', material: 0, positions: [-30, -30, 0.25, 30, -30, 0.25, 30, 30, 0.25, -30, 30, 0.25],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3] });
  const meshes = [wall, ...(way === 'bare' ? [] : [quad('sheet', 0, 3, 0.5, way === 'static' ? 1 : 2)])];
  return { meshes, materials: sheetScene(way).materials };
}

/**
 * The canvas picture of a panel showing a view into a texture that is clipped at a tilted plane, through a perspective
 * camera. The clip takes away a wall that stands in front of the sheet.
 */
async function throughClip(engine: Engine, canvas: HTMLCanvasElement, way: 'static' | 'constant', clock: { now: number; errors: number }): Promise<Uint8ClampedArray> {
  const mirror = engine.createCamera({ near: 0.1, far: 20 });
  lookAt(mirror, 0, 0, 5, 0, 0, 0);
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const { meshes, materials } = roomScene(way);
  const all = [...meshes, quad('front', 0, 1, 2, 0),
    buildMesh({ name: 'screen', material: materials.length, positions: [-3, -1, 0, 3, -1, 0, 3, 1, 0, -3, 1, 0],
      normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] })];
  const scene = await engine.createScene({
    meshes: all, textures: [{ name: 'map', usage: 'emissive', target: { width: W, height: H } }],
    materials: [...materials, { name: 'screen', color: [0, 0, 0], emissive: [1, 1, 1], emissiveTexture: 0 }],
    statics: all.map((_, i) => ({ mesh: i, ...still, visibility: i === all.length - 1 ? 2 : 1 })),
    lights: [],
  } as unknown as SceneContent, { hooks: HOOKS });
  const views = await engine.prepareViews(scene, [{ camera: mirror, destination: 0, mask: 1, clip: [0.1, 0, -1, 1] }, { camera, mask: 2 }]);
  for (let i = 0; i < FRAMES; i++) { engine.frameViews(scene, views, clock.now += 1000 / 60); clock.errors += engine.stats.gpuErrors; }
  const pixels = readCanvas(canvas);
  views.release();
  scene.destroy();
  return pixels;
}

const GRID = { size: [2, 2, 2] as [number, number, number], bounds: { min: [-4, -2, -2] as [number, number, number], max: [4, 2, 2] as [number, number, number] },
  irradiance: new Float32Array(8 * 18).fill(0.5) };

/** A room lit by an irradiance grid alone: the sheet, and a plain lit blended sheet drawn after it over the lower half. */
async function gridLit(engine: Engine, canvas: HTMLCanvasElement, way: 'static' | 'constant', grid: boolean, clock: { now: number; errors: number }): Promise<Uint8ClampedArray> {
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const { meshes, materials } = sheetScene(way);
  const band = (name: string, low: number, high: number, z: number, material: number) => buildMesh({ name, material,
    positions: [-3, low, z, 3, low, z, 3, high, z, -3, high, z], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3] });
  // The veil moves, as the sheet's statics do with a reader: the two sort by distance, an instance by its position, so
  // the veil's mesh lies about its own origin. The opaque strip above it shows that the grid is there.
  const scene = await engine.createScene({ meshes: [...meshes, band('strip', 0.5, 1, 0.9, materials.length), band('veil', -1, 0, 0, materials.length + 1)], textures: [],
    materials: [...materials, { name: 'strip', color: [0.9, 0.6, 0.3] }, { name: 'veil', color: [0.9, 0.6, 0.3], alphaMode: 'blend', alpha: 0.5 }],
    statics: [...meshes, 0].map((_, i) => ({ mesh: i, ...still })), lights: [] } as unknown as SceneContent, { hooks: HOOKS, ...(grid ? { irradianceGrid: GRID } : {}) });
  scene.add('veil', { position: [0, 0, 0.8] });
  for (let i = 0; i < FRAMES; i++) { engine.frame(scene, camera, clock.now += 1000 / 60); clock.errors += engine.stats.gpuErrors; }
  const pixels = readCanvas(canvas);
  scene.destroy();
  return pixels;
}

/**
 * A sheet over a pool, seen from above: the floor lies 0.75 below the sheet and the water 0.25 below it. The sheet
 * outputs the depth to what the frame holds under it, or that depth as a constant.
 */
async function overWater(engine: Engine, canvas: HTMLCanvasElement, v: number | null, wet: boolean, clock: { now: number; errors: number }): Promise<Uint8ClampedArray> {
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  lookAt(camera, 0, 5, 0.05, 0, 0, 0);
  const level = (name: string, y: number, material: number) => buildMesh({ name, material, positions: [-3, y, 1, 3, y, 1, 3, y, -1, -3, y, -1],
    normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
  const scene = await engine.createScene({ meshes: [level('floor', -0.75, 0), level('sheet', 0, 1)], textures: [],
    materials: [WALL, v === null ? { name: 'drop', hook: 'drop', alphaMode: 'blend' } : flat('v', v)],
    statics: [{ mesh: 0, ...still }, { mesh: 1, ...still }], lights: [] } as unknown as SceneContent, { hooks: HOOKS });
  if (wet) await createWaters(scene, [{ bounds: [-3, -1, 3, 1], height: -0.25 }]);
  for (let i = 0; i < FRAMES; i++) { engine.frame(scene, camera, clock.now += 1000 / 60); clock.errors += engine.stats.gpuErrors; }
  const pixels = readCanvas(canvas);
  scene.destroy();
  return pixels;
}

/** What onError says, and how often, for an instance of the first-person layer whose hook reads the depth. */
async function onLayer(engine: Engine, clock: { now: number; errors: number }): Promise<void> {
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const { meshes, materials } = sheetScene('static');
  const scene = await engine.createScene({ meshes, textures: [], materials, statics: [{ mesh: 0, ...still }], lights: [] } as unknown as SceneContent, { hooks: HOOKS, keepMergedSources: true });
  await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.9 });
  scene.add(meshes.length - 1, { visibility: 2 });
  for (let i = 0; i < FRAMES; i++) { engine.frame(scene, camera, clock.now += 1000 / 60); clock.errors += engine.stats.gpuErrors; }
  scene.destroy();
}

/** The canvas picture of a scene with decals, one on the far wall. */
async function decalled(engine: Engine, canvas: HTMLCanvasElement, way: 'static' | 'constant', clock: { now: number; errors: number }): Promise<Uint8ClampedArray> {
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const { meshes, materials } = sheetScene(way);
  const scene = await engine.createScene({ meshes, textures: [], materials, statics: meshes.map((_, i) => ({ mesh: i, ...still })), lights: [] } as unknown as SceneContent, { hooks: HOOKS });
  const decals = await createDecals(scene, { materials: [{ name: 'spot', color: [1, 0, 0, 1] }], textureSize: 16, max: 4 });
  decals.add({ material: 'spot', position: [0, 0, -0.25], normal: [0, 0, 1], size: [1, 1, 0.2] });
  for (let i = 0; i < FRAMES; i++) { engine.frame(scene, camera, clock.now += 1000 / 60); clock.errors += engine.stats.gpuErrors; }
  const pixels = readCanvas(canvas);
  scene.destroy();
  return pixels;
}

/** What a reflection capture three metres in front reads towards the sheet: linear RGB of its -Z face. */
async function captured(engine: Engine, way: 'static' | 'constant' | 'bare'): Promise<number[]> {
  const capture = await createCubeCapture(engine, { size: 64, position: [0, 0, 2.5] });
  // The probe's cameras are perspective ones: one wall and one gap.
  const { meshes, materials } = roomScene(way);
  const scene = await engine.createScene({ meshes, textures: [], materials, statics: meshes.map((_, i) => ({ mesh: i, ...still })), lights: [] } as unknown as SceneContent, { hooks: HOOKS, environment: capture.environment });
  await capture.attach(scene);
  capture.update();
  const probe = await capture.probe();
  scene.destroy();
  capture.destroy();
  return [...probe.subarray(15, 18)].map((v) => +v.toFixed(4));
}

/** Whether a frame that looks at the sheet splits, and one that looks past it does not. */
async function splits(engine: Engine, clock: { now: number; errors: number }): Promise<number[]> {
  const camera = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 20 });
  const { meshes, materials } = sheetScene('static');
  const scene = await engine.createScene({ meshes, textures: [], materials, statics: meshes.map((_, i) => ({ mesh: i, ...still })), lights: [] } as unknown as SceneContent, { hooks: HOOKS });
  const seen: number[] = [];
  for (const x of [0, 40, 0]) {
    lookAt(camera, x, 0, 5, x, 0, 0);
    for (let i = 0; i < 3; i++) { engine.frame(scene, camera, clock.now += 1000 / 60); clock.errors += engine.stats.gpuErrors; }
    seen.push(engine.stats.opaqueColor, engine.stats.opaqueDepth);
  }
  scene.destroy();
  return seen;
}

/** The colour a quarter down the canvas at column `x`. */
const at = (p: Uint8ClampedArray, x: number): number[] => [...p.subarray((H * 0.4 * W + x) * 4, (H * 0.4 * W + x) * 4 + 3)];

async function main(): Promise<void> {
  harness.stats.backend = backend;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const clock = { now: 0, errors: 0 };
  let late = 0;
  for (const tier of ['low', 'medium', 'high'] as const) {
    const said: string[] = [];
    const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60, onError: (m) => said.push(m) });
    if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
    for (const scale of tier === 'medium' ? [1, 0.5] : [1]) {
      Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, renderScale: scale, dynamicResolution: false });
      for (const temporal of tier === 'medium' && scale === 1 ? [false, true] : [false]) {
        const label = `${tier}${scale === 1 ? '' : ' at half scale'}${temporal ? ', temporal view' : ''}: `;
        const want = await shot(engine, canvas, 'constant', temporal, clock);
        const [a, b, c] = [80, 240, 400].map((x) => at(want, x)[0]);
        check(`${label}the constants are three greys`, a > 20 && b > a + 20 && c > b + 5, { a, b, c });
        for (const way of ['static', 'edit', 'spawn'] as const) {
          const got = await shot(engine, canvas, way, temporal, clock);
          // A temporal view's edges follow the jitter's phase, which an edit's publish shifts: inside the thirds there.
          const inside = [80, 240, 400].every((x) => at(got, x).every((v, i) => Math.abs(v - at(want, x)[i]) <= 3));
          const d = diffImages(got, want, W, 3);
          check(`${label}${way}: the sheet shows the distance behind it`, temporal ? inside : d.pixels <= (scale === 1 ? 0 : 1000),
            { pixels: d.pixels, max: d.maxDiff, read: [80, 240, 400].map((x) => at(got, x)[0]).join() });
        }
      }
    }
    if (tier !== 'high') {
      Object.assign(engine.post, { renderScale: 1 });
      const s = await splits(engine, clock);
      check(`${tier}: only a frame that draws the sheet splits`, s[0] === 1 && s[2] === 0 && s[3] === 0 && s[4] === 1, { seen: s.join() });
      const read = (p: Uint8ClampedArray): string => [80, 240, 400].map((x) => at(p, x)[0]).join();
      const shown = [await throughView(engine, canvas, 'static', clock), await throughView(engine, canvas, 'constant', clock)];
      const inView = diffImages(shown[0], shown[1], W, 3);
      check(`${tier}: a camera view into a texture shows the sheet`, inView.pixels === 0, { pixels: inView.pixels, max: inView.maxDiff, got: read(shown[0]), want: read(shown[1]) });
      const clipped = [await throughClip(engine, canvas, 'static', clock), await throughClip(engine, canvas, 'constant', clock)];
      const cut = diffImages(clipped[0], clipped[1], W, 3);
      // The constant 0.2 is the near grey: the wall in front of the sheet is clipped away, or this reads the wall.
      check(`${tier}: a clipped view shows the sheet with the same gap`, cut.pixels === 0 && at(clipped[1], 240)[0] > 100,
        { pixels: cut.pixels, max: cut.maxDiff, got: read(clipped[0]), want: read(clipped[1]) });
      const lit = [await gridLit(engine, canvas, 'static', true, clock), await gridLit(engine, canvas, 'constant', true, clock), await gridLit(engine, canvas, 'constant', false, clock)];
      const dark = diffImages(lit[0], lit[1], W, 3), seen = diffImages(lit[1], lit[2], W, 3);
      check(`${tier}: under an irradiance grid the sheet and a lit sheet after it are right`, dark.pixels === 0 && seen.pixels > 1000,
        { pixels: dark.pixels, max: dark.maxDiff, gridShows: seen.pixels });
      const marked = [await decalled(engine, canvas, 'static', clock), await decalled(engine, canvas, 'constant', clock)];
      const spots = diffImages(marked[0], marked[1], W, 3);
      check(`${tier}: beside decals the sheet is right`, spots.pixels === 0, { pixels: spots.pixels, max: spots.maxDiff, got: read(marked[0]), want: read(marked[1]) });
      const behind = [await culled(engine, canvas, 'static', clock), await culled(engine, canvas, 'constant', clock)];
      const under = diffImages(behind[0], behind[1], W, 3);
      check(`${tier}: occlusion culling leaves the sheet right`, under.pixels === 0, { pixels: under.pixels, max: under.maxDiff, got: read(behind[0]), want: read(behind[1]) });
      const [got, want, bare] = [await captured(engine, 'static'), await captured(engine, 'constant'), await captured(engine, 'bare')];
      check(`${tier}: a reflection capture sees the sheet`, got.every((v, i) => Math.abs(v - want[i]) <= 0.01) && want[1] > bare[1] + 0.05,
        { got: got.join(), want: want.join(), bare: bare.join() });
    }
    if (tier !== 'low') {
      Object.assign(engine.post, { renderScale: 1 });
      for (const [wet, depth] of [[true, 0.25], [false, 0.75]] as const) {
        const got = await overWater(engine, canvas, null, wet, clock), want = await overWater(engine, canvas, depth * 0.8, wet, clock);
        const d = diffImages(got, want, W, 3);
        check(`${tier}: ${wet ? 'over a pool the sheet reads the water surface' : 'without the pool it reads the floor'}`, d.pixels === 0,
          { pixels: d.pixels, max: d.maxDiff, got: at(got, 240)[0], want: at(want, 240)[0] });
      }
    }
    late += engine.stats.lateCompiles;
    if (tier === 'medium') {
      const refused = async (material: MaterialDesc): Promise<string> => {
        try {
          const scene = await engine.createScene({ meshes: [quad('q', 0, 1, 0, 0)], textures: [], materials: [material], statics: [{ mesh: 0, position: [0, 0, 0] }], lights: [] } as unknown as SceneContent, { hooks: HOOKS });
          scene.destroy();
          return 'taken';
        } catch (e) { return e instanceof Error ? e.message : String(e); }
      };
      const opaque = await refused({ name: 'solid', hook: 'gap' });
      check('an opaque material naming it is refused', /sceneDepthAt/.test(opaque), { opaque });
      said.length = 0;
      await onLayer(engine, clock);
      check('on the first-person layer it is left out and said once', said.length === 1 && /sceneDepthAt/.test(said[0]), { said: said.join(' | ') });
    }
    engine.destroy();
  }
  check('no GPU errors', clock.errors === 0, { errors: clock.errors });
  check('nothing compiled inside a frame', late === 0, { late });

  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
