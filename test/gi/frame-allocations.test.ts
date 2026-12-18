import test from 'node:test';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

test('a moving GI scene solves and uploads its probes without allocating once warm', async () => {
  await checkAllocationProbe(new URL('./frame-alloc-probe.ts', import.meta.url));
});
