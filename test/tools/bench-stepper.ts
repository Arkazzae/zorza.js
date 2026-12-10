// Scheduling comparison against the 40 Hz, 16-step catch-up loop in the
// Pyre pilot's sim-worker-app.ts, using identical simulation work.
import assert from 'node:assert/strict';
import { Stepper } from '../../src/core/index.ts';
import { createStepperWorkload, maxSteps, rate, trace } from '../support/stepper-workload.ts';
import { measureFrameAllocations } from '../support/frame-allocations.ts';

const frames = 800_000;
const handwritten = createStepperWorkload(false), fixed = createStepperWorkload(true);
function timed(run: (n: number) => void): number {
  const start = performance.now();
  run(frames);
  return (performance.now() - start) * 1e6 / frames;
}

handwritten.run(frames);
fixed.run(frames);
const hand: number[] = [], library: number[] = [];
for (let n = 0; n < 7; n++) {
  if (n % 2 === 0) {
    hand.push(timed(handwritten.run));
    library.push(timed(fixed.run));
  } else {
    library.push(timed(fixed.run));
    hand.push(timed(handwritten.run));
  }
}
assert.equal(handwritten.digest(), fixed.digest());
let budgetMs = 0;
const budgeted = new Stepper({ rate, maxSteps, budgetMs: 2, now: () => budgetMs }, () => { budgetMs += 1; });
const budgetAllocation = measureFrameAllocations(n => {
  for (let i = 0; i < n; i++) budgeted.advance(trace[i & 7]);
}, 0.01, { settleMs: 1000 });
const allocation = measureFrameAllocations(fixed.run, 0.01, { settleMs: 1000 });
console.log(JSON.stringify({ hand, library, allocation, budgetAllocation }, null, 2));
