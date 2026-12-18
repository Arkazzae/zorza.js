// Benchmark page. URL parameters:
//   engine=zorza|three-webgpu|three-webgl|babylon-webgpu|babylon-webgl|playcanvas-webgpu|playcanvas-webgl|null
//   scene=static10k|instances100k|skinned200|lights500|anchors|physics-render|glass|load   w=1920 h=1080
//   file=<url>  (scene=load) content to load; merge=0 (static10k) every static drawn on its own
//   count=1 or glass=0 select single-sphere or opaque variants of the glass scene
//   ibl=1  enable the same fixed HDR environment in each rendering adapter
//   fog=1  add exp² fog to the static10k flight
//   scene=stream  load 16 assets while the camera flies along a road
//   scene=ambient  hemisphere and HDR lighting, with hemi=0 / ibl=0 control cases
//   scene=shadows  directional cascades and spot shadows, shadows=0 disables their maps
//   scene=post  static10k with bloom and depth of field, with bloom=0 / dof=0 controls
//
// The harness owns the frame loop for every engine (one render per
// requestAnimationFrame), drives all simulation from the frame index, and
// exposes globalThis.__bench for tools/bench.ts:
//   ready, error, frame, info, setup   state
//   run(n, { gpu }) → Promise<RunResult>   record the next n frames
//   runTo(frame)  → Promise                 run until `frame` has rendered, then pause
//   renderAt(frame) → Promise               pause, render that frame again out of order (the
//                                           scenes are a function of the frame index; twice, for
//                                           engines that apply some state a frame late), flush
//   health()      → device / context loss and GPU errors so far, frame index
//   calibrate()   → Promise<{ cpuMs, gpuMs }>  fixed reference workloads (loop paused)
//   pause(), resume()
// Fixed scenes keep the frame loop allocation-free. The stream schedules its own I/O.

import { installGpuTimer, type GpuTimer, type PassFrame } from './gpu-timer.ts';
import { installGpuApiTimer } from './gpu-api-timer.ts';
import { installHealthWatch } from './health.ts';
import { calibrate } from './calibrate.ts';
import { checkAnchorLabels } from './check-anchor-labels.ts';
import { createStreamFlight } from './stream-flight.ts';
import { checkChurnFrame } from '../shared/churn.ts';
import { checkS5Frame } from '../shared/closed-form-particles.ts';
import { buildScene, frameArrays } from '../shared/scenes.ts';
import { BENCH_IBL } from '../shared/lighting.ts';
import { LOAD_CAMERA, LOAD_FRAME, LOAD_SCENE } from '../shared/load-scene.ts';
import { STREAM_SCENE, streamCamera, streamTileName } from '../shared/stream-scene.ts';
import { GLASS_SCENE, glassAssetName, glassCamera } from '../shared/glass-scene.ts';
import type { CameraPose, FrameArrays, Scene } from '../shared/types.ts';
import type { Adapter, LoadTimings } from './adapter.ts';

// Before any engine module is loaded, so every device gets timestamp queries
// and every device or WebGL context is watched for loss.
const params = new URLSearchParams(location.search);
const gpuTimer = installGpuTimer();
const gpuApiTimer = installGpuApiTimer();
const health = installHealthWatch();
const census = params.get('census') === '1' && typeof GPUDevice !== 'undefined' ? await import('./census.ts') : null;
const resources = census?.trackGpuResources();
const gpuWork = census?.trackGpuWork();

