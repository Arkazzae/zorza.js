import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { COMPILE_FLAGS } from '../allocations/flag-sets.ts';
import { runProbe } from '../support/probe-process.ts';

const probe = fileURLToPath(new URL('./upscale-alloc-probe.ts', import.meta.url));

for (const kind of ['plain', 'taa', 'upscale']) {
  test(`a steady ${kind} frame allocates nothing of its own`, async (t) => {
    const result = await runProbe([...COMPILE_FLAGS, probe, kind]);
    t.diagnostic(result.stdout.trim());
    assert.equal(result.status, 0, result.stderr);
  });
}
