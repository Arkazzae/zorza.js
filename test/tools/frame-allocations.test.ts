import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

test('the allocation check detects new objects even when only their last few references survive', () => {
  const ring = new Array<{ frame: number }>(32);
  assert.throws(() => checkFrameAllocations('new object per frame', frames => {
    for (let frame = 0; frame < frames; frame++) ring[frame % ring.length] = { frame };
  }, 4, { settleMs: 1000 }), /new object per frame: (allocated|full collection)/);
  assert.equal(ring[31].frame, 199_999);
});

// A loop that allocates in its first runs and then stops stands for code whose optimizing compile lands late: the
// check waits for two clean windows in a row, and fails only when the loop has not settled within settleMs.
const ring = new Array<{ frame: number }>(32);
const settlingAfter = (runs: number) => {
  let run = 0;
  return (frames: number) => {
    if (run++ < runs) for (let frame = 0; frame < frames; frame++) ring[frame % ring.length] = { frame };
  };
};

test('the allocation check waits for a loop that settles, within its budget', () => {
  // Two warm-up runs and the single frame before the windows, then two windows that allocate: the third and fourth
  // windows are clean.
  checkFrameAllocations('settles after five runs', settlingAfter(5), 4, { frames: 20_000 });
  // With no time to settle, four windows still run: one unclean window, as a loaded machine's late compile makes, is
  // followed by two clean ones; a loop that allocates in all four fails.
  checkFrameAllocations('one late window', settlingAfter(4), 4, { frames: 20_000, settleMs: 0 });
  assert.throws(() => checkFrameAllocations('settles too late', settlingAfter(7), 4, { frames: 20_000, settleMs: 0 }),
    /settles too late: allocated [\d.]+ B\/frame in window 4 of 4/);
});

test('the settle budget counts CPU time, which a loaded machine does not stretch', () => {
  // Every run first waits 150 ms without running, as a loop on a loaded machine waits for a core. Five windows
  // allocate and the sixth and seventh are clean: a budget of 300 ms on the clock would end the windows after four.
  const idle = new Int32Array(new SharedArrayBuffer(4));
  const settle = settlingAfter(8);
  checkFrameAllocations('waiting windows', frames => { Atomics.wait(idle, 0, 0, 150); settle(frames); }, 4, { frames: 20_000, settleMs: 300 });
});
