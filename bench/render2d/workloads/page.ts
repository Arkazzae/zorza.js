import { frames, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { installGpuTimer } from '../../harness/gpu-timer.ts';
import { plane } from './surface.ts';
import { overlay } from './shapes.ts';
import { bloom } from './bloom.ts';
import { blend } from './blend.ts';

import type { Inputs } from './setup.ts';

function percentile(values: readonly number[], p: number): number | undefined {
  return values.slice().sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
}

async function glTimings(gl: WebGL2RenderingContext, paint: () => void): Promise<number[]> {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) return [];
  const queries: WebGLQuery[] = [];
  let tick = 0;
  try {
    await frames(() => {
      const query = gl.createQuery();
      if (!query) return false;
      queries.push(query);
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      paint();
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      return ++tick < 24;
    });
    let poll = 0;
    await frames(() => ++poll < 60 && queries.some(query => !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)));
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) return [];
    return queries.flatMap(query => gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)
      ? Number(gl.getQueryParameter(query, gl.QUERY_RESULT)) / 1e6 : []);
  } finally {
    for (const query of queries) gl.deleteQuery(query);
  }
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const mode = params.get('timings') ?? 'chunks';
  const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  const scene = params.get('fixture') ?? 'chunks';
  const width = Number(params.get('width') ?? 896), height = Number(params.get('height') ?? width * 9 / 16);
  const canvas = document.querySelector('canvas')!;
  canvas.width = width;
  canvas.height = height;
  const data: Inputs = { canvas, backend, mode, width, height, scene,
    match: params.has('match') ? Number(params.get('match')) : undefined };
  const measureGpu = scene.startsWith('bloom');
  const timer = measureGpu && backend === 'webgpu' ? installGpuTimer() : null;
  if (timer) timer.captureViews = false;

  const start = performance.now();
  const fixture = await (measureGpu ? bloom(data)
    : scene.startsWith('shape') ? overlay(data)
      : scene.startsWith('blend') ? blend(data) : plane(data));
  await fixture.prepare?.();
  const first = performance.now();
  fixture.draw(0);
  const firstDrawMs = performance.now() - first, firstFrameMs = performance.now() - start;
  const cpu = new Float64Array(72), intervals = new Float64Array(72);
  let frame = 0, previous = 0, picture: Uint8ClampedArray | undefined;
  await frames(now => {
    const before = performance.now();
    fixture.draw(frame);
    if (frame >= 24) {
      cpu[frame - 24] = performance.now() - before;
      intervals[frame - 24] = now - previous;
    }
    previous = now;
    if (frame === 95) picture = readCanvas(canvas);
    return ++frame < 96;
  });
  fixture.verify?.(picture!, 95);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(picture!)));
  const gl = fixture.backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  async function gpuTimings(): Promise<readonly number[]> {
    if (timer?.available) {
      timer.beginWindow();
      let tick = 0;
      await frames(() => {
        timer.beginFrame(tick);
        fixture.draw(tick);
        timer.endFrame();
        return ++tick < 24;
      });
      await timer.drain();
      return Array.from(timer.busy);
    }
    return measureGpu && gl ? glTimings(gl, () => fixture.draw(95)) : [];
  }
  const timings = await gpuTimings();
  const gpuPasses = timer?.passFrame?.passes.map(pass => ({ label: pass.label, startMs: pass.startMs, endMs: pass.endMs }));
  if (fixture.profile) {
    let frame = 96;
    await frames(() => { fixture.profile!(frame); return ++frame < 168; });
  }
  const targetBytes = fixture.targetBytes?.(), metrics = fixture.metrics?.();
  let unfiltered: readonly number[] = [];
  if (fixture.setBloomEnabled) {
    fixture.setBloomEnabled(false);
    fixture.draw(95);
    unfiltered = await gpuTimings();
    fixture.setBloomEnabled(true);
  }
  const gpuMs = percentile(timings, 0.5), gpuWithoutBloomMs = percentile(unfiltered, 0.5);
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  const lumaGain = fixture.gain?.(picture!);
  harness.stats.workload = {
    mode, backend: fixture.backend, glRenderer,
    hash: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''),
    lumaGain, targetBytes,
    cpuMeanMs: cpu.reduce((sum, item) => sum + item, 0) / cpu.length,
    cpuP99Ms: percentile([...cpu], 0.99), frameP99Ms: percentile([...intervals], 0.99),
    firstDrawMs, firstFrameMs, gpuMs, gpuSamples: timings.length,
    gpuSampleMs: measureGpu ? timings : undefined, gpuPasses,
    gpuWithoutBloomMs, gpuWithoutBloomSamplesMs: measureGpu ? unfiltered : undefined,
    gpuBloomDeltaMs: gpuMs !== undefined && gpuWithoutBloomMs !== undefined ? gpuMs - gpuWithoutBloomMs : undefined,
    ...(params.has('isolated-clock') ? { cpuSamplesMs: Array.from(cpu), frameIntervalsMs: Array.from(intervals) } : {}),
    ...metrics,
  };
  if (measureGpu && (timings.length !== 24 || unfiltered.length !== 24 || !Number.isFinite(lumaGain))) {
    throw new Error('bloom workload needs valid display luma and hardware timestamps');
  }
  fixture.draw(95);
  harness.ready = true;
  function tick(): void { harness.frame++; requestAnimationFrame(tick); }
  requestAnimationFrame(tick);
}

void main().catch(problem => { harness.error = problem instanceof Error ? problem.message : String(problem); });
