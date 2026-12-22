import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { COMPILE_FLAGS } from '../allocations/flag-sets.ts';
import { runProbe } from '../support/probe-process.ts';

const probe = fileURLToPath(new URL('./screen-effects-alloc-probe.ts', import.meta.url));

for (const backend of ['webgpu', 'webgl2']) for (const chain of ['fxaa', 'smaa', 'blur']) {
  test(`${backend}: a steady frame of the ${chain} chain allocates nothing of its own`, async (t) => {
    const result = await runProbe([...COMPILE_FLAGS, probe, backend, chain]);
    t.diagnostic(result.stdout.trim());
    assert.equal(result.status, 0, result.stderr);
  });
}
