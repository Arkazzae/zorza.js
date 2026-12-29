import test from 'node:test';
import assert from 'node:assert/strict';
import { handleSplit } from '../../src/core/handle.ts';
import { MAX_SMALL_SLOTS, nextGeneration, SMALL_SLOT_MASK, SMALL_SPLIT } from '../../src/core/handle-slots.ts';

test('the split of the small handle spaces is the one handleSplit gives', () => {
  assert.deepEqual(SMALL_SPLIT, handleSplit(MAX_SMALL_SLOTS));
  assert.equal(SMALL_SLOT_MASK, 2 ** SMALL_SPLIT.slotBits - 1);
  assert.equal(nextGeneration(SMALL_SPLIT.genLimit - 1, SMALL_SPLIT.genLimit), SMALL_SPLIT.genLimit);
  assert.equal(nextGeneration(SMALL_SPLIT.genLimit, SMALL_SPLIT.genLimit), 1);
});
