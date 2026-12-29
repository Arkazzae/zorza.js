// The frame of 64 shaped voices allocates nothing: see rooms-alloc-probe.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

test('64 voices with filters, sends, curves, air and occlusion allocate nothing a frame', async () => {
  for (const output of await checkAllocationProbe(new URL('./rooms-alloc-probe.ts', import.meta.url))) {
    assert.match(output, /"name":"frames","sampledBytes":0,/);
  }
});
