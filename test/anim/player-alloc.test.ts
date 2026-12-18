// No allocation per frame in the player's taught loop: player-alloc-probe.ts runs it in processes of its own, under
// each inlining flag set, and samples every allocation site (test/allocations/exact-heap.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

test('play, stop, trigger, params and the listeners allocate nothing per frame, under each inlining flag set', async () => {
  const outputs = await checkAllocationProbe(new URL('./player-alloc-probe.ts', import.meta.url));
  for (const output of outputs) {
    assert.match(output, /"name":"the taught loop of eight heroes and one with a graph","sampledBytes":0,/);
  }
});
