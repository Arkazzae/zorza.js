// GPU check of CameraView.exposure, .hookShared, .screenParams and .post (src/render/view-values.ts). Four canvas views,
// the quarters of a split screen, each with an exposure, a shared hook value, a screen pass parameter and a focus
// distance of its own, and bloom and a vignette. Each quarter must equal the picture of that one view alone in a scene
// and an engine that have those values for everything, to the byte: nothing temporal runs. A second case draws the four
// quarters of one view target, two of them clipped, and a view that shows the target.
// ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/view-values-check/index.html [--url-params backend=webgl2]

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, setHookShared, type CameraView, type Engine, type Scene, type SceneContent, type SceneOptions, type Tier } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 480, H = 270, QW = W / 2, QH = H / 2, MIRROR = 1, PANEL = 2;
type Vec = [number, number, number];

const cube = box(1, 1, 1);
const PALETTE: readonly Vec[] = [[0.9, 0.2, 0.2], [0.2, 0.8, 0.3], [0.2, 0.35, 0.9], [0.85, 0.75, 0.2], [0.7, 0.7, 0.7]];
const LIT = PALETTE.length, SCREEN = LIT + 1;

function content(): SceneContent {
  const statics: object[] = [];
  const put = (position: Vec, scale: Vec, material: number) => statics.push({ mesh: 0, position, scale, materials: [material] });
  put([0, -0.1, -10], [30, 0.2, 40], 4);
  // Boxes near and far, so that each focus distance keeps another row sharp; some glow with the shared value.
  for (let i = 0; i < 48; i++) put([(i % 8) * 1.2 - 4.2, 0.4 + (i % 3) * 0.3, -Math.floor(i / 8) * 2.2], [0.6, 0.6, 0.6], i % 5 === 0 ? LIT : i % 4);
  // The panel that shows the view target to the canvas view, far from everything.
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
      { color: [0.4, 0.4, 0.4], roughness: 0.8, hook: 'lamp' },
      { unlit: true, fog: false, colorTexture: 0 },
    ],
    statics,
    lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], color: [1, 0.95, 0.9], intensity: 2.5, castShadows: true, shadow: { cascades: 2, distance: 30 } }],
  } as unknown as SceneContent;
}

const OPTIONS = {
  mergeStatics: false,
  hooks: [{
    name: 'lamp', shared: { glow: 'vec3f' },
    wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = s.globals.glow; return o; }',
  }],
  hookShared: { values: { glow: [0.2, 0.2, 0.2] } },
  screen: [{
    name: 'hurt', textureViews: true, params: { keep: [1, 1, 1] },
    hook: { name: 'hurt', params: { keep: 'vec3f' }, wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.keep; }' },
  }],
} as unknown as SceneOptions;

interface Player { exposure: number; glow: Vec; keep: Vec; focus: number; vignette: number; bloom: number }
const PLAYERS: readonly Player[] = [
  { exposure: 0.5, glow: [3, 0.2, 0.2], keep: [1, 0.6, 0.6], focus: 4, vignette: 0.6, bloom: 0.1 },
  { exposure: 1, glow: [0.2, 3, 0.2], keep: [0.6, 1, 0.6], focus: 7, vignette: 0, bloom: 0 },
  { exposure: 2, glow: [0.2, 0.2, 3], keep: [0.6, 0.6, 1], focus: 11, vignette: 0.3, bloom: 0.3 },
  { exposure: 1.4, glow: [2, 2, 0.2], keep: [1, 1, 0.5], focus: 15, vignette: 0.9, bloom: 0.05 },
];
const rectOf = (i: number, width: number, height: number) => ({ x: (i % 2) * width, y: (i >> 1) * height, width, height });

const BASE_POST = { focusDistance: 9, vignette: 0.2, bloom: 0.02 };

async function engineFor(tier: Tier): Promise<{ engine: Engine; canvas: HTMLCanvasElement }> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend: BACKEND, fixedDt: 1 / 60 });
  Object.assign(engine.post, { toneMapper: 'neutral', dither: 0, sharpen: 0, renderScale: 1, dynamicResolution: false, autoExposure: false, depthOfField: engine.knobs.depthOfField, aperture: 0.4, taa: false, directOutput: false, ...BASE_POST });
  return { engine, canvas };
}

/** Draws the list until every effect has loaded, and reads the canvas. */
async function shot(engine: Engine, canvas: HTMLCanvasElement, scene: Scene, views: CameraView[]): Promise<Uint8ClampedArray> {
  const list = await engine.prepareViews(scene, views);
  for (let i = 0; i < 12; i++) {
    engine.frameViews(scene, list, i * 16);
    await new Promise(requestAnimationFrame);
  }
  engine.frameViews(scene, list, 12 * 16);
  const image = readCanvas(canvas);
  list.release();
  return image;
}

function cameras(engine: Engine) {
  return PLAYERS.map((_, i) => {
    const camera = engine.createCamera({ near: 0.1 });
    lookAt(camera, (i - 1.5) * 1.5, 1.6 + i * 0.3, 5, (i - 1.5) * 0.5, 0.5, -3);
    return camera;
  });
}

/** The quarter `i` of an image of the canvas without its `edge` outermost pixels, the rest black. */
function inner(image: Uint8ClampedArray, i: number, edge: number): Uint8ClampedArray {
  const out = quarter(image, i);
  for (let y = 0; y < QH; y++) for (let x = 0; x < QW; x++) {
    if (x < edge || y < edge || x >= QW - edge || y >= QH - edge) out.fill(0, (y * QW + x) * 4, (y * QW + x + 1) * 4);
  }
  return out;
}

