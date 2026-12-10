import { Stepper } from '../../src/core/index.ts';

export const rate = 40, maxSteps = 16;
export const trace = [0.0125, 0.0125, 0.25, 0.0125, 0.0125, 0.025, 0.025, 0.05];
const traceMs = trace.map(dt => dt * 1000);

function simulation(): { step: () => void; digest: () => number } {
  const cells = new Uint8Array(256);
  cells[0] = 1;
  let ticks = 0;
  return {
    step: () => {
      let left = cells[0];
      for (let i = 1; i < cells.length - 1; i++) {
        const previous = cells[i];
        cells[i] = left ^ (previous | cells[i + 1]);
        left = previous;
      }
      ticks++;
    },
    digest: () => ticks + cells[ticks & 127],
  };
}

export function createStepperWorkload(useStepper: boolean): { run: (frames: number) => void; digest: () => number } {
  const { step, digest } = simulation();
  const stepMs = 1000 / rate;
  let accumulator = 0;
  if (useStepper) {
    const stepper = new Stepper({ rate, maxSteps }, step);
    return {
      run(frames) {
        for (let i = 0; i < frames; i++) stepper.advance(trace[i & 7]);
      },
      digest,
    };
  }
  return {
    run(frames) {
      for (let i = 0; i < frames; i++) {
        accumulator += traceMs[i & 7];
        let caught = 0;
        while (accumulator >= stepMs && caught < maxSteps) {
          step();
          accumulator -= stepMs;
          caught++;
        }
        if (accumulator >= stepMs) accumulator = 0;
      }
    },
    digest,
  };
}
