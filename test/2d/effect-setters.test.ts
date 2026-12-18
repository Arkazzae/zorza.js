import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

for (const backend of ['webgpu', 'webgl2']) {
  test(backend + ' 2D range and hook setters update uniforms in place and allocate nothing', async () => {
    const outputs = await checkAllocationProbe(new URL('./effect-setters-alloc-probe.ts', import.meta.url), [backend]);
    for (const output of outputs) assert.match(output, /"sampledBytes":0,/);
  });
}
