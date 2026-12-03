import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

test('the allocation check detects new objects even when only their last few references survive', () => {
  const ring = new Array<{ frame: number }>(32);
  assert.throws(() => checkFrameAllocations('new object per frame', frames => {
    for (let frame = 0; frame < frames; frame++) ring[frame % ring.length] = { frame };
  }, 4), /new object per frame: (allocated|collection)/);
  assert.equal(ring[31].frame, 199_999);
});
