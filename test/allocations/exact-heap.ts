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

// V8's own code: machine code and bytecode with their metadata, which only a compile adds to and only a collection
// takes from. Reading it completes the sweeping a collection left running.
const codeBytes = (): number => {
  const code = getHeapCodeStatistics();
  return code.code_and_metadata_size + code.bytecode_and_metadata_size;
};

/** Windows the sampled frames may take to find one in which V8 neither compiled nor collected. */
const WINDOWS = 5;

type ProfilerSession = InstanceType<typeof Session>;
const options = { samplingInterval: 1, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true };

/** 1,000 sampled frames, and what V8 did meanwhile: the code it added and the collections it ran. */
async function sampleWindow(session: ProfilerSession, run: RunFrames) {
  await session.post('HeapProfiler.startSampling', options);
  const collections = new GCProfiler();
  collections.start();
  const before = codeBytes();
  sampleFrames(run);
  const compiled = codeBytes() - before;
  const collected = collections.stop()?.statistics.length ?? 0;
  const { profile } = await session.post('HeapProfiler.stopSampling');
  return { profile, compiled, collected };
}

export async function checkExactHeap(name: string, run: RunFrames, frames?: number, observerLimit: number | null = 0.01): Promise<void> {
  const measured = measureFrameAllocations(run, observerLimit ?? 0.01, { settleMs: 3000, frames });
  if (observerLimit !== null) assert.ok(measured.settled, `${name}: global heap grew ${measured.perFrame} B/frame`);
  const session = new Session();
  session.connect();
  try {
    sampleFrames(run);
    const keep = new Array<object>(64);
    await session.post('HeapProfiler.startSampling', options);
    sampleFrames(run, keep);
    const control = sampledBytes((await session.post('HeapProfiler.stopSampling')).profile.head);
    assert.ok(control > 0, 'the same stack records the escaping positive control');
    // V8 tiers a function up once it has run enough, at a point fixed by how far the loop has run, and how far it has
    // run by now depends on how many observer windows the machine's speed fitted in their CPU time. So a compile can
    // land in the sampled frames, and the profiler charges the code it makes to whichever frame was running: the 2D
    // text scene's prepare, compiled for TurboFan between frames 16,000 and 17,000 of its probe, put 9,744 B on its
    // caller on the Linux runner whenever four observer windows had run. A window in which V8 added code, or ran a
    // collection (which can free old code as fast), measured V8 along with the frames: it is set aside whatever it
    // read, and the next 1,000 frames are sampled instead. The first window without either decides, and fails at once
    // if the frames allocated anything.
    let window = await sampleWindow(session, run), aside = 0;
    while ((window.compiled !== 0 || window.collected !== 0) && ++aside < WINDOWS) window = await sampleWindow(session, run);
    const { profile, compiled, collected } = window;
    const sites = sampledSites(profile, inSampleFrames);
    if (aside === WINDOWS) {
      assert.fail(`${name}: V8 compiled or collected in each of ${WINDOWS} windows of 1,000 frames (the last: code and `
        + `bytecode ${compiled < 0 ? '' : '+'}${compiled} B, ${collected} collection(s)), so none shows what the frames allocate${sites}`);
    }
    const bytes = sampledBytes(profile.head);
    console.log(JSON.stringify({ name, sampledBytes: bytes, positiveControlBytes: control, observerInclusiveBPerFrame: measured.perFrame,
      windowsSetAside: aside }));
    assert.equal(bytes, 0, `${name}: sampled ${bytes} B in 1,000 frames, in which V8 neither compiled nor collected${sites}`);
  } finally {
    session.disconnect();
  }
}
