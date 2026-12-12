import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { measureFrameAllocations } from '../support/frame-allocations.ts';

type RunFrames = (frames: number) => void;

function sampleFrames(run: RunFrames, keep?: object[]): void {
  run(1_000);
  // Escape into caller storage so V8 cannot eliminate these allocations.
  if (keep) for (let i = 0; i < keep.length; i++) keep[i] = { i };
}

type Sample = { callFrame: { functionName: string; url: string }; selfSize: number; children: Sample[] };

function sampledBytes(node: Sample, inFrame = false): number {
  const active = inFrame || (node.callFrame.functionName === 'sampleFrames' && node.callFrame.url.endsWith('/exact-heap.ts'));
  return (active ? node.selfSize : 0) + node.children.reduce((sum, child) => sum + sampledBytes(child, active), 0);
}

export async function checkExactHeap(name: string, run: RunFrames, frames?: number, observerLimit: number | null = 0.01): Promise<void> {
  const measured = measureFrameAllocations(run, observerLimit ?? 0.01, { settleMs: 3000, frames });
  if (observerLimit !== null) assert.ok(measured.settled, `${name}: global heap grew ${measured.perFrame} B/frame`);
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
    await session.post('HeapProfiler.startSampling', options);
    sampleFrames(run);
    const bytes = sampledBytes((await session.post('HeapProfiler.stopSampling')).profile.head);
    console.log(JSON.stringify({ name, sampledBytes: bytes, positiveControlBytes: control, observerInclusiveBPerFrame: measured.perFrame }));
    assert.equal(bytes, 0, `${name}: sampled ${bytes} B in 1,000 frames`);
  } finally {
    session.disconnect();
  }
}

