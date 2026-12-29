import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { GCProfiler, getHeapCodeStatistics } from 'node:v8';
import { measureFrameAllocations } from '../support/frame-allocations.ts';
import { sampledSites } from '../support/sampled-sites.ts';

type RunFrames = (frames: number) => void;

function sampleFrames(run: RunFrames, keep?: object[]): void {
  run(1_000);
  // Escape into caller storage so V8 cannot eliminate these allocations.
  if (keep) for (let i = 0; i < keep.length; i++) keep[i] = { i };
}

type Sample = { callFrame: { functionName: string; url: string }; selfSize: number; children: Sample[] };

const inSampleFrames = (frame: Sample['callFrame']): boolean => frame.functionName === 'sampleFrames' && frame.url.endsWith('/exact-heap.ts');

function sampledBytes(node: Sample, inFrame = false): number {
  const active = inFrame || inSampleFrames(node.callFrame);
  return (active ? node.selfSize : 0) + node.children.reduce((sum, child) => sum + sampledBytes(child, active), 0);
}

// V8's own code: machine code and bytecode with their metadata, which a compile adds to and a collection takes from.
// Reading it completes the sweeping a collection left running.
const codeBytes = (): number => {
  const code = getHeapCodeStatistics();
  return code.code_and_metadata_size + code.bytecode_and_metadata_size;
};

/**
 * Observer windows that run unless two clean ones come first, however few fit in the 3 s of CPU time. Four were too few
 * for the Linux runner: the frame with a water filled the time with them, and the last still held 2.4 kB of V8's own.
 */
const LEAST_WINDOWS = 12;

export async function checkExactHeap(name: string, run: RunFrames, frames?: number, observerLimit: number | null | 'empty' = 0.01): Promise<void> {
  // V8, which compiles on this thread in these probes, tiers a function up at a point fixed by how far the loop has
  // run, so a slow machine, fitting fewer windows in the time, can sample frames a compile lands in: on the Linux
  // runner, whenever only four windows fitted, the 2D text scene's prepare was compiled for TurboFan in the sampled
  // frames, and the profiler charged the 9,744 B the compile made to the probe's frame. A fixed count could not replace
  // the deadline: the pose probe without inlining still allocates after 32 of its short windows, of which a fast
  // machine fits some 280.
  const measured = measureFrameAllocations(run, typeof observerLimit === 'number' ? observerLimit : 0.01,
    { settleMs: 3000, frames, matchEmptyWindow: observerLimit === 'empty', windows: LEAST_WINDOWS });
  if (observerLimit === 'empty') assert.ok(measured.settled, `${name}: heap growth differs from empty windows or GC ran`);
  else if (observerLimit !== null) assert.ok(measured.settled, `${name}: global heap grew ${measured.perFrame} B/frame`);
  await sampleExactly(name, run, { observerInclusiveBPerFrame: measured.perFrame, observerWindows: measured.windows }, 4);
}

/**
 * The frames a game runs before V8 has optimized what it calls once a frame: from the loop's first call, frames 2,000
 * to 3,000 (1,000 frames, the positive control's 1,000, then the 1,000 sampled), every allocation counted. A function called
 * once a frame runs below TurboFan for thousands of frames, where Math.abs and Math.fround are calls whose results are
 * boxed (setSpritePoseYUp boxed two numbers a call through Math.abs for its first 17,000 calls), and checkExactHeap,
 * which samples only once the loop has settled, never sees it. The probes run V8's compiles on the main thread, so the
 * tiers land at the same frame on every machine. Only for a loop whose code below its entry point V8 has optimized
 * already, and in which no compile lands then: the profiler charges a compile's objects to the frame that runs.
 */
export async function checkEarlyFrames(name: string, run: RunFrames): Promise<void> {
  await sampleExactly(`${name}, early frames`, run, {});
}

/**
 * Samples 1,000 frames, and again, `runs` times at most, while the frames that allocated are ones V8 compiled code in:
 * what a frame allocates itself comes back in every run, a compile does not.
 */
async function sampleExactly(name: string, run: RunFrames, observed: object, runs = 1): Promise<void> {
  const session = new Session();
  session.connect();
  const options = { samplingInterval: 1, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true };
  try {
    sampleFrames(run);
    const keep = new Array<object>(64);
    await session.post('HeapProfiler.startSampling', options);
    sampleFrames(run, keep);
    const control = sampledBytes((await session.post('HeapProfiler.stopSampling')).profile.head);
    assert.ok(control > 0, 'the same stack records the escaping positive control');
    for (let left = runs; ; left--) {
      await session.post('HeapProfiler.startSampling', options);
      // What V8 did meanwhile: the profiler charges a compile's allocations to the frame that was running.
      const collections = new GCProfiler();
      collections.start();
      const code = codeBytes();
      sampleFrames(run);
      const compiled = codeBytes() - code;
      const collected = collections.stop()?.statistics.length ?? 0;
      const { profile } = await session.post('HeapProfiler.stopSampling');
      const bytes = sampledBytes(profile.head);
      console.log(JSON.stringify({ name, sampledBytes: bytes, positiveControlBytes: control, ...observed }));
      if (bytes > 0 && compiled !== 0 && left > 1) continue;
      assert.equal(bytes, 0, `${name}: sampled ${bytes} B in 1,000 frames, while V8's code and bytecode changed by `
        + `${compiled < 0 ? '' : '+'}${compiled} B and it ran ${collected} collection(s)${sampledSites(profile, inSampleFrames)}`);
      return;
    }
  } finally {
    session.disconnect();
  }
}
