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
test('the allocation check waits for a loop that settles, within its budget', () => {
  const ring = new Array<{ frame: number }>(32);
  const settlingAfter = (runs: number) => {
    let run = 0;
    return (frames: number) => {
      if (run++ < runs) for (let frame = 0; frame < frames; frame++) ring[frame % ring.length] = { frame };
    };
  };
  // Two warm-up runs, then three windows that allocate: the fourth and fifth windows are clean.
  checkFrameAllocations('settles after five runs', settlingAfter(5), 4, { frames: 20_000 });
  assert.throws(() => checkFrameAllocations('settles too late', settlingAfter(5), 4, { frames: 20_000, settleMs: 0 }),
    /settles too late: allocated [\d.]+ B\/frame in window 2 of 2/);
});
