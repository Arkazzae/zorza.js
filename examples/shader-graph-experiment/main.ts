// The shader graph experiment's page and GPU check (docs/development/experiments/shader-graph.md). Each of three
// effects is drawn by the graph's hook, by the handwritten hook and by no hook, each in a fresh engine (the frame clock
// and the hook registry are an engine's). The graph's and the handwritten picture must agree, both must differ from the
// plain one, and both must cost the same pipelines and shader modules. Then one engine loads scenes whose graphs differ
// in param values only, and in a literal. ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/shader-graph-experiment/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { dissolveGraph, DISSOLVE_HAND, vignetteGraph, VIGNETTE_HAND, windGraph, WIND_HAND } from './cases.ts';
import type { Compiled } from './compile.ts';
import { float, param } from './nodes.ts';
import type { HookDesc, ScreenHookDesc } from '../../src/render/hook-core.ts';

const W = 320, H = 240, FIXED_DT = 0.25, FRAMES = 4;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

// The engine reports pipelines (stats.pipelines) but not shader modules: count the device's and context's calls.
const made = { modules: 0, pipelines: 0 };
/** The labels of what WebGPU made, to say which pipeline a scene added. */
const labels: string[] = [];
function count(target: object, method: string, what: 'modules' | 'pipelines'): void {
  const proto = target as Record<string, (...a: unknown[]) => unknown>;
  const original = proto[method];
  proto[method] = function (this: unknown, ...a: unknown[]) {
    made[what]++;
    const label = (a[0] as { label?: unknown } | null)?.label;
    if (typeof label === 'string') labels.push(`${what === 'modules' ? 'module' : 'pipeline'} ${label}`);
    return original.apply(this, a);
  };
}
if (BACKEND === 'webgpu') {
  count(GPUDevice.prototype, 'createShaderModule', 'modules');
  count(GPUDevice.prototype, 'createRenderPipeline', 'pipelines');
  count(GPUDevice.prototype, 'createRenderPipelineAsync', 'pipelines');
  count(GPUDevice.prototype, 'createComputePipeline', 'pipelines');
  count(GPUDevice.prototype, 'createComputePipelineAsync', 'pipelines');
} else {
  count(WebGL2RenderingContext.prototype, 'createShader', 'modules');
  count(WebGL2RenderingContext.prototype, 'createProgram', 'pipelines');
}

function grid(name: string, n: number, size: number): ReturnType<typeof buildMesh> {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { positions.push((i / n - 0.5) * size, (j / n) * size, 0); uvs.push(i / n, j / n); }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; indices.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1); }
  return buildMesh({ name, positions, uvs, indices, material: 1 });
}
const ground = buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] });
const flag = grid('flag', 12, 1.8);

type Values = Record<string, number | readonly number[]>;
/** The ground, a static flag with material 1 at the left and a dynamic one with material `second` at the right. */
function content(hook: string | null, values: Values, masked: boolean, second?: Values): SceneContent {
  const material = (name: string, v: Values) => ({
    name, doubleSided: true, color: [0.8, 0.3, 0.2], ...(masked ? { alphaMode: 'mask', alphaCutoff: 0.5 } : {}),
    ...(hook === null ? {} : { hook, hookParams: v }),
  });
  return {
    meshes: [ground, flag],
    materials: [{ name: 'ground', color: [0.5, 0.55, 0.6], roughness: 0.8 }, material('flag', values), ...(second ? [material('flag2', second)] : [])],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1.1, 0.1, 0], user: [0.7, 0, 0] }],
    lights: [{ kind: 'directional', direction: [-0.5, -1, -0.6], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
  } as unknown as SceneContent;
}

