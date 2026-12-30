// The audit page, one scene and one backend per load (docs/development/experiments/pipeline-and-batching-audit.md).
//   ?scene=<name>&backend=webgpu|webgl2&mode=count|time[&direct=1][&file=<pack url>]
// count: the devtools (shader inspector, frame debugger) and taps.ts are attached; nothing here is timed.
// time: no tool is attached; load and frame times, and a hash of the canvas at the sample frames.

import { createEngine, type Engine, type Scene } from '../../src/engine.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import { readCanvas } from '../../src/devtools/read-canvas.ts';
import type { FrameDebugger, FrameRecording, ShaderInspector } from '../../src/devtools/index.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import type { DemoScene } from '../../examples/shared/content.ts';
import { parseManifest } from '../tracks/manifest.ts';
import { openPlayer, settle } from '../tracks/player.ts';
import { TRACKS, type TrackName } from '../tracks/scenes.ts';

const params = new URLSearchParams(location.search);
const sceneName = params.get('scene') ?? 'materials';
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const counting = (params.get('mode') ?? 'count') === 'count';
const direct = params.get('direct') === '1';
const state = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown> };
Object.assign(globalThis, { __zorza: state });

const WIDTH = 1280, HEIGHT = 720;
const round = (v: number): number => Math.round(v * 100) / 100;
const median = (v: number[]): number | null => (v.length ? round([...v].sort((a, b) => a - b)[v.length >> 1]) : null);
const frame = (): Promise<number> => new Promise(requestAnimationFrame);

/** FNV-1a. */
function hash(data: Uint8Array | Uint8ClampedArray): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data[i], 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

interface Loaded {
  readonly canvas: HTMLCanvasElement;
  readonly engine: Engine;
  readonly scene: Scene;
  readonly camera: Camera;
  /** Path length; draw takes 0 … length − 1 in order. */
  readonly length: number;
  /** Frames the frame debugger records and the pictures are hashed at. */
  readonly samples: readonly number[];
  draw(i: number): void;
}

interface Hooks {
  engine(engine: Engine): void;
  materials(materials: readonly MaterialDesc[]): void;
  /** Around createScene alone. */
  loading(): void;
  loaded(): void;
}

const VIEWER: Record<string, () => Promise<(engine: Engine) => Promise<DemoScene>>> = {
  materials: async () => { const m = await import('../../examples/shared/scene-materials.ts'); return () => m.buildMaterialsScene(); },
  sun: async () => { const m = await import('../../examples/shared/scene-sun.ts'); return () => m.buildSunScene(); },
  shadows: async () => { const m = await import('../../examples/shared/scene-shadows.ts'); return () => m.buildShadowsScene(); },
  glass: async () => { const m = await import('../../examples/shared/scene-glass.ts'); return () => m.buildGlassScene(); },
  particles: async () => { const m = await import('../../examples/shared/scene-particles.ts'); return () => m.buildParticlesScene(); },
  pack: async () => {
    const m = await import('../../examples/shared/scene-pack.ts');
    return engine => m.buildPackScene(new URL(params.get('file') ?? './sample.bin', location.href).href, { models: 0, meshes: 0, warnings: [] }, engine.caps);
  },
};

async function openViewer(hooks: Hooks): Promise<Loaded> {
  const load = new Map(Object.entries(VIEWER)).get(sceneName);
  if (!load) throw new Error(`unknown viewer scene ${sceneName}`);
  const builder = await load();
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  canvas.width = WIDTH; canvas.height = HEIGHT;
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60, timestamps: !counting, onError: fail });
  engine.resize(WIDTH, HEIGHT, 1);
  hooks.engine(engine);
  const demo = await builder(engine);
  hooks.materials(demo.content.materials ?? []);
  engine.post.directOutput = direct;
  hooks.loading();
  const scene = await engine.createScene(demo.content, demo.options);
  hooks.loaded();
  demo.setup(scene);
  Object.assign(engine.post, demo.post ?? {}, { dynamicResolution: false, adaptBrighter: 1e4, adaptDarker: 1e4 });
  const camera = engine.createCamera();
  return {
    canvas, engine, scene, camera, length: 240, samples: [0, 120, 239],
    draw(i) {
      engine.post.grainSeed = i;
      demo.shotCamera(camera, i);
      demo.update(scene, i / 60, 1 / 60);
      engine.frame(scene, camera, i * 1000 / 60);
    },
  };
}

