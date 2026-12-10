// Scheduling comparison against the 40 Hz, 16-step catch-up loop in the
// Pyre pilot's sim-worker-app.ts, using identical simulation work.
import assert from 'node:assert/strict';
import { Stepper } from '../../src/core/index.ts';
import { measureFrameAllocations } from '../support/frame-allocations.ts';

const frames = 800_000;
const rate = 40, maxSteps = 16;
const trace = [0.0125, 0.0125, 0.25, 0.0125, 0.0125, 0.025, 0.025, 0.05];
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

const handwritten = simulation(), fixed = simulation();
let accumulator = 0;
function runHandwritten(n: number): void {
  for (let i = 0; i < n; i++) {
    accumulator += traceMs[i & 7];
    let caught = 0;
    while (accumulator >= 25 && caught < maxSteps) {
      handwritten.step();
      accumulator -= 25;
      caught++;
    }
    if (accumulator >= 25) accumulator = 0;
  }
}
const stepper = new Stepper({ rate, maxSteps }, fixed.step);
function runFixed(n: number): void {
  for (let i = 0; i < n; i++) stepper.advance(trace[i & 7]);
}
function timed(run: (n: number) => void): number {
  const start = performance.now();
  run(frames);
  return (performance.now() - start) * 1e6 / frames;
}

runHandwritten(frames);
runFixed(frames);
const hand: number[] = [], library: number[] = [];
for (let n = 0; n < 7; n++) {
  if (n % 2 === 0) {
    hand.push(timed(runHandwritten));
    library.push(timed(runFixed));
  } else {
    library.push(timed(runFixed));
    hand.push(timed(runHandwritten));
  }
}
assert.equal(handwritten.digest(), fixed.digest());
let budgetMs = 0;
const budgeted = new Stepper({ rate, maxSteps, budgetMs: 2, now: () => budgetMs }, () => { budgetMs += 1; });
const budgetAllocation = measureFrameAllocations(n => {
  for (let i = 0; i < n; i++) budgeted.advance(trace[i & 7]);
}, 0.01, { settleMs: 1000 });
const allocation = measureFrameAllocations(runFixed, 0.01, { settleMs: 1000 });
console.log(JSON.stringify({ hand, library, allocation, budgetAllocation }, null, 2));
