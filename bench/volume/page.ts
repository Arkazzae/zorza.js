import { createEngine, type Engine, type Scene, type Tier } from '../../src/engine.ts';
import { frames, harness, readCanvas } from '../../examples/lifecycle/harness.ts';
import { installGpuTimer } from '../harness/gpu-timer.ts';
import { extend, type Extension } from './extensions.ts';
import { backdrop, makeField, reference, slices, type Workload } from './field.ts';

function rgbRmse(actual: Uint8ClampedArray, expected: Uint8ClampedArray): number {
  let total = 0;
  for (let i = 0; i < actual.length; i += 4) {
    total += (actual[i] - expected[i]) ** 2 + (actual[i + 1] - expected[i + 1]) ** 2 + (actual[i + 2] - expected[i + 2]) ** 2;
  }
  return Math.sqrt(total / (actual.length * 0.75));
}

async function glElapsed(gl: WebGL2RenderingContext, paint: (frame: number) => void): Promise<number[]> {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) throw new Error('WebGL 2 hardware elapsed queries unavailable');
  const queries: WebGLQuery[] = [];
  let tick = 0;
  try {
    await frames(() => {
      const query = gl.createQuery();
      if (!query) throw new Error('Unable to allocate WebGL timer query');
      queries.push(query);
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      paint(tick);
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      return ++tick < 24;
    });
    let poll = 0;
    await frames(() => ++poll < 120 && queries.some(query => !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)));
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) return [];
    return queries.flatMap(query => gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)
      ? Number(gl.getQueryParameter(query, gl.QUERY_RESULT)) / 1e6 : []);
  } finally {
    for (const query of queries) gl.deleteQuery(query);
  }
}

function initialize(scene: Scene): Scene {
  scene.clearColor.fill(0);
  scene.envIntensity = 0;
  return scene;
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  const workload: Workload = params.get('workload') === 'smoke' ? 'smoke' : 'cloud';
  const lane = params.get('lane') ?? 'volume';
  const extension = params.get('extension') as Extension | null;
  const count = Number(params.get('slices') ?? 24);
  if (!Number.isSafeInteger(count) || count < 1 || count > 192) throw new Error('slice count must be between 1 and 192');
  const qualityOnly = params.has('quality');
  const tier = (params.get('tier') ?? 'medium') as Tier;
  const canvas = document.querySelector('canvas')!;
  canvas.width = Number(params.get('width') ?? 1920);
  canvas.height = Number(params.get('height') ?? 1080);
  const timer = backend === 'webgpu' && !qualityOnly ? installGpuTimer() : null;
  if (timer) timer.captureViews = false;
  // Compare both paths in RGBA16F so compact HDR precision does not bias the slice stack.
  const engine: Engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60, transparent: true, timestamps: false });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.toneMapper = 'none';
  engine.post.renderScale = 1;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [0, 0, 9], target: [0, 0, 0], projection: 'orthographic', height: 6, near: 0.1, far: 30 });
  const field = makeField(workload), stage = backdrop(workload);

  const baseline = initialize(await engine.createScene(stage));
  let background: Uint8ClampedArray | undefined;
  if (qualityOnly) {
    engine.frame(baseline, camera, 0);
    background = readCanvas(canvas);
  }
  const geometry = lane === 'slices' ? slices(stage, field, count) : null;
  const extra = extension ? extend(stage, field, extension, lane) : null;
  const scene = extra ? initialize(await engine.createScene(extra.content, {
    volumes: extra.volume ? [extra.volume] : [], lightCulling: extra.clustered ? 'clustered' : 'flat',
  })) : geometry ? initialize(await engine.createScene(geometry.content))
    : lane === 'volume' ? initialize(await engine.createScene(stage, { volumes: [field.volume] })) : baseline;
  const handles = geometry ? Array.from({ length: count }, (_, i) =>
    scene.spawn(geometry.mesh, { position: geometry.position(i), materials: [geometry.originalCount + i] })) : [];
  if (scene !== baseline) baseline.destroy();

  let totalDensityBytes = 0, framesWithWrongBytes = 0, firstLateCompiles = 0, frameNumber = 0, priorPhase = -1;
  function paint(frame: number): void {
    const phase = frame % field.fields.length;
    const before = engine.stats.uploadBytes;
    if ((lane === 'volume' || extra?.volume) && workload === 'smoke') {
      scene.writeVolume(0, field.fields[phase]);
      const bytes = engine.stats.uploadBytes - before;
      totalDensityBytes += bytes;
      if (bytes !== field.fields[phase].byteLength) framesWithWrongBytes++;
    }
    if (geometry && phase !== priorPhase) {
      const first = geometry.originalCount + phase * count;
      for (let i = 0; i < handles.length; i++) scene.setMaterial(handles[i], first + i);
    }
    priorPhase = phase;
    engine.frame(scene, camera, frameNumber * (1000 / 60));
    if (frameNumber++ === 0) firstLateCompiles = engine.stats.lateCompiles;
  }

  const errors: number[] = [];
  let timings: readonly number[] = [];
  if (qualityOnly) {
    for (let phase = 0; phase < field.fields.length; phase++) {
      paint(phase);
      const pixels = readCanvas(canvas);
      errors.push(rgbRmse(pixels, reference(field, background!, canvas.width, canvas.height, camera.height, phase)));
    }
  } else {
    let warmup = 0;
    await frames(() => { paint(warmup); return ++warmup < 24; });
    if (timer?.available) {
      timer.beginWindow();
      let frame = 0;
      await frames(() => {
        timer.beginFrame(frame);
        paint(frame);
        timer.endFrame();
        return ++frame < 24;
      });
      await timer.drain();
      timings = timer.busy;
    } else if (backend === 'webgl2') {
      const gl = canvas.getContext('webgl2')!;
      timings = await glElapsed(gl, paint);
    }
    if (timings.length !== 24) throw new Error(`expected 24 valid hardware GPU timestamps, found ${timings.length}`);
  }
  const sorted = [...timings].sort((a, b) => a - b);
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  harness.stats.volume = {
    workload, lane, backend: engine.backend, glRenderer, tier, extension, clustered: engine.stats.clustered, count: geometry ? count : null,
    rmse: errors.length ? Math.max(...errors) : null, errors,
    gpuMs: sorted.length ? (sorted[11] + sorted[12]) * 0.5 : null, gpuSamples: timings,
    passes: timer?.passFrame?.passes.map(pass => ({ label: pass.label, startMs: pass.startMs, endMs: pass.endMs })) ?? [],
    densityBytesPerFrame: totalDensityBytes / frameNumber, framesWithWrongBytes, firstLateCompiles,
    draws: engine.stats.draws, gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles,
    targetBytes: engine.stats.targetBytes,
  };
  if (engine.stats.gpuErrors || engine.stats.lateCompiles || framesWithWrongBytes) {
    throw new Error(`unexpected volume errors: ${JSON.stringify(harness.stats.volume)}`);
  }
  paint(0);
  harness.ready = true;
  function tick(): void { harness.frame++; requestAnimationFrame(tick); }
  requestAnimationFrame(tick);
}

void main().catch(problem => { harness.error = problem instanceof Error ? problem.message : String(problem); });
