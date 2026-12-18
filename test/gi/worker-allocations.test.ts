import test from 'node:test';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

test('warm GI worker sweeps and spatial updates dispatch and collect with no sampled engine allocations', async () => {
  await checkAllocationProbe(new URL('./worker-alloc-probe.ts', import.meta.url));
});
