// The frame of several listeners allocates nothing: see listeners-alloc-probe.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

test('four listeners and 24 voices that pass between them allocate nothing a frame', async () => {
  for (const output of await checkAllocationProbe(new URL('./listeners-alloc-probe.ts', import.meta.url))) {
    assert.match(output, /"name":"frames","sampledBytes":0,/);
  }
});
