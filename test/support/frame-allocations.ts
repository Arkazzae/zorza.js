import { Session } from 'node:inspector';
import { GCProfiler, getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { reportProbeProgress } from './probe-process.ts';
import { sampledSites } from './sampled-sites.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
// The settle deadline counts this thread's CPU time. A loaded machine stretches the clock many times over, while V8's
// optimizing compiles, on threads of their own, share the machine with the loop: how much the loop runs before they
// land stays about the same in CPU time, not in clock time (at a load of 40 to 50, set-material's windows filled the
// 60 s of the clock after three, and the loop had not settled). Nor can a probe that stubs performance.now, as
// test/fx/alloc-probe.ts does, move this clock.
// Earlier Node 24 releases only expose CPU time for the whole process.
const cpuMs = (): number => { const t = process.threadCpuUsage?.() ?? process.cpuUsage(); return (t.user + t.system) / 1000; };

export interface FrameAllocationOptions {
  /** Frames per run and per measured window (default 200 000). */
  readonly frames?: number;
  /** How much of this thread's CPU time windows may take before the loop must have settled, in milliseconds (default
   * 60 000); `windows` windows run in any case. */
  readonly settleMs?: number;
  /** Windows that run whatever the deadline unless two clean ones come first (default 4). */
  readonly windows?: number;
  /** Full runs before the first window (default 2): 0 for a caller that warmed the loop up itself. */
  readonly warmups?: number;
  /** Require identical growth in an empty window before the loop, the loop and an empty window after it, with no GC. */
  readonly matchEmptyWindow?: boolean;
}

export interface FrameAllocations {
  /** Whether two windows in a row reported nonnegative growth under the limit with no full collection. */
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
 * does not, and when they land depends on the machine's load, so windows go on for up to `settleMs` of CPU time, and
 * `windows` (four) at least. A loop that allocates once settled never has two clean windows in a row and is reported
 * unsettled with its last unclean window.
 */
export function measureFrameAllocations(run: (frames: number) => void, limit: number, options: FrameAllocationOptions = {}): FrameAllocations {
  const frames = options.frames ?? 200_000;
  for (let k = options.warmups ?? 2; k > 0; k--) run(frames);
  reportProbeProgress(`warmed up: ${options.warmups ?? 2} runs of ${frames} frames`);

  // Bytes allocated in a window: the heap's growth plus what each collection inside it freed, to the object. (V8's
  // total_allocated_bytes counts whole allocation buffers: two reads with nothing between differ by 60-230 kB, more
  // than a short window's frames allocate.) A full collection may sweep after its own statistics, so a window with one
  // is not clean. The collections run once, before the first window, and what V8 rebuilds after them (caches a full
  // collection clears: 5-8 kB for the stepper's frame, 20 kB for the heap read itself) is rebuilt by one frame and two
  // reads outside the windows, so the first window does not carry it. Four windows still run whatever the deadline
  // unless two clean ones come first, so that one late compile in the first does not decide the verdict.
  gc(); gc();
  const used = () => getHeapStatistics().used_heap_size;
  const profiler = new GCProfiler();
  profiler.start(); used(); run(1); used(); profiler.stop();
  // Warm the heap reader itself before comparing adjacent reads. Its first
  // few calls can still initialize fields of the statistics object.
  if (options.matchEmptyWindow) for (let i = 0; i < 32; i++) used();
  const deadline = cpuMs() + (options.settleMs ?? 60_000);
  let clean = 0, window = 0, lastPerFrame = 0, badWindow = 0, badPerFrame = 0, badCollections = 0;
  const least = options.windows ?? 4;
  while (clean < 2 && (window < least || cpuMs() < deadline)) {
    profiler.start();
    const start = options.matchEmptyWindow ? used() : 0;
    const before = used();
    run(frames);
    const after = used();
    const end = options.matchEmptyWindow ? used() : 0;
    let freed = 0, full = 0;
    const collections = profiler.stop()?.statistics ?? [];
    for (const c of collections) {
      freed += c.beforeGC.heapStatistics.usedHeapSize - c.afterGC.heapStatistics.usedHeapSize;
      if (c.gcType !== 'Scavenge' && c.gcType !== 'MinorMarkSweep') full++;
    }
    const perFrame = (after - before + freed) / frames;
    window++;
    lastPerFrame = perFrame;
    reportProbeProgress(`window ${window}: ${perFrame.toFixed(3)} B/frame${full ? `, ${full} full collection(s)` : ''}`);
    // Sweeping can outlive a collection and release memory in the next window. Negative growth is not
    // an allocation rate. Break the streak and require two fresh windows within the same CPU deadline.
    // Short loops cannot amortize the heap read itself. Compare all three deltas
    // exactly, rejecting a changing observer cost or even a minor collection.
    const empty = options.matchEmptyWindow;
    const ok = empty
      ? collections.length === 0 && before >= start && before - start === after - before && after - before === end - after
      : full === 0 && perFrame >= 0 && perFrame < limit;
    if (ok) {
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

function sampledRun(run: (frames: number) => void, frames: number): void {
  run(frames);
}

/**
 * Where `frames` more frames of the loop allocate, sampled every 64 bytes, for the message of a check that has failed:
 * the heap statistics measureFrameAllocations reads name no allocation. The inspector answers a call from this thread
 * before the call returns, so a check stays synchronous.
 */
export function sampleAllocations(run: (frames: number) => void, frames: number): string {
  const session = new Session();
  session.connect();
  try {
    let sites = ', the profiler returned nothing';
    const options = { samplingInterval: 64, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true };
    session.post('HeapProfiler.startSampling', options);
    sampledRun(run, frames);
    const inRun = (frame: { functionName: string; url: string }): boolean =>
      frame.functionName === 'sampledRun' && frame.url.endsWith('/frame-allocations.ts');
    session.post('HeapProfiler.stopSampling', (error, result) => {
      if (result) sites = sampledSites(result.profile, inRun) || ', nothing was allocated';
    });
    return `; in ${frames} more frames, sampled every 64 B${sites}`;
  } catch (error) {
    return `; sampling ${frames} more frames failed: ${error}`;
  } finally {
    session.disconnect();
  }
}

/** measureFrameAllocations, failing the test with the last unclean window when the loop does not settle. */
export function checkFrameAllocations(name: string, run: (frames: number) => void, limit: number, options: FrameAllocationOptions = {}): void {
  reportProbeProgress(name);
  const r = measureFrameAllocations(run, limit, options);
  if (!r.settled) {
    const sites = sampleAllocations(run, options.frames ?? 200_000);
    assert.equal(r.collections, 0, `${name}: full collection during a heap-size measurement (window ${r.window} of ${r.windows})${sites}`);
    assert.fail(`${name}: allocated ${r.perFrame.toFixed(2)} B/frame in window ${r.window} of ${r.windows}${sites}`);
  }
}
