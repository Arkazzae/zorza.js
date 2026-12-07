import { GCProfiler, getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
// The deadline's clock, taken before a probe stubs performance.now (test/fx/alloc-probe.ts does, as it allocates).
const now = performance.now.bind(performance);

export interface FrameAllocationOptions {
  /** Frames per run and per measured window (default 200 000). */
  readonly frames?: number;
  /** How long windows may go on before the loop must have settled, in milliseconds (default 60 000). */
  readonly settleMs?: number;
  /** Full runs before the first window (default 2): 0 for a caller that warmed the loop up itself. */
  readonly warmups?: number;
}

export interface FrameAllocations {
  /** Whether two windows in a row stayed under the limit with no collection. */
  readonly settled: boolean;
  /** Bytes a frame: of the last window once settled, else of the last unclean window. */
  readonly perFrame: number;
  /** The window perFrame comes from, and how many were measured. */
  readonly window: number;
  readonly windows: number;
  /** Full collections during that window (a window with one is not clean: its sweeping can run after its statistics). */
  readonly collections: number;
}

/**
 * Measure the hot loop once V8 has settled on it. The loop first runs the same workload in full twice; then windows
 * of `frames` are measured until two in a row stay under `limit` bytes a frame. Until V8's optimizing compiles of the
 * loop and what it calls are in (and a deopt may send one back once), a window can allocate what the settled code
 * does not, and when they land depends on the machine's load, so windows go on for up to `settleMs`. A loop that
 * allocates once settled never has two clean windows in a row and is reported unsettled with its last unclean window.
 */
export function measureFrameAllocations(run: (frames: number) => void, limit: number, options: FrameAllocationOptions = {}): FrameAllocations {
  const frames = options.frames ?? 200_000;
  for (let k = options.warmups ?? 2; k > 0; k--) run(frames);

  // Bytes allocated in a window: the heap's growth plus what each collection inside it freed, to the object. (V8's
  // total_allocated_bytes counts whole allocation buffers: two reads with nothing between differ by 60-230 kB, more
  // than a short window's frames allocate.) A full collection may sweep after its own statistics, so a window with one
  // is not clean. The collections run once, before the first window: what V8 rebuilds after one (caches a full
  // collection clears) then lands in that window alone, not in every window.
  gc(); gc();
  const used = () => getHeapStatistics().used_heap_size;
  const profiler = new GCProfiler();
  const deadline = now() + (options.settleMs ?? 60_000);
  let clean = 0, window = 0, lastPerFrame = 0, badWindow = 0, badPerFrame = 0, badCollections = 0;
  while (clean < 2 && (window < 2 || now() < deadline)) {
    profiler.start();
    const before = used();
    run(frames);
    const after = used();
    let freed = 0, full = 0;
    for (const c of profiler.stop()?.statistics ?? []) {
      freed += c.beforeGC.heapStatistics.usedHeapSize - c.afterGC.heapStatistics.usedHeapSize;
      if (c.gcType !== 'Scavenge' && c.gcType !== 'MinorMarkSweep') full++;
    }
    const perFrame = (after - before + freed) / frames;
    window++;
    lastPerFrame = perFrame;
    if (full === 0 && perFrame < limit) {
      clean++;
    } else {
      clean = 0;
      badWindow = window; badPerFrame = perFrame; badCollections = full;
    }
  }
  return clean >= 2
    ? { settled: true, perFrame: lastPerFrame, window, windows: window, collections: 0 }
    : { settled: false, perFrame: badPerFrame, window: badWindow, windows: window, collections: badCollections };
}

/** measureFrameAllocations, failing the test with the last unclean window when the loop does not settle. */
export function checkFrameAllocations(name: string, run: (frames: number) => void, limit: number, options: FrameAllocationOptions = {}): void {
  const r = measureFrameAllocations(run, limit, options);
  if (!r.settled) {
    assert.equal(r.collections, 0, `${name}: full collection during a heap-size measurement (window ${r.window} of ${r.windows})`);
    assert.fail(`${name}: allocated ${r.perFrame.toFixed(2)} B/frame in window ${r.window} of ${r.windows}`);
  }
}
