import { frames } from '../lifecycle/harness.ts';
import { createLabels, fitCamera, type CameraFitOptions2D, type Engine2D } from '../../src/2d/index.ts';
import { projectLabels2D } from '../../src/2d/labels.ts';
import { screenOffset } from '../../src/core/screen-offset.ts';

const width = 391, height = 739, dpr = 1.35;
const bounds = { x: 0, y: 0, width: 448, height: 252 };
const fit: CameraFitOptions2D = { mode: 'cover' };
export const cameraSweepSteps = 60;
const steps = cameraSweepSteps, laps = 120, samples = 15;

/** Reuse the native timing workload when profiling the camera and projection. */
export function createCameraSweep(engine: Engine2D, canvas: HTMLCanvasElement) {
  engine.resize(width, height, dpr);
  const scene = engine.createScene({ spriteCapacity: 1 }), camera = engine.createCamera();
  const labels = createLabels(scene, { container: document.createElement('div') });
  for (let i = 0; i < 500; i++) labels.add(document.createElement('span'), { position: [i * 19 % bounds.width, i * 17 % bounds.height] });
  const anchors = labels._table;
  const pointerX = width * 0.63, pointerY = height * 0.71;
  const zooms = Float64Array.from({ length: steps }, (_, i) => 2.95 + i * 0.075);
  function engineStep(step: number): void {
    if (step === 0) fitCamera(engine, camera, bounds, fit);
    engine.zoomCameraAt(camera, pointerX, pointerY, zooms[step]);
    engine.clampCamera(camera, bounds);
    // Isolate the same projection used after rendering, without GPU submission or DOM style writes.
    const origin = screenOffset(camera, width, height, canvas.width, canvas.height);
    projectLabels2D(anchors, camera.zoom, origin[0], origin[1], width, height);
  }
  return { anchors, engineStep, pointerX, pointerY, zooms, scene };
}

/** Compare 500 equivalent projections over a portrait zoom sweep at fractional DPR. */
export async function timeCameras(engine: Engine2D, canvas: HTMLCanvasElement, timed?: 'engine' | 'canvas2d'): Promise<object> {
  const { anchors: a, engineStep, pointerX, pointerY, zooms, scene } = createCameraSweep(engine, canvas);
  const reference = { x: new Float64Array(500), y: new Float64Array(500), visible: new Uint8Array(500) };
  function snapshot(table: Pick<typeof a, 'x' | 'y' | 'visible'>): Float64Array {
    const data = new Float64Array(500 * 3);
    for (let i = 0; i < 500; i++) {
      data[3 * i] = table.x[i]; data[3 * i + 1] = table.y[i]; data[3 * i + 2] = table.visible[i];
    }
    return data;
  }
  const viewport = document.createElement('div');
  viewport.style.cssText = 'position:absolute; transform-origin:0 0';
  document.body.append(viewport);

  let scale = 1, x = 0, y = 0;
  function cssStep(step: number): void {
    if (step === 0) {
      // Portrait fit, cursor zoom and clamp equations, expressed as scalar
      // locals so the reference has no per-update viewport allocation.
      scale = Math.max(width / bounds.width, height / bounds.height);
      x = (width - bounds.width * scale) / 2;
      y = (height - bounds.height * scale) / 2;
    }
    const k = zooms[step] / scale;
    scale = zooms[step];
    const w = bounds.width * scale, h = bounds.height * scale;
    x = w <= width ? (width - w) / 2 : Math.max(width - w, Math.min(0, pointerX - (pointerX - x) * k));
    y = h <= height ? (height - h) / 2 : Math.max(height - h, Math.min(0, pointerY - (pointerY - y) * k));
    viewport.style.width = w + 'px';
    viewport.style.height = h + 'px';
    viewport.style.transform = `translate(${x}px, ${y}px)`;
    viewport.style.setProperty('--cell', scale + 'px');
    for (let i = 0; i < a.count; i++) {
      const px = x + a.place[i * 3] * scale, py = y + a.place[i * 3 + 1] * scale;
      reference.x[i] = px;
      reference.y[i] = py;
      reference.visible[i] = px >= 0 && py >= 0 && px <= width && py <= height ? 1 : 0;
    }
  }

  function sweep(action: (step: number) => void, sweeps: number): void {
    for (let n = 0; n < sweeps; n++) for (let j = 0; j < steps; j++) action(j);
  }
  const zorza = (n: number) => sweep(engineStep, n);
  const css = (n: number) => sweep(cssStep, n);

  if (timed) {
    const action = timed === 'engine' ? engineStep : cssStep;
    const table = timed === 'engine' ? a : reference;
    const now = performance.now();
    action(0);
    const firstDrawMs = performance.now() - now;
    let previous = 0, tick = 0, firstFrameMs = 0;
    const intervals: number[] = [];
    await frames(time => {
      if (tick === 0) firstFrameMs = performance.now() - now;
      action(tick % steps);
      if (tick >= 24) intervals.push(time - previous);
      previous = time;
      return ++tick < steps * 2;
    });
    const data = snapshot(table);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(data.buffer)));
    const times: number[] = [];
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      sweep(action, laps);
      times.push((performance.now() - start) / (steps * laps));
    }
    const readRenderer = () => {
      const gl = canvas.getContext('webgl2');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
    };
    viewport.remove(); scene.destroy();
    intervals.sort((a, b) => a - b);
    times.sort((a, b) => a - b);
    return {
      mode: timed, backend: timed === 'engine' ? engine.backend : 'canvas2d',
      glRenderer: engine.backend === 'webgl2' && timed === 'engine' ? readRenderer() : null,
      hash: Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join(''),
      firstDrawMs, firstFrameMs, frameP99Ms: intervals[Math.ceil(intervals.length * 0.99) - 1],
      cpuMeanMs: times.reduce((sum, t) => sum + t, 0) / times.length, cpuP99Ms: times[Math.ceil(times.length * 0.99) - 1],
    };
  }
  zorza(laps);
  css(laps);
  let maxError = 0;
  const actual = snapshot(a), expected = snapshot(reference);
  for (let i = 0; i < actual.length; i++) maxError = Math.max(maxError, Math.abs(actual[i] - expected[i]));
  if (maxError > 0.25) throw new Error(`CSS reference mismatch: ${maxError} CSS px`);
  type Variant = 'zorza' | 'repeat' | 'css';
  const actions = { zorza, repeat: zorza, css };
  const chain: Variant[] = ['zorza', 'repeat', 'css'];
  const times = { zorza: [] as number[], repeat: [] as number[], css: [] as number[] };
  for (let i = 0; i < samples; i++) {
    for (let j = 0; j < chain.length; j++) {
      const key = chain[(i + j) % chain.length];
      const start = performance.now();
      actions[key](laps);
      times[key].push(1000 * (performance.now() - start) / (steps * laps));
    }
  }
  viewport.remove(); scene.destroy();
  return { width, height, dpr, pixelWidth: canvas.width, pixelHeight: canvas.height, labels: 500, steps, laps, samples, maxError, timesUs: times };
}