async function openTrack(hooks: Hooks): Promise<Loaded> {
  const manifest = parseManifest(await (await fetch(`../tracks/manifests/${sceneName}.json`)).text());
  const size = Number(params.get('size') ?? (sceneName === 'forest1m' ? 0.1 : 1));
  const player = await openPlayer(manifest, {
    backend, size, width: WIDTH, height: HEIGHT, timestamps: !counting, directOutput: direct,
    onEngine: hooks.engine,
    onContent: content => { hooks.materials(content.materials ?? []); hooks.loading(); },
    onScene: hooks.loaded,
  });
  const events = manifest.events.map(e => e.from);
  const samples = [...new Set([0, ...events, manifest.frames.length - 1])].sort((a, b) => a - b).slice(0, 5);
  // The temporal resolve loads on its first frames; both kinds of run start from the same history.
  await settle(player);
  return {
    canvas: player.canvas, engine: player.engine, scene: player.scene, camera: player.camera,
    length: manifest.frames.length, samples, draw: i => player.draw(i),
  };
}

function fail(message: string): void {
  state.error = message;
  console.error(message);
}

/** Draws of one kind of pass over the sampled frames. */
function emptyGroup() {
  return {
    frames: 0, draws: 0, instances: 0, perDraw: {} as Record<string, number>, breaks: {} as Record<string, number>,
    /** Breaks at the first draw of a bundle: no sort can join across it. */
    bundleStarts: {} as Record<string, number>,
    /** Within one bundle or pass: state changes beyond the fewest its distinct states need. */
    excessPipeline: 0, excessBindings: 0,
    /** Draws whose pipeline, bind group and geometry another draw of the same bundle or pass also has. */
    mergeable: 0,
    /** The same without the bind group: a depth-only draw of an opaque caster reads no material texture. */
    mergeableAcrossMaterials: 0,
  };
}

const bucket = (n: number): string => (n <= 1 ? '1' : n <= 4 ? '2-4' : n <= 16 ? '5-16' : n <= 64 ? '17-64' : n <= 256 ? '65-256' : '257+');

function tally(groups: Record<string, ReturnType<typeof emptyGroup>>, recording: FrameRecording): void {
  const seen = new Set<string>();
  for (const pass of recording.passes) {
    if (!pass.draws.length) continue;
    const kind = pass.main ? 'main' : /shadow/i.test(pass.label) || pass.draws[0].pipeline.label?.startsWith('shadow') ? 'shadow' : 'other';
    const g = groups[kind] ??= emptyGroup();
    seen.add(kind);
    // One run of draws that a sort may reorder: a bundle, or the pass's own draws.
    let segment: typeof pass.draws = [];
    const close = (): void => {
      const pipelines = new Set<string>(), bindings = new Set<string>(), states = new Set<string>(), shapes = new Set<string>();
      let pc = 0, bc = 0, lp = '', lb = '';
      for (const d of segment) {
        const p = d.pipeline.label ?? '', b = JSON.stringify(d.bindings.filter(x => x.group === 1 || recording.backend === 'webgl2').map(x => x.entries?.map(e => `${e.kind}:${e.label}`) ?? x.label));
        pipelines.add(p); bindings.add(b);
        const shape = `${p}|${d.object?.mesh}|${d.object?.submesh}|${d.indexCount}|${d.vertexCount}`;
        states.add(`${b}|${shape}`);
        shapes.add(shape);
        if (p !== lp) pc++;
        if (b !== lb) bc++;
        lp = p; lb = b;
      }
      g.excessPipeline += pc - pipelines.size;
      g.excessBindings += bc - bindings.size;
      // Fullscreen passes have no object to merge.
      if (segment[0]?.object) {
        g.mergeable += segment.length - states.size;
        g.mergeableAcrossMaterials += segment.length - shapes.size;
      }
      segment = [];
    };
    for (const d of pass.draws) {
      const boundary = segment.length > 0 && segment[segment.length - 1].bundle !== d.bundle;
      if (boundary) close();
      const reason = d.batchBreak ?? 'first';
      const into = d.bundle !== null && segment.length === 0 ? g.bundleStarts : g.breaks;
      into[reason] = (into[reason] ?? 0) + 1;
      segment.push(d);
      g.draws++;
      g.instances += d.instanceCount ?? 0;
      const k = bucket(d.instanceCount ?? 0);
      g.perDraw[k] = (g.perDraw[k] ?? 0) + 1;
    }
    close();
  }
  for (const k of seen) groups[k].frames++;
}