// The interface between this harness and an engine's adapter is the module's `createAdapter(): Adapter` (./adapter.ts)
// with the Scene and FrameArrays it hands over (../shared/types.ts), and nothing else. A --zorza-tree row loads its own
// checkout's Zorza adapter (tools/bench/trees.ts), so the short qualification draws v0.7.2 through v0.7.2's adapter
// inside this harness: keep the export, the Adapter interface and those types as v0.7.2 has them, or extend them only
// with optional members.
const MODULES: Record<string, string> = {
  null: '../adapters/null.js',
  zorza: '../adapters/zorza.js',
  // The census's split build of the Zorza bundle (tools/bench/bundles.ts splitCensus), to check in a browser what a
  // start downloads: build it with --scenes bundle.
  'zorza-split': '../bundles/zorza-split/zorza.js',
  'three-webgpu': '../bundles/three-webgpu.js',
  'three-webgl': '../bundles/three-webgl.js',
  'babylon-webgpu': '../bundles/babylon-webgpu.js',
  'babylon-webgl': '../bundles/babylon-webgl.js',
  'playcanvas-webgpu': '../bundles/playcanvas-webgpu.js',
  'playcanvas-webgl': '../bundles/playcanvas-webgl.js',
};

interface RunResult {
  frames: number;
  firstFrame: number;
  /** Per-frame ms. */
  update: number[];
  sync: number[];
  render: number[];
  /** requestAnimationFrame timestamps of the recorded frames. */
  stamps: number[];
  wallMs: number;
  gpu: {
    span: number[]; busy: number[]; sum: number[]; skipped: number; skippedReasons: GpuTimer['skippedReasons'];
    passes: number; passFrame: PassFrame | null;
  } | null;
  gpuApi: { getCurrentTexture: number[]; queueSubmit: number[]; getCurrentTextureCalls: number; queueSubmitCalls: number } | null;
}

const engineId = params.get('engine') ?? 'null';
const sceneName = params.get('scene') ?? 'instances100k';
const width = Number(params.get('w') ?? 1920), height = Number(params.get('h') ?? 1080);

const bench = {
  ready: false,
  error: null as string | null,
  frame: 0,
  engine: engineId,
  scene: sceneName,
  info: null as unknown,
  setup: {} as Record<string, number>,
  load: null as (LoadTimings & { firstFrame: number; resources: unknown }) | null,
  crossOriginIsolated: globalThis.crossOriginIsolated === true,
  gpuTimer: false,
  canvas: { width: 0, height: 0 },
  run, runTo, renderAt, pause, resume,
  health: () => ({ ...health, frame: bench.frame }),
  census() {
    const memory = resources?.();
    return memory ? { ...memory, ...gpuWork?.read() } : null;
  },
  /** Reference CPU and GPU workloads (bench/harness/calibrate.ts); call with the loop paused. */
  calibrate: (): ReturnType<typeof calibrate> => { pause(); return calibrate(); },
  async checkOpticalReference() {
    pause();
    const { checkOpticalWebGpu } = await import('../quality/check-optical-webgpu.ts');
    return checkOpticalWebGpu();
  },
  streaming() {
    return flight ? {
      ...flight.report(),
      at: performance.now(),
      resources: performance.getEntriesByType('resource').filter(entry => /\/stream-assets\//.test(entry.name)).map(entry => ({
        file: new URL(entry.name).pathname, bytes: (entry as PerformanceResourceTiming).encodedBodySize,
        start: entry.startTime, end: (entry as PerformanceResourceTiming).responseEnd,
      })),
    } : null;
  },
  adapterInfo: (): unknown => (adapter ? adapter.info() : null),
  verifyChurn(frame: number, rewind = false) {
    const stats = adapter?.info().churn;
    checkChurnFrame(stats, frame, rewind);
    return stats;
  },
  verifyS5(frame: number, soft: boolean) {
    const work = adapter?.info().closedFormParticles;
    checkS5Frame(work, frame, soft);
    return work;
  },
  /** Development aid: the adapter's engine objects, for tools/bench.ts --probe. */
  debug: (): unknown => (adapter as unknown as { debug?: unknown })?.debug,
};
(globalThis as unknown as { __bench: typeof bench }).__bench = bench;

function fail(message: string): void {
  bench.error = message;
  console.error(message);
}

