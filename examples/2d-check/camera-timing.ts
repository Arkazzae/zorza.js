import { frames } from '../lifecycle/harness.ts';
import { fitCamera, type CameraFitOptions2D, type Engine2D } from '../../src/2d/index.ts';
import { A_DEPTH, A_VISIBLE, A_X, A_Y, ANCHOR_FIELDS, addWorldAnchor, createAnchors, projectAnchors2D } from '../../src/ui/anchors.ts';

const width = 391, height = 739, dpr = 1.35;
const bounds = { x: 0, y: 0, width: 448, height: 252 };
const fit: CameraFitOptions2D = { mode: 'cover' };
export const cameraSweepSteps = 60;
const steps = cameraSweepSteps, laps = 120, samples = 15;

/** Reuse the native timing workload when profiling the camera and projection. */
export function createCameraSweep(engine: Engine2D, canvas: HTMLCanvasElement) {
  engine.resize(width, height, dpr);
  const anchors = createAnchors(500), camera = engine.createCamera();
  for (let i = 0; i < 500; i++) addWorldAnchor(anchors, i * 19 % bounds.width, i * 17 % bounds.height, 0);
  const pointerX = width * 0.63, pointerY = height * 0.71;
  const zooms = Float64Array.from({ length: steps }, (_, i) => 2.95 + i * 0.075);
  function engineStep(step: number): void {
    if (step === 0) fitCamera(engine, camera, bounds, fit);
    engine.zoomCameraAt(camera, pointerX, pointerY, zooms[step]);
    engine.clampCamera(camera, bounds);
    projectAnchors2D(anchors, camera, width, height, canvas.width, canvas.height);
  }
  return { anchors, engineStep, pointerX, pointerY, zooms };
}

/** Compare 500 equivalent projections over a portrait zoom sweep at fractional DPR. */
export async function timeCameras(engine: Engine2D, canvas: HTMLCanvasElement, timed?: 'engine' | 'canvas2d'): Promise<object> {
  const { anchors: a, engineStep, pointerX, pointerY, zooms } = createCameraSweep(engine, canvas);
  const reference = createAnchors(500);
  for (let i = 0; i < 500; i++) addWorldAnchor(reference, i * 19 % bounds.width, i * 17 % bounds.height, 0);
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
    const { position, out, count } = reference;
    let visible = 0;
    for (let s = 1; s < count; s++) {
      const px = x + position[s * 3] * scale, py = y + position[s * 3 + 1] * scale;
      const o = s * ANCHOR_FIELDS;
      out[o + A_X] = px;
      out[o + A_Y] = py;
      out[o + A_DEPTH] = 0;
      const inside = px >= 0 && py >= 0 && px <= width && py <= height ? 1 : 0;
      out[o + A_VISIBLE] = inside;
      visible += inside;
    }
    reference.visible = visible;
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
    const data = table.out.slice();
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
    viewport.remove();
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
  for (let i = 0; i < a.out.length; i++) maxError = Math.max(maxError, Math.abs(a.out[i] - reference.out[i]));
  if (a.visible !== reference.visible || maxError > 0.25) throw new Error(`CSS reference mismatch: ${maxError} CSS px`);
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
  viewport.remove();
  return { width, height, dpr, pixelWidth: canvas.width, pixelHeight: canvas.height, labels: 500, steps, laps, samples, maxError, timesUs: times };
}
