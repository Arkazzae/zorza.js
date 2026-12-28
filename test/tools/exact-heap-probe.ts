// Run by exact-heap.test.ts: a loop whose first sampled frames compile code ('compile'), or that also allocates in every
// sampled run ('allocate').
import { checkExactHeap } from '../allocations/exact-heap.ts';

const allocate = process.argv[2] === 'allocate';
const kept: unknown[] = [null], work = new Float64Array(256);
let sampledRuns = 0;

/** Work, so that the windows are not so short that their progress lines fill the pipe. */
function frames(n: number): void {
  for (let i = 0; i < n; i++) for (let k = 0; k < work.length; k++) work[k] = work[k] * 0.5 + 1;
}

await checkExactHeap('compile', (n) => {
  frames(n);
  // The windows before the sampling run 500 frames; the sampler's own runs are a warm-up, its control, then the samples.
  if (n !== 1_000) return;
  sampledRuns++;
  if (sampledRuns === 3) kept[0] = new Function('x', 'return x * 3 + 1;');
  if (allocate) kept[0] = { sampledRuns };
}, 500, null);