const canvas = document.getElementById('c') as HTMLCanvasElement;
canvas.style.width = `${width}px`;
canvas.style.height = `${height}px`;
canvas.width = width;
canvas.height = height;

let adapter: Adapter;
window.addEventListener('pagehide', event => {
  if (event.persisted) return;
  pause();
  adapter?.destroy?.();
});
let scene: Pick<Scene, 'camera' | 'update'> | null = null;
let flight: ReturnType<typeof createStreamFlight> | null = null;
let checkLabels: (() => void) | undefined;
let arrays: FrameArrays;
const pose: CameraPose = { eye: new Float64Array(3), target: new Float64Array(3) };

// ---- frame loop ----
const CAP = 4096;
const recUpdate = new Float64Array(CAP), recSync = new Float64Array(CAP), recRender = new Float64Array(CAP), recStamp = new Float64Array(CAP);
const recGetCurrentTexture = new Float64Array(CAP), recQueueSubmit = new Float64Array(CAP);
let recTarget = 0, recCount = 0, recFirst = 0;
let recDone: (() => void) | null = null;
let stopAt = -1;
let stopDone: (() => void) | null = null;
let running = false;
let raf = 0;

function tick(ts: number): void {
  if (!running) return;
  raf = requestAnimationFrame(tick);
  const frame = ++bench.frame;
  const s = scene!;
  s.camera(frame, pose);
  gpuWork?.beginFrame(frame);
  if (gpuTimer.active) gpuTimer.beginFrame(frame);
  if (gpuApiTimer.active) {
    gpuApiTimer.getCurrentTextureMs = 0;
    gpuApiTimer.queueSubmitMs = 0;
  }
  const t0 = performance.now();
  s.update(frame, arrays);
  const t1 = performance.now();
  flight?.step(frame);
  adapter.sync(frame, pose);
  const t2 = performance.now();
  adapter.render(frame, ts);
  const t3 = performance.now();
  flight?.submitted(frame, t3);
  if (gpuTimer.active) gpuTimer.endFrame();
  gpuWork?.endFrame();
  if (recCount < recTarget) {
    recUpdate[recCount] = t1 - t0; recSync[recCount] = t2 - t1; recRender[recCount] = t3 - t2; recStamp[recCount] = ts;
    if (gpuApiTimer.active) {
      recGetCurrentTexture[recCount] = gpuApiTimer.getCurrentTextureMs;
      recQueueSubmit[recCount] = gpuApiTimer.queueSubmitMs;
    }
    if (++recCount === recTarget && recDone) recDone();
  }
  if (frame === stopAt) {
    running = false;
    cancelAnimationFrame(raf);
    if (stopDone) stopDone();
  }
}

function resume(): void {
  if (running) return;
  running = true;
  raf = requestAnimationFrame(tick);
}

function pause(): void {
  running = false;
  cancelAnimationFrame(raf);
}

