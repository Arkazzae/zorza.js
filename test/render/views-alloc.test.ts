import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runProbe } from '../support/probe-process.ts';

const probe = fileURLToPath(new URL('./views-alloc-probe.ts', import.meta.url));

test('WebGPU temporal views allocate nothing per frame beyond the same views without the resolve', async t => {
  const result = await runProbe([probe]);
  t.diagnostic(result.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});
