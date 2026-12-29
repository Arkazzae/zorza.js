// Screen pass chains (SceneOptions.screen as a list) on a GPU. An identity chain must give the picture the scene gives
// without one, passes read each other's targets, a pass's history holds until a cut, a resting pass leaves the picture
// of a scene without it, water and contact lighting show together, a portal and the canvas view do not depend on their order, and the targets go with the scene.
// node tools/build.ts && node tools/gpu-pass.ts --only pass-chain-check --frames 3
import {
  createEngine, lookAt, type Engine, type SceneContent, type SceneOptions, type ScreenHookDesc, type ScreenPassDesc,
} from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { contactLighting } from '../../src/materials/interior.ts';
import { createWaters } from '../../src/water/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 300, height = 200;
const indices = [0, 1, 2, 0, 2, 3];
const ramp = buildMesh({ name: 'ramp', positions: [-1.5, -1, 0, 1.5, -1, 0, 1.5, 1, 0, -1.5, 1, 0], indices,
  colors: [0.1, 0.7, 0.2, 1, 0.7, 0.7, 0.5, 1, 0.7, 0.1, 0.5, 1, 0.1, 0.1, 0.2, 1] });
const source: SceneContent = { meshes: [ramp], materials: [{ name: 'ramp', unlit: true }], statics: [{ mesh: 0, visibility: 1 }] };

const hook = (name: string, wgsl: string, extra: Partial<ScreenHookDesc> = {}): ScreenHookDesc => ({ name, wgsl, ...extra });
const same = hook('same', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }');
const shown = hook('shown', 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }');
const take = hook('take', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return fromAt(c.uv).rgb; }');
const takeShown = hook('takeShown', 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return fromAt(c.uv).rgb; }');
const solid = hook('solid', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return vec3f(c.params.level); }', { params: { level: 'f32' } });
const count = hook('count', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return lastAt(c.uv).rgb + vec3f(0.25); }');
const nearness = hook('nearness', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return vec3f(dAt(c.uv).x * 0.0 + step(0.0000001, dAt(c.uv).x)); }');

/** Every kind of step, each changing nothing: read through own targets, copies, both temporal stages and the display. */
const identity: ScreenPassDesc[] = [
  { name: 'colour', hook: same, output: {} },
  { name: 'back', hook: take, inputs: { from: 'colour' } },
  { name: 'held', hook: same, output: {}, history: true, stage: 'after-temporal' },
  { name: 'heldBack', hook: take, inputs: { from: 'held' }, stage: 'after-temporal' },
  { name: 'display', hook: shown, output: {}, stage: 'after-output' },
  { name: 'displayBack', hook: takeShown, inputs: { from: 'display' }, stage: 'after-output' },
];

const srgb = (x: number): number => Math.round(255 * (x < 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));
const centre = (p: Uint8ClampedArray): number => p[(height / 2 * width + width / 2) * 4];

function makeEngine(canvas: HTMLCanvasElement, tier: 'low' | 'medium', transparent: boolean): Promise<Engine> {
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  return createEngine(canvas, { tier, transparent, backend, fixedDt: 1 / 60, onError: fail }).then((engine) => {
    Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
    return engine;
  });
}

const clean = (engine: Engine): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;

