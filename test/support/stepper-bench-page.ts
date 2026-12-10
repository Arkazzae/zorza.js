import { createStepperWorkload } from './stepper-workload.ts';

const samples = 90, warmup = 30, batch = 2048;
const parameters = new URLSearchParams(location.search);
const variant = parameters.get('variant') ?? 'a';
const state = { ready: false, error: null as string | null, frame: 0, stats: {} };
Object.assign(globalThis, { __zorza: state });
const workload = createStepperWorkload(variant === 'stepper');
const cpuMs = new Float64Array(samples), intervals = new Float64Array(samples);
let firstFrameMs = 0, previous = 0;
function percentile(values: Float64Array, fraction: number): number {
  return values.sort()[Math.ceil(fraction * values.length) - 1];
}

function tick(now: number): void {
  if (!state.ready) {
    const f = state.frame, start = performance.now();
    workload.run(batch);
    const cpu = performance.now() - start;
    if (f === 0) firstFrameMs = cpu;
    else if (f >= warmup) {
      cpuMs[f - warmup] = cpu;
      intervals[f - warmup] = now - previous;
    }
    if (f === warmup + samples - 1) {
      state.stats = {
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