async function run(n: number, opts: { gpu?: boolean; api?: boolean; summary?: boolean } = {}): Promise<RunResult | { frames: number }> {
  if (!(n > 0 && n <= CAP)) throw new Error(`run: 1..${CAP} frames`);
  gpuTimer.active = opts.gpu === true && gpuTimer.available;
  if (gpuTimer.active) gpuTimer.beginWindow();
  gpuTimer.captureViews = gpuTimer.active;
  gpuApiTimer.active = opts.api === true && !opts.gpu && !opts.summary;
  gpuApiTimer.getCurrentTextureCalls = 0;
  gpuApiTimer.queueSubmitCalls = 0;
  recCount = 0; recTarget = n; recFirst = bench.frame + 1;
  const started = performance.now();
  await new Promise<void>(ok => { recDone = ok; resume(); });
  const wallMs = performance.now() - started;
  recDone = null; recTarget = 0;
  const gpu = gpuTimer.active;
  gpuTimer.active = false;
  gpuTimer.captureViews = true;
  gpuApiTimer.active = false;
  if (gpu) { pause(); await gpuTimer.drain(); }
  // Heap window: return nothing that allocates, so the reading after it measures the frames only.
  if (opts.summary) return { frames: n };
  return {
    frames: n, firstFrame: recFirst, wallMs,
    update: Array.from(recUpdate.subarray(0, n)), sync: Array.from(recSync.subarray(0, n)),
    render: Array.from(recRender.subarray(0, n)), stamps: Array.from(recStamp.subarray(0, n)),
    gpu: gpu ? {
      span: gpuTimer.spans.slice(), busy: gpuTimer.busy.slice(), sum: gpuTimer.sums.slice(),
      skipped: gpuTimer.skipped, skippedReasons: { ...gpuTimer.skippedReasons },
      passes: gpuTimer.passesLastFrame, passFrame: gpuTimer.passFrame,
    } : null,
    gpuApi: gpuApiTimer.getCurrentTextureCalls || gpuApiTimer.queueSubmitCalls ? {
      getCurrentTexture: Array.from(recGetCurrentTexture.subarray(0, n)),
      queueSubmit: Array.from(recQueueSubmit.subarray(0, n)),
      getCurrentTextureCalls: gpuApiTimer.getCurrentTextureCalls,
      queueSubmitCalls: gpuApiTimer.queueSubmitCalls,
    } : null,
  };
}

async function runTo(frame: number): Promise<void> {
  if (bench.frame < frame) {
    stopAt = frame;
    await new Promise<void>(ok => { stopDone = ok; resume(); });
    stopDone = null; stopAt = -1;
  } else {
    pause();
    if (!flight) return;
  }
  if (flight) { await renderAt(frame); return; }
  await adapter.flush();
  checkLabels?.();
}

/**
 * Renders `frame` again after the measured windows, with the loop paused, so the
 * driver can compare it with the screenshot it took of the same frame index
 * before them: the same picture proves the engine still drew the scene at the end.
 */
async function renderAt(frame: number): Promise<void> {
  pause();
  const s = scene;
  if (!s) throw new Error('renderAt: no frame scene');
  if (flight) await flight.prepareFrame(frame);
  s.camera(frame, pose);
  s.update(frame, arrays);
  // Twice, the second time in the next animation frame: an engine may apply part of a frame's
  // state once per animation frame (three.js's WebGPU skinning does), which is normal behaviour,
  // not a failure to draw.
  for (let i = 0; i < 2; i++) {
    if (i > 0) await new Promise(ok => requestAnimationFrame(ok));
    adapter.sync(frame, pose);
    adapter.render(frame, performance.now());
    flight?.submitted(frame, performance.now());
  }
  await adapter.flush();
  checkLabels?.();
}

