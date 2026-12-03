import { GCProfiler, getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** Measure the hot loop after V8 has executed the same workload in full twice. */
export function checkFrameAllocations(name: string, run: (frames: number) => void, limit: number): void {
  const frames = 200_000;
  run(frames);
  run(frames);
  gc(); gc();

  // Cumulative bytes also count garbage collected within the measurement.
  // On Node versions without the counter, require a collection-free heap window.
  const cumulative = typeof getHeapStatistics().total_allocated_bytes === 'number';
  const profiler = cumulative ? undefined : new GCProfiler();
  const allocated = cumulative ? () => getHeapStatistics().total_allocated_bytes : () => process.memoryUsage().heapUsed;
  for (let window = 0; window < 2; window++) {
    profiler?.start();
    const before = allocated();
    run(frames);
    const perFrame = (allocated() - before) / frames;
    const collections = profiler?.stop()?.statistics.length ?? 0;
    assert.equal(collections, 0, `${name}: collection during a heap-size measurement`);
    assert.ok(perFrame < limit, `${name}: allocated ${perFrame.toFixed(2)} B/frame in window ${window + 1}`);
  }
}