function canvasOf(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  return canvas;
}
const engineFor = (canvas: HTMLCanvasElement): Promise<Engine> =>
  createEngine(canvas, { tier: 'medium', fixedDt: FIXED_DT, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);

interface Shot { pixels: Uint8ClampedArray; stats: number; late: number; errors: number; draws: number; modules: number; pipelines: number }

/** FRAMES frames of one scene, the dynamic flag added after it loads. */
async function draw(engine: Engine, canvas: HTMLCanvasElement, c: SceneContent, options: SceneOptions, second: boolean): Promise<Shot> {
  const before = { ...made };
  const scene = await engine.createScene(c, { mergeStatics: false, ...options });
  const camera = engine.createCamera();
  lookAt(camera, 0, 2.2, 5, 0, 0.8, 0);
  scene.add(1, { position: [1.1, 0.1, 0], ...(second ? { materials: [2] } : {}) });
  let pixels: Uint8ClampedArray | null = null;
  for (let f = 0; f < FRAMES; f++) {
    engine.frame(scene, camera, f * 1000 * FIXED_DT);
    // tools/shot.ts takes a counter that stands still for a hang.
    harness.frame++;
    if (f === FRAMES - 1) pixels = readCanvas(canvas);
  }
  const shot = {
    pixels: pixels!, stats: engine.stats.pipelines, late: engine.stats.lateCompiles, errors: engine.stats.gpuErrors, draws: engine.stats.drawCalls,
    modules: made.modules - before.modules, pipelines: made.pipelines - before.pipelines,
  };
  scene.destroy();
  return shot;
}

/**
 * What the page shows, and what a screenshot takes: one row for each effect, with no hook, the handwritten hook and the
 * graph's from left to right.
 */
const sheet = document.createElement('canvas');
sheet.width = 3 * W; sheet.height = 3 * H;
document.body.append(sheet);

/** One scene in an engine of its own; `tile` places its last frame on the sheet. */
async function fresh(c: SceneContent, options: SceneOptions, tile?: readonly [number, number]): Promise<Shot> {
  const canvas = canvasOf();
  const engine = await engineFor(canvas);
  try {
    const shot = await draw(engine, canvas, c, options, false);
    if (tile) sheet.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(shot.pixels), W, H), tile[0] * W, tile[1] * H);
    return shot;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** Distinct colours: a black or blank readback cannot pass as two equal pictures. */
function colours(pixels: Uint8ClampedArray): number {
  const seen = new Set<number>();
  for (let i = 0; i < pixels.length; i += 4) seen.add((pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2]);
  return seen.size;
}

interface Case {
  readonly name: string;
  readonly graph: Compiled<HookDesc | ScreenHookDesc>;
  readonly hand: HookDesc | ScreenHookDesc;
  /** Other values, which must change the picture. */
  readonly other: Values;
}

const measured: Record<string, unknown> = {};

function sceneFor(name: string, hook: HookDesc | ScreenHookDesc | null, values: Values): [SceneContent, SceneOptions] {
  if (name === 'vignette') {
    return [content(null, {}, false), hook === null ? {} : { screen: hook as ScreenHookDesc, screenParams: values }];
  }
  return [content(hook?.name ?? null, values, name === 'dissolve'), hook === null ? {} : { hooks: [hook as HookDesc] }];
}

async function compare(c: Case, row: number): Promise<void> {
  const values = c.graph.values as Values;
  const plain = await fresh(...sceneFor(c.name, null, {}), [0, row]);
  const hand = await fresh(...sceneFor(c.name, c.hand, values), [1, row]);
  const graph = await fresh(...sceneFor(c.name, c.graph.hook, values), [2, row]);
  const handOther = await fresh(...sceneFor(c.name, c.hand, c.other));
  const graphOther = await fresh(...sceneFor(c.name, c.graph.hook, c.other));
  const same = diffImages(graph.pixels, hand.pixels, W), otherSame = diffImages(graphOther.pixels, handOther.pixels, W);
  const effect = diffImages(graph.pixels, plain.pixels, W), moved = diffImages(graph.pixels, graphOther.pixels, W);
  check(`${c.name}: graph equals handwritten`, same.pixels === 0, same);
  check(`${c.name}: graph equals handwritten at other values`, otherSame.pixels === 0, otherSame);
  check(`${c.name}: the hook changes the picture`, effect.pixels > 500, { pixels: effect.pixels });
  check(`${c.name}: the values change the picture`, moved.pixels > 500, { pixels: moved.pixels });
  check(`${c.name}: the picture has content`, colours(graph.pixels) > 50, { colours: colours(graph.pixels) });
  const cost = (s: Shot) => `${s.stats}/${s.pipelines}/${s.modules}/${s.draws}`;
  check(`${c.name}: pipelines, modules and draws equal`, cost(graph) === cost(hand), { graph: cost(graph), hand: cost(hand), plain: cost(plain) });
  const all = [plain, hand, graph, handOther, graphOther];
  check(`${c.name}: no late compile or GPU error`, all.every((s) => s.late === 0 && s.errors === 0), { late: all.map((s) => s.late).join(), errors: all.map((s) => s.errors).join() });
  measured[c.name] = {
    differing: same.pixels, maxDiff: same.maxDiff, differingOther: otherSame.pixels, maxDiffOther: otherSame.maxDiff,
    'statsPipelines/createdPipelines/createdModules/draws': { plain: cost(plain), hand: cost(hand), graph: cost(graph) },
    chars: { graph: c.graph.hook.wgsl.length, hand: c.hand.wgsl.length },
  };
}

/**
 * One engine loads four scenes, each with two materials: a graph, the same again (what loading any scene creates), the
 * same graph with other values, and a graph with a literal in place of a param.
 */
async function sharing(): Promise<void> {
  const canvas = canvasOf();
  const engine = await engineFor(canvas);
  try {
    const scene = async (g: Compiled<HookDesc>, amount: number): Promise<Shot & { labels: string[] }> => {
      labels.length = 0;
      const second = { ...(g.values as Values), ...(g.hook.params && 'amount' in g.hook.params ? { amount } : {}) };
      const shot = await draw(engine, canvas, content(g.hook.name, g.values as Values, true, second), { hooks: [g.hook] }, true);
      return { ...shot, labels: [...labels] };
    };
    const a = dissolveGraph(), b = dissolveGraph(param('amount', 'f32', 0.3)), literal = dissolveGraph(float(0.6));
    const first = await scene(a, 0.55), again = await scene(a, 0.55), values = await scene(b, 0.8), baked = await scene(literal, 0);
    const rows = [first, again, values, baked].map((s) => ({ statsPipelines: s.stats, createdPipelines: s.pipelines, createdModules: s.modules, labels: s.labels }));
    const report = { made: JSON.stringify(rows) };
    check('other values make the same hook', b.hook.name === a.hook.name, { a: a.hook.name, b: b.hook.name });
    // The second scene an engine loads may add pipelines of the engine's own; the third, with other values, adds nothing.
    check('other values add no pipeline and no module', values.stats === again.stats && values.pipelines === 0 && values.modules === 0, report);
    check('other values change the picture', diffImages(again.pixels, values.pixels, W).pixels > 500, {});
    check('a literal is another hook with pipelines of its own', baked.stats > values.stats && baked.pipelines > values.pipelines, report);
    check('sharing: no late compile or GPU error', [first, again, values, baked].every((s) => s.late === 0 && s.errors === 0), {});
    measured.sharing = rows;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** Mean milliseconds to build and compile the three graphs, after a warm-up. */
function buildTimes(): void {
  const times: Record<string, number> = {};
  for (const [name, make] of [['dissolve', dissolveGraph], ['wind', windGraph], ['vignette', vignetteGraph]] as const) {
    for (let i = 0; i < 100; i++) make();
    const start = performance.now();
    for (let i = 0; i < 500; i++) make();
    times[name] = Math.round((performance.now() - start) / 500 * 1000) / 1000;
  }
  measured.buildMs = times;
}

/** The GPU the run used, as the browser names it. */
async function gpuName(): Promise<string> {
  if (BACKEND === 'webgpu') {
    const info = (await navigator.gpu.requestAdapter())?.info;
    return `${info?.vendor} ${info?.architecture} ${info?.description}`.trim();
  }
  const gl = document.createElement('canvas').getContext('webgl2')!;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
}

async function main(): Promise<void> {
  measured.gpu = await gpuName();
  buildTimes();
  await compare({ name: 'dissolve', graph: dissolveGraph(), hand: DISSOLVE_HAND, other: { ...(dissolveGraph().values as Values), amount: 0.65 } }, 0);
  await compare({ name: 'wind', graph: windGraph(), hand: WIND_HAND, other: { ...(windGraph().values as Values), strength: 0.1 } }, 1);
  await compare({ name: 'vignette', graph: vignetteGraph(), hand: VIGNETTE_HAND, other: { ...(vignetteGraph().values as Values), saturation: 1, strength: 0.2 } }, 2);
  await sharing();
  harness.stats.measured = JSON.stringify(measured);
  finishChecks();
  // tools/shot.ts counts frames after the page is ready.
  const idle = (): void => { harness.frame++; requestAnimationFrame(idle); };
  idle();
}

main().catch((e: unknown) => { harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); harness.ready = true; });