/** The quarter `i` of an image of the canvas. */
function quarter(image: Uint8ClampedArray, i: number): Uint8ClampedArray {
  const { x, y } = rectOf(i, QW, QH), out = new Uint8ClampedArray(QW * QH * 4);
  for (let row = 0; row < QH; row++) out.set(image.subarray(((y + row) * W + x) * 4, ((y + row) * W + x + QW) * 4), row * QW * 4);
  return out;
}

/** The pass's parameters, by name. */
const kept = (scene: Scene): { keep: Vec } => scene.screen!.params as unknown as { keep: Vec };

/** The scene's and the engine's values set to player `p`'s. */
function globally(engine: Engine, scene: Scene, p: Player): void {
  scene.exposure = p.exposure;
  setHookShared(scene, { glow: p.glow });
  kept(scene).keep = p.keep;
  Object.assign(engine.post, { focusDistance: p.focus, vignette: p.vignette, bloom: p.bloom });
}

const own = (p: Player) => ({
  exposure: p.exposure, hookShared: { glow: p.glow }, screenParams: { hurt: { keep: p.keep } }, post: { focusDistance: p.focus, vignette: p.vignette, bloom: p.bloom },
});

async function split(tier: Tier): Promise<void> {
  const { engine, canvas } = await engineFor(tier);
  const scene = await engine.createScene(content(), OPTIONS);
  const eyes = cameras(engine);
  const views = (values: boolean): CameraView[] => eyes.map((camera, i) => ({ camera, rect: rectOf(i, QW, QH), mask: MIRROR, ...(values ? own(PLAYERS[i]) : {}) }));
  const shared = await shot(engine, canvas, scene, views(false));
  const together = await shot(engine, canvas, scene, views(true));
  const after = await shot(engine, canvas, scene, views(false));
  check(`${tier}: a list without values draws as before one with them`, diffImages(shared, after, W).pixels === 0, { ...diffImages(shared, after, W) });
  for (let i = 0; i < PLAYERS.length; i++) {
    const other = diffImages(quarter(shared, i), quarter(together, i), QW, 8);
    check(`${tier}, player ${i}: the values show`, other.pixels > QW * QH / 8, { ...other });
    globally(engine, scene, PLAYERS[i]);
    const alone = await shot(engine, canvas, scene, [views(false)[i]]);
    const d = diffImages(quarter(alone, i), quarter(together, i), QW);
    check(`${tier}, player ${i}: the quarter is the view alone with those values set for everything`, d.pixels === 0, { ...d });
    scene.exposure = 1;
    setHookShared(scene, { glow: [0.2, 0.2, 0.2] });
    kept(scene).keep = [1, 1, 1];
    Object.assign(engine.post, BASE_POST);
  }
  const errors = engine.stats.gpuErrors + engine.stats.lateCompiles;
  check(`${tier}: no GPU errors or late compiles`, errors === 0, { errors });
  engine.destroy();
  canvas.remove();
}

/** Four views into the quarters of one view target, the second and third clipped, and the view that shows it. */
async function oneTarget(tier: Tier): Promise<void> {
  const { engine, canvas } = await engineFor(tier);
  // Bloom of the view that shows the target would carry one quarter's light into the next.
  Object.assign(engine.post, { bloom: 0, vignette: 0 });
  const eyes = cameras(engine);
  const flat = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 10 });
  lookAt(flat, 0, -200, 2, 0, -200, 0);
  const panel: CameraView = { camera: flat, mask: PANEL };
  const into = (i: number): CameraView => ({
    camera: eyes[i], destination: 0, rect: rectOf(i, QW, QH), mask: MIRROR, hookShared: { glow: PLAYERS[i].glow },
    screenParams: { hurt: { keep: PLAYERS[i].keep } }, // Keeps what lies beyond z = −2, which the eye at z = 5 is on the other side of.
    ...(i === 1 || i === 2 ? { clip: [0, 0, -1, -2] } : {}),
  });
  const draw = async (views: CameraView[]): Promise<Uint8ClampedArray> => {
    // A scene of its own: a target keeps what was drawn into it.
    const scene = await engine.createScene(content(), OPTIONS);
    const image = await shot(engine, canvas, scene, views);
    scene.destroy();
    return image;
  };
  const together = await draw([into(0), into(1), into(2), into(3), panel]);
  for (let i = 0; i < 4; i++) {
    // Where the tier shows the target through a smaller picture, the edge of a quarter takes in its neighbour.
    const d = diffImages(inner(await draw([into(i), panel]), i, 4), inner(together, i, 4), QW);
    check(`${tier}, one target: quarter ${i} holds its own picture`, d.pixels === 0, { ...d });
  }
  const unclipped = await draw([{ ...into(1), clip: undefined }, panel]);
  const cut = diffImages(quarter(unclipped, 1), quarter(together, 1), QW, 8);
  check(`${tier}, one target: the clip shows`, cut.pixels > QW * QH / 50, { ...cut });
  const errors = engine.stats.gpuErrors + engine.stats.lateCompiles;
  check(`${tier}, one target: no GPU errors or late compiles`, errors === 0, { errors });
  engine.destroy();
  canvas.remove();
}

async function main(): Promise<void> {
  harness.stats.backend = BACKEND;
  harness.stats.checks = checks;
  for (const tier of ['high', 'low'] as const) {
    await split(tier);
    await oneTarget(tier);
  }
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
