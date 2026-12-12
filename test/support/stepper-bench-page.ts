import { createStepperWorkload } from './stepper-workload.ts';

const samples = 90, warmup = 30, batch = 2048;
const parameters = new URLSearchParams(location.search);
const variant = parameters.get('variant') ?? 'a';
const state = { ready: false, error: null as string | null, frame: 0, stats: {} };
Object.assign(globalThis, { __zorza: state });
const workload = createStepperWorkload(variant === 'stepper');
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 16;
canvas.style.cssText = 'width:192px;height:192px;image-rendering:pixelated';
document.body.append(canvas);
const ctx = canvas.getContext('2d')!;
const board = ctx.createImageData(16, 16);
const pixels = new Uint32Array(board.data.buffer);
const cpuMs = new Float64Array(samples), intervals = new Float64Array(samples);
let firstFrameMs = 0, previous = 0;
function percentile(values: Float64Array, fraction: number): number {
  return values.sort()[Math.ceil(fraction * values.length) - 1];
}

function tick(now: number): void {
  if (!state.ready) {
    const f = state.frame, start = performance.now();
    workload.run(batch);
    for (let i = 0; i < pixels.length; i++) pixels[i] = workload.cells[i] ? 0xff73e0b0 : 0xff223044;
    ctx.putImageData(board, 0, 0);
    const cpu = performance.now() - start;
    if (f === 0) firstFrameMs = cpu;
    else if (f >= warmup) {
      cpuMs[f - warmup] = cpu;
      intervals[f - warmup] = now - previous;
    }
    if (f === warmup + samples - 1) {
      const rendered = ctx.getImageData(0, 0, 16, 16).data;
      let imageDigest = 2166136261;
      for (const byte of rendered) imageDigest = Math.imul(imageDigest ^ byte, 16777619);
      state.stats = {
        imageDigest: imageDigest >>> 0,
        variant, batch, samples, firstFrameMs, warmedCpuP99Ms: percentile(cpuMs, 0.99),
        meanCpuMs: cpuMs.reduce((sum, value) => sum + value, 0) / samples,
        cappedP99FrameIntervalMs: percentile(intervals, 0.99),
        digest: workload.digest(),
      };
      state.ready = true;
    }
    previous = now;
  }
  state.frame++;
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
