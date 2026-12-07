import { GCProfiler, getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

export interface FrameAllocationOptions {
  /** Frames per run and per measured window (default 200 000). */
  readonly frames?: number;
  /** How long windows may go on before the loop must have settled, in milliseconds (default 60 000). */
  readonly settleMs?: number;
}

/**
 * Measure the hot loop once V8 has settled on it. The loop first runs the same workload in full twice; then windows
 * of `frames` are measured until two in a row stay under `limit` bytes a frame. Until V8's optimizing compiles of the
 * loop and what it calls are in (and a deopt may send one back once), a window can allocate what the settled code
 * does not, and when they land depends on the machine's load, so windows go on for up to `settleMs`. A loop that
 * allocates once settled never has two clean windows in a row and fails, naming its last unclean window.
 */
export function checkFrameAllocations(name: string, run: (frames: number) => void, limit: number, options: FrameAllocationOptions = {}): void {
  const frames = options.frames ?? 200_000;
  run(frames);
  run(frames);
  gc(); gc();

  // Cumulative bytes also count garbage collected within the measurement.
  // On Node versions without the counter, require a collection-free heap window.
  const cumulative = typeof getHeapStatistics().total_allocated_bytes === 'number';
  const profiler = cumulative ? undefined : new GCProfiler();
  const allocated = cumulative ? () => getHeapStatistics().total_allocated_bytes : () => process.memoryUsage().heapUsed;
  const deadline = performance.now() + (options.settleMs ?? 60_000);
  let clean = 0, window = 0, badWindow = 0, badPerFrame = 0, badCollections = 0;
  while (clean < 2 && (window < 2 || performance.now() < deadline)) {
    profiler?.start();
    const before = allocated();
    run(frames);
    const perFrame = (allocated() - before) / frames;
    const collections = profiler?.stop()?.statistics.length ?? 0;
    window++;
    if (collections === 0 && perFrame < limit) {
      clean++;
    } else {
      clean = 0;
      badWindow = window; badPerFrame = perFrame; badCollections = collections;
    }
  }
  if (clean < 2) {
    assert.equal(badCollections, 0, `${name}: collection during a heap-size measurement (window ${badWindow} of ${window})`);
    assert.fail(`${name}: allocated ${badPerFrame.toFixed(2)} B/frame in window ${badWindow} of ${window}`);
  }
}
