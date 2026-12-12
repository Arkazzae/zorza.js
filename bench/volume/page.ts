import { createEngine, type Engine, type Scene, type Tier } from '../../src/engine.ts';
import { frames, harness, readCanvas } from '../../examples/lifecycle/harness.ts';
import { installGpuTimer } from '../harness/gpu-timer.ts';
import { extend, type Extension } from './extensions.ts';
import { warmedFrameTiming } from './frame-timing.ts';
import { coldLoad } from './load.ts';
import { loadShadowReference, shadowError, SHADOW_FOV } from './shadow-quality.ts';
import { backdrop, makeField, OCCLUDER, reference, slices, type Workload } from './field.ts';

function rgbErrors(actual: Uint8ClampedArray, expected: Uint8ClampedArray, background: Uint8ClampedArray,
  width: number, height: number, cameraHeight: number) {
  let total = 0, visible = 0, visibleCount = 0, edges = 0, edgeCount = 0;
  const step = cameraHeight / height, band = step * 6;
  for (let i = 0, p = 0; i < actual.length; i += 4, p++) {
    const x = (p % width + 0.5 - width / 2) * step;
    const y = (height / 2 - Math.floor(p / width) - 0.5) * step;
    const diff = (actual[i] - expected[i]) ** 2 + (actual[i + 1] - expected[i + 1]) ** 2 + (actual[i + 2] - expected[i + 2]) ** 2;
    total += diff;
    if (expected[i] - background[i] >= 16) { visible += diff; visibleCount++; }
    const dx = Math.abs(x - OCCLUDER.x) - OCCLUDER.width * 0.5;
    const dy = Math.abs(y - OCCLUDER.y) - OCCLUDER.height * 0.5;
    if (Math.abs(Math.max(dx, dy)) <= band) { edges += diff; edgeCount++; }
  }
  return { rmse: Math.sqrt(total / (actual.length * 0.75)),
    densityRmse: Math.sqrt(visible / (visibleCount * 3)), silhouetteRmse: Math.sqrt(edges / (edgeCount * 3)),
    densityPixels: visibleCount, silhouettePixels: edgeCount };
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
  const shadowProbe = params.has('shadow-probe');
  const tier = (params.get('tier') ?? 'medium') as Tier;
  const canvas = document.querySelector('canvas')!;
  canvas.width = Number(params.get('width') ?? 1920);
  canvas.height = Number(params.get('height') ?? 1080);
  const timer = backend === 'webgpu' && !qualityOnly && !shadowProbe ? installGpuTimer() : null;
  if (timer) timer.captureViews = false;
  // Compare both paths in RGBA16F so compact HDR precision does not bias the slice stack.
  if (lane === 'godrays') {
    const module = './three-godrays-bundle.mjs';
    const { makeGodrays } = await import(module);
    const field = makeField('cloud');
    const config = extend(backdrop('cloud'), field, 'shadows', 'volume');
    const quality = qualityOnly ? await loadShadowReference() : null;
    const settings = { fov: SHADOW_FOV, scale: Number(params.get('scale') ?? 0.5), steps: Number(params.get('steps') ?? 40),
      falloff: Number(params.get('falloff') ?? 2), shadowSize: tier === 'ultra' ? 2048 : tier === 'high' ? 1024 : 512 };
    const effect = await makeGodrays(canvas, config.content, settings);
    const rows = [];
    let best = Number(params.get('density') ?? 8);
    let gpuMs: number | undefined, firstFrameMs: number | undefined;
    let warmed: Awaited<ReturnType<typeof warmedFrameTiming>> | undefined;
    if (quality) {
      let bestError = Infinity;
      let candidateEmpty: ReturnType<typeof readCanvas> | undefined;
      for (const density of [0, 0.125, 0.25, 0.5, 1, 2, 4, 8, 12, 16, 24, 32, 48, 64]) {
        effect.density(density);
        // GodraysNode updates once per Three.js animation frame.
        await frames(() => { effect.draw(); return false; });
        const pixels = readCanvas(canvas);
        if (density === 0) candidateEmpty = pixels;
        const error = shadowError(pixels, quality, candidateEmpty);
        rows.push({ ...error, density });
        if (density > 0 && error.rmse < bestError) { bestError = error.rmse; best = density; }
      }
    } else {
      effect.density(best);
      const first = performance.now();
      effect.draw();
      firstFrameMs = performance.now() - first;
      for (let i = 1; i < 10; i++) effect.draw();
      if (!timer?.available) throw new Error('Godrays needs hardware timestamp support');
      timer.beginWindow();
      let frame = 0;
      await frames(() => {
        timer.beginFrame(frame);
        effect.draw();
        timer.endFrame();
        return ++frame < 24;
      });
      await timer.drain();
      if (timer.busy.length !== 24) throw new Error(`Godrays reported ${timer.busy.length}/24 GPU timings`);
      const sorted = [...timer.busy].sort((a, b) => a - b);
      gpuMs = (sorted[11] + sorted[12]) * 0.5;
      warmed = await warmedFrameTiming(() => effect.draw());
    }
    effect.density(best);
    await frames(() => { effect.draw(); return false; });
    harness.stats.volume = { lane, backend, firstLateCompiles: 0, settings, rows, best, targetBytes: effect.targetBytes(), gpuMs,
      gpuSamples: timer?.busy ?? [], firstFrameMs, ...warmed };
    harness.ready = true;
    requestAnimationFrame(tick);
    return;
  }
  const engine: Engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60, transparent: true, timestamps: false });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.toneMapper = 'none';
  engine.post.renderScale = 1;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [0, 0, 9], target: [0, 0, 0],
    projection: extension === 'shadows' ? 'perspective' : 'orthographic', height: 6, fovY: SHADOW_FOV, near: 0.1, far: 30 });
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  if (params.has('storage')) {
    const result = await coldLoad(engine, camera, canvas, lane, params.has('pack-stream'));
    harness.stats.volume = { ...result, backend: engine.backend, glRenderer, firstLateCompiles: engine.stats.lateCompiles };
    harness.ready = true;
    requestAnimationFrame(tick);
    return;
  }
  const field = makeField(workload), stage = backdrop(workload);

  const baseline = initialize(await engine.createScene(stage));
  let background: Uint8ClampedArray | undefined;
  if (qualityOnly) {
    engine.frame(baseline, camera, 0);
    background = readCanvas(canvas);
  }
  const geometry = lane === 'slices' ? slices(stage, field, count) : null;
  const extra = extension ? extend(stage, field, extension, lane) : null;
  const volume = extra ? extra.volume : lane === 'volume' ? field.volume : undefined;
  const liveDensity = volume !== undefined && workload === 'smoke' && !extension?.startsWith('glass');
  const descriptor = liveDensity ? { ...volume, density: undefined } : lane === 'empty' ? undefined : volume;
  const scene = extra || volume ? initialize(await engine.createScene(extra?.content ?? stage, {
    volumes: descriptor ? [descriptor] : [], lightCulling: extra?.clustered ? 'clustered' : 'flat',
  })) : geometry ? initialize(await engine.createScene(geometry.content)) : baseline;
  const handles = geometry ? Array.from({ length: count }, (_, i) =>
    scene.spawn(geometry.mesh, { position: geometry.position(i), materials: [geometry.originalCount + i] })) : [];
  if (scene !== baseline) baseline.destroy();

  const densityUploads = scene.internal.volumes;
  let totalDensityBytes = 0, framesWithWrongBytes = 0, firstLateCompiles = 0, frameNumber = 0, priorPhase = -1;
  function paint(frame: number): void {
    const phase = frame % field.fields.length;
    if (liveDensity) {
      // The frame counter also includes instance, material and other texture uploads.
      const before = densityUploads!.uploadBytes;
      scene.writeVolume(0, field.fields[phase]);
      const bytes = densityUploads!.uploadBytes - before;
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

  if (shadowProbe) {
    paint(0);
    const picture = params.has('shadow-compare') ? readCanvas(canvas) : undefined;
    const comparison = picture ? shadowError(picture, await loadShadowReference()) : undefined;
    if (comparison) paint(0);
    harness.stats.volume = { lane, backend: engine.backend, firstLateCompiles, glRenderer, comparison };
    harness.ready = true;
    requestAnimationFrame(tick);
    return;
  }
  const errors: ReturnType<typeof rgbErrors>[] = [];
  let timings: readonly number[] = [];
  let firstFrameMs: number | undefined;
  let warmed: Awaited<ReturnType<typeof warmedFrameTiming>> | undefined;
  if (qualityOnly) {
    for (let phase = 0; phase < field.fields.length; phase++) {
      paint(phase);
      const pixels = readCanvas(canvas);
      const expected = reference(field, background!, canvas.width, canvas.height, camera.height, phase);
      errors.push(rgbErrors(pixels, expected, background!, canvas.width, canvas.height, camera.height));
    }
  } else {
    let warmup = 0;
    await frames(() => {
      if (warmup === 0) {
        const first = performance.now();
        paint(warmup);
        firstFrameMs = performance.now() - first;
      } else paint(warmup);
      return ++warmup < 24;
    });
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
    warmed = await warmedFrameTiming(paint);
  }
  const sorted = [...timings].sort((a, b) => a - b);
  harness.stats.volume = {
    workload, lane, backend: engine.backend, glRenderer, tier, extension, clustered: engine.stats.clustered, count: geometry ? count : null,
    rmse: errors.length ? Math.max(...errors.map(error => error.rmse)) : null,
    densityRmse: errors.length ? Math.max(...errors.map(error => error.densityRmse)) : null,
    silhouetteRmse: errors.length ? Math.max(...errors.map(error => error.silhouetteRmse)) : null, errors,
    gpuMs: sorted.length ? (sorted[11] + sorted[12]) * 0.5 : null, gpuSamples: timings,
    passes: timer?.passFrame?.passes.map(pass => ({ label: pass.label, startMs: pass.startMs, endMs: pass.endMs })) ?? [],
    densityBytesPerFrame: totalDensityBytes / frameNumber, framesWithWrongBytes, firstLateCompiles, firstFrameMs, ...warmed,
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
