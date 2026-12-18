// Run by stepper.test.ts in a process of its own: a frame of the fixed-rate loop allocates nothing, with or without a
// budget, while tempo, pause and single steps change under it, and whatever reads the steps, the dropped time and the
// interpolation fraction each frame. The elapsed times are heap numbers already (an array of generic elements), as a
// requestAnimationFrame delta is: a caller that unboxes a double and passes it to a call it did not inline boxes it
// again, which is the caller's allocation, not the stepper's.

import { Stepper } from '../../src/core/index.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const generic: unknown[] = [0.0125, 0.0105, 0.5, 0.0125, 0.0135, 0.025, 0.021, 0.05, null];
generic.pop();
const elapsed = generic as number[];
const cells = new Uint8Array(256), read = new Float64Array(3);
let ticks = 0, clockMs = 0;
const step = (h: number): void => { cells[ticks & 255] += h > 0 ? 1 : 0; ticks++; };
// Larger than V8 inlines, so the step length goes to the callback as an argument.
function heavyStep(h: number): void {
  for (let i = 0; i < 64; i++) cells[i] = (cells[i] + h * (i + 1)) | 0;
  for (let i = 64; i < 128; i++) cells[i] = (cells[i] ^ cells[i - 64] ^ (h * i)) | 0;
  for (let i = 128; i < 192; i++) cells[i] = (cells[i] + cells[i - 1] * h) | 0;
  for (let i = 192; i < 256; i++) cells[i] = (cells[i] - cells[i - 128] + h) | 0;
  ticks++;
}
const capped = new Stepper({ rate: 40, maxSteps: 16 }, step);
const heavy = new Stepper({ rate: 60, maxSteps: 3, tempo: 1.3 }, heavyStep);
const budgeted = new Stepper({ rate: 40, maxSteps: 16, budgetMs: 2, now: () => clockMs }, h => { step(h); clockMs++; });

function frame(stepper: Stepper, n: number): void {
  stepper.advance(elapsed[n & 7]);
  read[0] = stepper.steps; read[1] = stepper.droppedTime; read[2] = stepper.fraction;
}

await checkExactHeap('advance and its three readings, capped', frames => {
  for (let n = 0; n < frames; n++) frame(capped, n);
}, undefined, 'empty');
await checkExactHeap('advance and its three readings, with a step V8 does not inline', frames => {
  for (let n = 0; n < frames; n++) frame(heavy, n);
}, undefined, 'empty');
await checkExactHeap('advance and its three readings, under a budget', frames => {
  for (let n = 0; n < frames; n++) frame(budgeted, n);
}, undefined, 'empty');
let pauseAfterTick = false;
const selfPausing = new Stepper({ rate: 40, maxSteps: 16 }, h => {
  step(h);
  selfPausing.paused = pauseAfterTick;
});
await checkExactHeap('callback pauses and retains backlog', frames => {
  for (let n = 0; n < frames; n++) {
    selfPausing.paused = false;
    pauseAfterTick = (n & 3) === 0;
    frame(selfPausing, n);
  }
}, undefined, 'empty');
const tempos = generic.slice(0, 4) as number[];
for (let i = 0; i < 4; i++) tempos[i] = 0.5 + i * 0.35;
await checkExactHeap('tempo changes, pauses and single steps', frames => {
  for (let n = 0; n < frames; n++) {
    capped.tempo = tempos[n & 3];
    capped.paused = (n & 4) !== 0;
    if (capped.paused) capped.singleStep();
    frame(capped, n);
    read[0] = capped.tempo;
  }
}, undefined, 'empty');
// The readings above were not all zero or whole numbers, which V8 keeps without boxing.
if (!(capped.fraction > 0 && capped.fraction % 1 !== 0) || !(heavy.droppedTime > 0)) {
  throw new Error(`degenerate readings: fraction ${capped.fraction}, dropped ${heavy.droppedTime}`);
}
