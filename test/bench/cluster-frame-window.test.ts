import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FrameWindow } from '../../bench/cluster-lod/gpu/frame-window.ts';

test('GPU results use the submitted frame even when delivered during later draws', () => {
  const w = new FrameWindow(25, 4);
  // On submissions 25–28 two warm-up results and just the first two measured results arrive.
  for (const id of [23,24,25,26]) w.collect(id, 0, id, id + 0.1);
  assert.deepEqual(w.main, [25,26]);
  assert.equal(w.complete, false);
  // Draining may see a duplicate, a different view, and a sample beyond the interval.
  for (const id of [26,28,29]) w.collect(id, 0, id, id + 0.1);
  for (const view of [undefined, null, 1]) w.collect(27, view, 99, 99);
  assert.equal(w.complete, false);
  w.collect(27, 0, 27, 27.1);
  assert.equal(w.complete, true);
  assert.deepEqual(w.main, [25,26,28,27]);
  assert.deepEqual(w.total, [25.1,26.1,28.1,27.1]);
});

test('missing samples stay missing and invalid times fail explicitly', () => {
  const w = new FrameWindow(10, 2);
  for (const id of [undefined, 0, 9, 10, 10, 12, 13]) w.collect(id, 0, 1, 2);
  assert.deepEqual(w.total, [2]);
  assert.equal(w.complete, false);
  assert.throws(() => w.collect(11, 0, 1, NaN), /timing/);
  assert.equal(w.complete, false);
});
