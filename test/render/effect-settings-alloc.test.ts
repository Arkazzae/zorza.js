import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { checkAllocationProbe, COMPILE_FLAGS } from '../allocations/flag-sets.ts';
import { runProbe } from '../support/probe-process.ts';

// engine.post is a plain record: the start's effect pipelines (renderer.ts ensureEffects) must leave a write and the
// frame's reads as cheap as they were.
const probe = new URL('./effect-settings-alloc-probe.ts', import.meta.url);

test('after the first frame, writing fractions to post.bloom or to a setting without pipelines allocates nothing', async () => {
  for (const [which, name] of [['writes', 'post.bloom writes of changing fractions'], ['writes-unwatched', 'post.focusDistance writes of changing fractions']]) {
    const outputs = await checkAllocationProbe(probe, [which]);
    for (const output of outputs) assert.match(output, new RegExp(`"name":"${name.replace('.', '\\.')}","sampledBytes":0,`));
  }
});

// Under the default inlining only: these frames allocate under the smaller inlining budgets on 94eafeb3 too (16 and
// 112 B a frame), which is the allocation lane's.
test('frames with bloom at a fraction, auto exposure and depth of field allocate nothing', async () => {
  const run = await runProbe([...COMPILE_FLAGS, fileURLToPath(probe), 'frames']);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /"name":"frames with bloom 0\.35, auto exposure and depth of field","sampledBytes":0,/);
});