async function count(): Promise<void> {
  const { installTaps } = await import('./taps.ts');
  const tools = await import('../../src/devtools/index.ts');
  const taps = installTaps();
  const inspector: ShaderInspector = tools.inspectShaders();
  let debug: FrameDebugger | null = null;
  let loadUploads = { bytes: 0, calls: 0 };
  const open = TRACKS.includes(sceneName as TrackName) ? openTrack : openViewer;
  const loaded = await open({
    engine(engine) { inspector.attach(engine); debug = tools.createFrameDebugger(engine); },
    materials(materials) { inspector.declare(sceneName, { materials, fog: null }); },
    loading() { taps.take(); },
    loaded() { loadUploads = taps.take(); },
  });
  const frames: FrameDebugger = debug!;
  const groups: Record<string, ReturnType<typeof emptyGroup>> = {};
  const trust: { frame: number; sceneDraws: number; engineDrawCalls: number | null; complete: boolean; unavailable: string[] }[] = [];
  const steady: number[] = [], steadyCalls: number[] = [];
  let first = { bytes: 0, calls: 0 };
  // A track has drawn frame 0 while it settled, so its "first frame" is the first after a cut.
  taps.take();
  for (let i = 0; i < loaded.length; i++) {
    await frame();
    state.frame = i;
    if (loaded.samples.includes(i)) {
      const { recording } = frames.capture(() => loaded.draw(i));
      tally(groups, recording);
      const gaps = new Set(recording.unavailable);
      for (const p of recording.passes) {
        for (const u of p.unavailable) gaps.add(u);
        for (const d of p.draws) for (const u of d.unavailable) gaps.add(u);
      }
      trust.push({ frame: i, sceneDraws: recording.totals.sceneDraws, engineDrawCalls: recording.totals.engineDrawCalls, complete: recording.totals.complete, unavailable: [...gaps] });
      const u = taps.take();
      if (i === 0) first = u;
    } else {
      loaded.draw(i);
      const u = taps.take();
      if (i > 30) { steady.push(u.bytes); steadyCalls.push(u.calls); }
    }
  }
  const report = inspector.report();
  const events = report.events.filter(e => e.kind !== 'module');
  const isDrawn = (e: (typeof events)[number]): boolean => (e.backend === 'webgpu' ? taps.drawn.has(e.key) : e.firstUse !== null);
  const byCategory: Record<string, { built: number; drawn: number }> = {};
  const byFeature: Record<string, { built: number; drawn: number }> = {};
  for (const e of events) {
    for (const [table, names] of [[byCategory, [e.traits.category]], [byFeature, e.traits.category === 'forward' ? e.traits.features : []]] as const) {
      for (const n of names) {
        const row = table[n] ??= { built: 0, drawn: 0 };
        row.built++;
        if (isDrawn(e)) row.drawn++;
      }
    }
  }
  const s = loaded.engine.stats;
  const requested = events.map(e => e.requestedMs), built = events.map(e => e.builtMs ?? e.requestedMs);
  state.stats = {
    scene: sceneName, backend: loaded.engine.backend, mode: 'count', direct,
    pipelines: {
      built: events.length, engineCounts: s.pipelines, drawn: events.filter(isDrawn).length, compute: taps.compute,
      modules: report.events.length - events.length, byCategory, byFeature,
      unused: events.filter(e => !isDrawn(e)).map(e => e.key),
      // The inspector's own answer to "never used", for comparison with the draws the taps saw.
      inspectorNeverUsed: events.filter(e => e.firstUse === null && !e.usedAtLoad).length,
      // Where the two disagree, by key.
      inspectorUsedOnly: events.filter(e => e.firstUse !== null && !isDrawn(e)).map(e => e.key),
      drawnOnly: events.filter(e => e.firstUse === null && !e.usedAtLoad && isDrawn(e)).map(e => e.key),
      late: report.late.map(v => v.event.key), lateCompiles: s.lateCompiles,
      unexpected: report.unexpected.map(v => ({ key: v.event.key, reason: v.reason, nearest: v.nearest })),
      unprepared: report.unprepared, coverage: report.coverage,
      buildWindowMs: events.length ? round(Math.max(...built) - Math.min(...requested)) : 0,
    },
    groups, trust,
    uploads: { load: loadUploads, first, steadyBytes: median(steady), steadyCalls: median(steadyCalls) },
    stats: { drawCalls: s.drawCalls, triangles: s.triangles, staticDraws: s.staticDraws, dynamicDraws: s.dynamicDraws, gpuErrors: s.gpuErrors },
  };
  frames.detach();
  inspector.stop();
}