// ---- setup ----
async function main(): Promise<void> {
  const path = MODULES[engineId];
  if (!path) throw new Error(`unknown engine ${engineId} (have ${Object.keys(MODULES).join(', ')})`);
  const t0 = performance.now();
  const mod = await import(path) as { createAdapter(): Adapter };
  adapter = mod.createAdapter();
  const t1 = performance.now();
  const loadTimings: LoadTimings = {};
  const isGlass = sceneName === 'glass';
  const withFog = params.get('fog') === '1';
  if (withFog && sceneName !== 'static10k') throw new Error('fog=1 is a static10k scene variant');
  const fromFile = sceneName === 'load' || isGlass;
  // Comma-separated list (zorza loads several packs); each resolved against the page.
  const asset = isGlass ? `/glass-assets/${glassAssetName(params)}.${engineId === 'zorza' ? 'bin' : 'glb'}` : '/data/load.glb';
  const file = fromFile ? (params.get('file') ?? asset).split(',').map(f => new URL(f, location.href).href).join(',') : '';
  if (fromFile && !adapter.load) throw new Error(`${engineId} does not load ${sceneName} scenes`);
  if (fromFile && adapter.prefetch) adapter.prefetch(file, loadTimings);
  await adapter.init(canvas, { width, height, params });
  const t2 = performance.now();
  bench.setup.moduleMs = t1 - t0;
  bench.setup.initMs = t2 - t1;
  bench.gpuTimer = gpuTimer.available;

  if (sceneName === 'load') {
    const timings = loadTimings;
    LOAD_CAMERA(pose);
    await adapter.load!(file, timings, LOAD_SCENE);
    adapter.sync(LOAD_FRAME, pose);
    adapter.render(LOAD_FRAME, performance.now());
    timings.firstSubmit = performance.now();
    await adapter.flush();
    const firstFrame = performance.now();
    bench.load = { ...timings, firstFrame, resources: performance.getEntriesByType('resource').map(e => ({ name: e.name.replace(/^.*\//, ''), start: e.startTime, end: (e as PerformanceResourceTiming).responseEnd, bytes: (e as PerformanceResourceTiming).encodedBodySize })) };
    bench.info = adapter.info();
    bench.canvas = { width: canvas.width, height: canvas.height };
    bench.ready = true;
    return;
  }

  let skyUrl: string | null = null;
  let t3: number;
  try {
    if (isGlass) {
      arrays = frameArrays();
      scene = { camera: glassCamera, update() {} };
      t3 = performance.now();
      await adapter.load!(file, loadTimings, GLASS_SCENE);
    } else if (sceneName === 'stream') {
      const stageLoad = adapter.stageLoad?.bind(adapter);
      if (!stageLoad) throw new Error(`${engineId} does not stage streaming scenes`);
      const directory = params.get('streamDir') ?? '/stream-assets';
      const extension = engineId === 'zorza' ? 'bin' : 'glb';
      flight = createStreamFlight((tile, timings) => {
        const url = new URL(`${directory}/${streamTileName(tile)}.${extension}`, location.href).href;
        return stageLoad(url, timings, STREAM_SCENE);
      }, () => performance.now());
      arrays = frameArrays();
      scene = { camera: streamCamera, update() {} };
      t3 = performance.now();
      await flight.prepareFrame(0);
    } else {
      let s = await buildScene(sceneName, params);
      if (s.ambient && params.get('hemi') === '0') s = { ...s, ambient: undefined };
      if (s.shadowLighting && params.get('shadows') === '0') s = { ...s, shadowLighting: { ...s.shadowLighting, enabled: false } };
      const ibl = params.get('ibl');
      if (ibl === '1' || (sceneName === 'ambient' && ibl !== '0')) {
        const { makeEnvironmentSky } = await import('../gen/environment-sky.ts');
        skyUrl = URL.createObjectURL(new Blob([new Uint8Array(makeEnvironmentSky())], { type: 'application/octet-stream' }));
        s = { ...s, ibl: { ...BENCH_IBL, url: skyUrl } };
      }
      if (withFog) s = { ...s, fog: { color: [0.25, 0.3, 0.38], density: 0.008 } };
      t3 = performance.now();
      arrays = frameArrays(s);
      await adapter.build(s, arrays);
      if (s.anchors && engineId !== 'null') checkLabels = () => checkAnchorLabels(s, pose, width, height);
      scene = s;
    }
  } finally {
    if (skyUrl !== null) URL.revokeObjectURL(skyUrl);
  }
  const t4 = performance.now();
  bench.setup.sceneGenMs = t3 - t2;
  bench.setup.buildMs = t4 - t3;
  // Frame 0: initial state, rendered once so every engine has compiled what it needs.
  scene.camera(0, pose);
  scene.update(0, arrays);
  adapter.sync(0, pose);
  adapter.render(0, performance.now());
  flight?.submitted(0, performance.now());
  await adapter.flush();
  bench.setup.firstFrameMs = performance.now() - t4;
  bench.info = adapter.info();
  bench.canvas = { width: canvas.width, height: canvas.height };
  bench.ready = true;
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)));
