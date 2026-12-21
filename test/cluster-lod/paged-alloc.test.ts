import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMPILE_FLAGS } from '../allocations/flag-sets.ts';
import { runProbe } from '../support/probe-process.ts';

// Under the default inlining only: with a smaller inlining budget the cut traversal of every cluster mesh boxes the
// doubles it passes to inverseRotate, paged or not.
test('frames of a settled group-paged mesh allocate nothing', async () => {
  const run = await runProbe([...COMPILE_FLAGS, fileURLToPath(new URL('./paged-alloc-probe.ts', import.meta.url))]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /"name":"every page resident","sampledBytes":0,/);
  assert.match(run.stdout, /"name":"pages still wanted over budget","sampledBytes":0,/);
});