async function time(): Promise<void> {
  // Pipeline requests to the last one built: a wrapper of two calls a pipeline, and nothing per frame.
  let requests = 0, begin = Infinity, end = 0;
  const proto = (globalThis as any).GPUDevice?.prototype, create = proto?.createRenderPipelineAsync;
  if (create) proto.createRenderPipelineAsync = function (this: GPUDevice, d: GPURenderPipelineDescriptor) {
    requests++;
    begin = Math.min(begin, performance.now());
    return create.call(this, d).then((p: GPURenderPipeline) => { end = Math.max(end, performance.now()); return p; });
  };
  let loadStart = 0, loadMs = 0, atLoad = 0;
  const open = TRACKS.includes(sceneName as TrackName) ? openTrack : openViewer;
  const loaded = await open({
    engine() {}, materials() {},
    loading() { loadStart = performance.now(); atLoad = requests; },
    loaded() { loadMs = performance.now() - loadStart; },
  });
  const pictures: Record<string, string> = {};
  const cpu: number[] = [], gpu: number[] = [];
  for (let i = 0; i < loaded.length; i++) {
    await frame();
    state.frame = i;
    const start = performance.now();
    loaded.draw(i);
    if (i > 30) cpu.push(performance.now() - start);
    if (loaded.samples.includes(i)) pictures[i] = hash(readCanvas(loaded.canvas).data);
    const s = loaded.engine.stats;
    if (i > 30 && s.gpuMs.total > 0) gpu.push(s.gpuMs.total);
  }
  const s = loaded.engine.stats;
  state.stats = {
    scene: sceneName, backend: loaded.engine.backend, mode: 'time', direct,
    loadMs: round(loadMs), sceneBuildMs: round(s.sceneBuildMs), pipelines: s.pipelines, pipelineRequests: requests - atLoad,
    pipelineWindowMs: end > 0 ? round(end - begin) : null, cpuMs: median(cpu), gpuMs: median(gpu), drawCalls: s.drawCalls,
    lateCompiles: s.lateCompiles, gpuErrors: s.gpuErrors, pictures,
  };
}

(counting ? count() : time()).catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack}` : String(e)))
  .finally(() => {
  state.ready = true;
  // tools/shot.ts takes a frame counter that keeps advancing for a live page.
  const tick = (): void => { state.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
});