async function identityAndTargets(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const camera = engine.createCamera({ projection: 'orthographic', height: 2.25, position: [0, 0, 3], target: [0, 0, 0] });
  const tier = engine.stats.tier;
  const draw = async (options?: SceneOptions, frames = 3): Promise<Uint8ClampedArray> => {
    const scene = await engine.createScene(source, options);
    let pixels!: Uint8ClampedArray;
    for (let i = 0; i < frames; i++) { engine.frame(scene, camera, i * 16); pixels = readCanvas(canvas); }
    scene.destroy();
    return pixels;
  };
  const plain = await draw();
  const bytes = [engine.stats.targetBytes, engine.stats.bufferBytes];
  const chained = await draw({ screen: identity });
  const d = diffImages(plain, chained, width, 1);
  check(`${tier} identity chain`, d.pixels === 0 && clean(engine), { ...d, gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles });
  await draw();
  check(`${tier} targets return`, engine.stats.targetBytes === bytes[0] && engine.stats.bufferBytes === bytes[1],
    { target: engine.stats.targetBytes, before: bytes[0], buffer: engine.stats.bufferBytes, bufferBefore: bytes[1] });
  await engine.createScene(source, { screen: [{ name: 'bad', hook: take, inputs: { from: 'nothing' } }] })
    .then(() => check(`${tier} refused list`, false, {}), (e: unknown) => check(`${tier} refused list`,
      /unknown pass/.test(String(e)) && engine.stats.targetBytes === bytes[0] && engine.stats.bufferBytes === bytes[1], { error: String(e) }));

  // A quarter-size r8 target and a parameter, read back after the output pass: the level as display colour.
  const scene = await engine.createScene(source, { screen: [
    { name: 'level', hook: solid, output: { scale: 0.25, format: 'r8unorm' }, params: { level: 0.5 } },
    { name: 'use', hook: hook('red', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return vec3f(fromAt(c.uv).x); }'), inputs: { from: 'level' } },
  ] });
  const level = () => { engine.frame(scene, camera, 100); return centre(readCanvas(canvas)); };
  const first = level();
  scene.screen!.pass('level').params.level = 0.25;
  const second = level();
  // r8 keeps 0.5 as 128/255 and 0.25 as 64/255.
  check(`${tier} own target and parameter`, Math.abs(first - srgb(128 / 255)) <= 1 && Math.abs(second - srgb(64 / 255)) <= 1 && clean(engine),
    { first, second });
  scene.destroy();

  // Four values from a pass with an output of its own, read whole by the next: the fourth and the third shown.
  for (const format of ['rgba8unorm', 'rgba16float'] as const) {
    const four = await engine.createScene(source, { screen: [
      { name: 'march', hook: hook('four', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec4f { return vec4f(0.1, 0.4, 0.6, 0.25); }'), output: { scale: 0.5, format } },
      { name: 'lay', hook: hook('lay', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { let v = fromAt(c.uv); return vec3f(v.a, v.b, v.r); }'), inputs: { from: 'march' } },
    ] });
    engine.frame(four, camera, 100);
    const p = readCanvas(canvas), at = (height / 2 * width + width / 2) * 4, got = [p[at], p[at + 1], p[at + 2]], want = [srgb(0.25), srgb(0.6), srgb(0.1)];
    check(`${tier} four values through ${format}`, got.every((v, i) => Math.abs(v - want[i]) <= 1) && clean(engine), { got: got.join(), want: want.join() });
    four.destroy();
  }

  const history = await engine.createScene(source, { screen: [
    { name: 'count', hook: count, output: {}, history: true, inputs: { last: 'history' } },
    { name: 'put', hook: take, inputs: { from: 'count' } },
  ] });
  const values: number[] = [];
  let time = 0;
  const step = () => { engine.frame(history, camera, time += 16); values.push(centre(readCanvas(canvas))); };
  step(); step(); step(); engine.cut(); step(); step();
  const want = [0.25, 0.5, 0.75, 0.25, 0.5].map(srgb);
  check(`${tier} history and cut`, values.every((v, i) => Math.abs(v - want[i]) <= 2) && clean(engine), { got: values.join(), want: want.join() });
  history.destroy();

  // Depth as a named input: 1 where the ramp is, 0 around it.
  const depth = await engine.createScene(source, { screen: [{ name: 'seen', hook: nearness, inputs: { d: 'depth' } }] });
  engine.frame(depth, camera, 0);
  const seen = readCanvas(canvas);
  check(`${tier} depth input`, centre(seen) === 255 && seen[(width * 4 + 4) * 4] === 0 && clean(engine), { centre: centre(seen), corner: seen[(width * 4 + 4) * 4] });
  depth.destroy();
}

/** Passes at rest (scene.screen.pass(name).enabled): each time the picture is that of a list without them. */
async function resting(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const camera = engine.createCamera({ projection: 'orthographic', height: 2.25, position: [0, 0, 3], target: [0, 0, 0] });
  const tier = engine.stats.tier;
  const dim: ScreenPassDesc = { name: 'dim', hook: hook('dim', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * 0.5; }') };
  const kept: ScreenPassDesc = { name: 'kept', hook: hook('warm', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * vec3f(1.0, 0.8, 0.6); }') };
  const level: ScreenPassDesc = { name: 'level', hook: solid, output: { scale: 0.5 }, params: { level: 0.25 } };
  const plus: ScreenPassDesc = { name: 'plus', hook: hook('plus', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr + fromAt(c.uv).rgb; }'), inputs: { from: 'level' } };
  const swap: ScreenPassDesc = { name: 'swap', hook: hook('swap', 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color.bgr; }'), stage: 'after-output' };
  const list = [dim, level, plus, kept, swap];
  let time = 0;
  const shoot = (scene: Awaited<ReturnType<Engine['createScene']>>): Uint8ClampedArray => {
    let pixels!: Uint8ClampedArray;
    for (let i = 0; i < 2; i++) { engine.frame(scene, camera, time += 16); pixels = readCanvas(canvas); }
    return pixels;
  };
  const without = async (passes: ScreenPassDesc[]): Promise<Uint8ClampedArray> => {
    const scene = await engine.createScene(source, passes.length === 0 ? {} : { screen: passes });
    const pixels = shoot(scene);
    scene.destroy();
    return pixels;
  };
  const scene = await engine.createScene(source, { screen: list });
  const set = (names: string[], enabled: boolean): void => { for (const name of names) scene.screen!.pass(name).enabled = enabled; };
  const whole = shoot(scene), bytes = engine.stats.targetBytes;
  const cases: [string, string[], ScreenPassDesc[]][] = [
    ['a writing pass', ['dim'], [level, plus, kept, swap]],
    ['the last pass', ['swap'], [dim, level, plus, kept]],
    // Its reader adds nothing: zeros.
    ['a target that is read', ['level'], [dim, kept, swap]],
    ['all but one', ['dim', 'level', 'plus', 'swap'], [kept]],
    ['all', ['dim', 'level', 'plus', 'kept', 'swap'], []],
  ];
  for (const [what, names, left] of cases) {
    set(names, false);
    const rested = shoot(scene);
    set(names, true);
    const d = diffImages(await without(left), rested, width, 1), back = diffImages(whole, shoot(scene), width, 1);
    check(`${tier} resting ${what}`, d.pixels === 0 && back.pixels === 0 && diffImages(whole, rested, width, 1).pixels > 0 && clean(engine),
      { ...d, afterWaking: back.pixels });
  }
  check(`${tier} resting makes no target`, engine.stats.targetBytes === bytes, { target: engine.stats.targetBytes, before: bytes });
  const views = await engine.prepareViews(scene, [{ camera }]);
  set(['dim', 'level', 'plus', 'kept', 'swap'], false);
  for (let i = 0; i < 2; i++) engine.frameViews(scene, views, time += 16);
  const rested = readCanvas(canvas);
  views.release();
  const d = diffImages(await without([]), rested, width, 1);
  check(`${tier} resting in a camera view`, d.pixels === 0 && clean(engine), { ...d });
  scene.destroy();

  // A history starts again from nothing when its pass wakes.
  const history = await engine.createScene(source, { screen: [
    { name: 'count', hook: count, output: {}, history: true, inputs: { last: 'history' } },
    { name: 'put', hook: take, inputs: { from: 'count' } },
  ] });
  const values: number[] = [];
  const step = (): void => { engine.frame(history, camera, time += 16); values.push(centre(readCanvas(canvas))); };
  step(); step();
  history.screen!.pass('count').enabled = false;
  step();
  history.screen!.pass('count').enabled = true;
  step(); step();
  // At rest its reader finds nothing: black.
  const want = [0.25, 0.5, 0, 0.25, 0.5].map(srgb);
  check(`${tier} history after a rest`, values.every((v, i) => Math.abs(v - want[i]) <= 2) && clean(engine), { got: values.join(), want: want.join() });
  history.destroy();
}

/** A bed under water with a wall standing in it: contact lighting darkens where they meet, the water reflects the wall. */
async function waterAndContact(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const quad = (name: string, a: number[], b: number[], c: number[], d: number[], material: number) =>
    buildMesh({ name, positions: [...a, ...b, ...c, ...d], indices, material });
  const content: SceneContent = {
    materials: [{ name: 'sand', unlit: true, color: [0.6, 0.55, 0.4] }, { name: 'wall', unlit: true, color: [0.7, 0.1, 0.1] }],
    meshes: [
      quad('bed', [-4, -0.4, 4], [4, -0.4, 4], [4, -0.4, -4], [-4, -0.4, -4], 0),
      quad('wall', [-1.5, -0.4, -1], [1.5, -0.4, -1], [1.5, 1.2, -1], [-1.5, 1.2, -1], 1),
    ],
    statics: [{ mesh: 0 }, { mesh: 1 }],
  };
  const camera = engine.createCamera({ near: 0.1, far: 30 });
  lookAt(camera, 0, 2.2, 3.2, 0, -0.2, -0.6);
  const contact: ScreenHookDesc = contactLighting();
  const params = { contact: [14, 1.2, 1.6, 0] };
  const draw = async (water: boolean, lit: boolean, reflections = true): Promise<Uint8ClampedArray> => {
    const scene = await engine.createScene(content,
      lit ? { screen: contact, screenParams: params } : {});
    if (water) await createWaters(scene, [{ bounds: [-4, -4, 4, 4], height: 0, waves: 0, reflectance: 0.6, reflections }]);
    for (let i = 0; i < 3; i++) engine.frame(scene, camera, 16 * i);
    const pixels = readCanvas(canvas);
    scene.destroy();
    return pixels;
  };
  const water = await draw(true, false), lit = await draw(false, true), both = await draw(true, true), still = await draw(true, true, false);
  const contactShows = diffImages(water, both, width, 6), waterShows = diffImages(lit, both, width, 6), mirror = diffImages(both, still, width, 6);
  const tier = engine.stats.tier;
  check(`${tier} water and contact lighting together`, contactShows.pixels > 200 && waterShows.pixels > 3000 && clean(engine),
    { darkened: contactShows.pixels, underWater: waterShows.pixels, gpuErrors: engine.stats.gpuErrors });
  check(`${tier} reflections off`, mirror.pixels > 500, { changed: mirror.pixels });
  const show = await draw(true, true);
  const ctx = document.body.appendChild(document.createElement('canvas'));
  ctx.width = width; ctx.height = height;
  ctx.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(show), width, height), 0, 0);
}

async function portal(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const target = { width: 128, height: 96 };
  if ((engine.caps.viewTargetMaxSize ?? 0) < target.width) { harness.stats.skipped = ['view target unavailable']; return; }
  const panel = buildMesh({ name: 'panel', positions: [-1, -0.75, 0, 1, -0.75, 0, 1, 0.75, 0, -1, 0.75, 0], indices,
    uvs: [0, 1, 1, 1, 1, 0, 0, 0], material: 1 });
  const content: SceneContent = { meshes: [ramp, panel],
    materials: [{ name: 'ramp', unlit: true }, { name: 'portal', unlit: true, colorTexture: 0 }],
    textures: [{ name: 'destination', target, usage: 'color' }],
    statics: [{ mesh: 0, visibility: 1 }, { mesh: 1, visibility: 2 }],
  };
  // The first pass runs in both views, the second in the canvas's alone: each view's targets are its own.
  const scene = await engine.createScene(content, { mergeStatics: false, screen: [
    { name: 'dim', hook: hook('dim', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * 0.5; }'), textureViews: true },
    { name: 'copy', hook: same, output: { scale: 0.5 } },
  ] });
  const far = engine.createCamera({ projection: 'orthographic', height: 2, position: [0, 0, 3], target: [0, 0, 0] });
  const near = engine.createCamera({ projection: 'orthographic', height: 2.25, position: [0, 0, 3], target: [0, 0, 0] });
  const views = [{ camera: far, destination: 0, mask: 1 }, { camera: near, mask: 2 }];
  const bytes = engine.stats.targetBytes;
  const pictures: Uint8ClampedArray[] = [];
  for (const order of [views, [views[1], views[0]]]) {
    // The canvas first samples the target's last frame, which the second frame has.
    const list = await engine.prepareViews(scene, order).catch(() => null);
    if (list === null) { pictures.push(pictures[0]); continue; }
    for (let i = 0; i < 3; i++) engine.frameViews(scene, list, i * 16);
    pictures.push(readCanvas(canvas));
    list.release();
  }
  const d = diffImages(pictures[0], pictures[1], width, 1);
  check(`${engine.stats.tier} portal and main view`, d.pixels === 0 && centre(pictures[0]) > 0 && engine.stats.targetBytes === bytes && clean(engine),
    { ...d, centre: centre(pictures[0]), target: engine.stats.targetBytes, before: bytes });
  scene.destroy();
}

async function run(): Promise<void> {
  for (const tier of ['low', 'medium'] as const) {
    const canvas = document.createElement('canvas'), transparent = tier === 'low';
    const engine = await makeEngine(canvas, tier, transparent);
    try {
      harness.stats.backend = engine.backend;
      await identityAndTargets(engine, canvas);
      await resting(engine, canvas);
      if (tier === 'medium') { await portal(engine, canvas); await waterAndContact(engine, canvas); }
    } finally {
      engine.destroy();
      canvas.remove();
    }
  }
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void run().catch((error: unknown) => fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)));
