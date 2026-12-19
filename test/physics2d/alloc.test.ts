import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

test('2D steps of resting circles, box stacks and a pile, and writing 2,000 poses allocate nothing', async () => {
  const outputs = await checkAllocationProbe(new URL('./alloc-probe.ts', import.meta.url));
  for (const output of outputs) assert.equal(output.match(/"sampledBytes":0,/g)?.length, 4, output);
});
