// Run by stepper.test.ts in a process of its own: a frame of the fixed-rate loop allocates nothing, with or without a
// budget, while tempo, pause and single steps change under it, and whatever reads the steps, the dropped time and the
// interpolation fraction each frame. The elapsed times are heap numbers already (an array of generic elements), as a
// requestAnimationFrame delta is: a caller that unboxes a double and passes it to a call it did not inline boxes it
// again, which is the caller's allocation, not the stepper's.

import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { Stepper } from '../../src/core/index.ts';
import { measureFrameAllocations } from '../support/frame-allocations.ts';

type RunFrames = (frames: number) => void;

function sampleFrames(run: RunFrames, keep?: object[]): void {
  run(1_000);
  // Escape into caller storage so V8 cannot eliminate these allocations.
  if (keep) for (let i = 0; i < keep.length; i++) keep[i] = { i };
}

type Sample = { callFrame: { functionName: string; url: string }; selfSize: number; children: Sample[] };

function sampledBytes(node: Sample, inFrame = false): number {
  const active = inFrame || (node.callFrame.functionName === 'sampleFrames' && node.callFrame.url.endsWith('/stepper-alloc-probe.ts'));
  return (active ? node.selfSize : 0) + node.children.reduce((sum, child) => sum + sampledBytes(child, active), 0);
}

async function checkFrameAllocations(name: string, run: RunFrames): Promise<void> {
  // A loaded host can give the heavy callback only a few windows in three wall-clock seconds.
  const measured = measureFrameAllocations(run, 0.01, { settleMs: 10_000 });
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
    assert.equal(bytes, 0, `${name}: sampled ${bytes} B in 1,000 frames`);
    assert.ok(measured.settled, `${name}: sampled 0 B, but global heap grew ${measured.perFrame} B/frame (window ${measured.window} of ${measured.windows})`);
    console.log(JSON.stringify({ name, sampledBytes: bytes, positiveControlBytes: control, observerInclusiveBPerFrame: measured.perFrame }));
  } finally {
    session.disconnect();
  }
}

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

await checkFrameAllocations('advance and its three readings, capped', frames => {
  for (let n = 0; n < frames; n++) frame(capped, n);
});
await checkFrameAllocations('advance and its three readings, with a step V8 does not inline', frames => {
  for (let n = 0; n < frames; n++) frame(heavy, n);
});
await checkFrameAllocations('advance and its three readings, under a budget', frames => {
  for (let n = 0; n < frames; n++) frame(budgeted, n);
});
let pauseAfterTick = false;
const selfPausing = new Stepper({ rate: 40, maxSteps: 16 }, h => {
  step(h);
  selfPausing.paused = pauseAfterTick;
});
await checkFrameAllocations('callback pauses and retains backlog', frames => {
  for (let n = 0; n < frames; n++) {
    selfPausing.paused = false;
    pauseAfterTick = (n & 3) === 0;
    frame(selfPausing, n);
  }
});
const tempos = generic.slice(0, 4) as number[];
for (let i = 0; i < 4; i++) tempos[i] = 0.5 + i * 0.35;
await checkFrameAllocations('tempo changes, pauses and single steps', frames => {
  for (let n = 0; n < frames; n++) {
    capped.tempo = tempos[n & 3];
    capped.paused = (n & 4) !== 0;
    if (capped.paused) capped.singleStep();
    frame(capped, n);
    read[0] = capped.tempo;
  }
});
// The readings above were not all zero or whole numbers, which V8 keeps without boxing.
if (!(capped.fraction > 0 && capped.fraction % 1 !== 0) || !(heavy.droppedTime > 0)) {
  throw new Error(`degenerate readings: fraction ${capped.fraction}, dropped ${heavy.droppedTime}`);
}
