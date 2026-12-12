import { Stepper } from '../../src/core/index.ts';

export const rate = 40, maxSteps = 16;
export const trace = [0.0125, 0.0125, 0.5, 0.0125, 0.0125, 0.025, 0.025, 0.05];
const traceMs = trace.map(dt => dt * 1000);

function simulation(): { step: () => void; digest: () => number; cells: Uint8Array } {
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
    cells,
    digest: () => {
      let hash = ticks;
      for (const cell of cells) hash = Math.imul(hash ^ cell, 16777619);
      return hash >>> 0;
    },
  };
}

export function createStepperWorkload(useStepper: boolean): { run: (frames: number) => void; digest: () => number; cells: Uint8Array } {
  const { step, digest, cells } = simulation();
  const stepMs = 1000 / rate;
  let accumulator = 0;
  if (useStepper) {
    const stepper = new Stepper({ rate, maxSteps }, step);
    return {
      run(frames) {
        for (let i = 0; i < frames; i++) stepper.advance(trace[i & 7]);
      },
      digest, cells,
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
    digest, cells,
  };
}
