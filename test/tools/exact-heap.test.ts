import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMPILE_FLAGS } from '../allocations/flag-sets.ts';
import { runProbe } from '../support/probe-process.ts';

const probe = fileURLToPath(new URL('./exact-heap-probe.ts', import.meta.url));

test('the heap probe samples again when V8 compiled in its frames, and still fails a frame that allocates', async () => {
  const [compiled, allocated] = await Promise.all(['compile', 'allocate'].map(mode => runProbe([...COMPILE_FLAGS, probe, mode])));
  assert.equal(compiled.status, 0, compiled.stderr);
  const sampled = [...compiled.stdout.matchAll(/"sampledBytes":(\d+)/g)].map(m => Number(m[1]));
  assert.ok(sampled.length > 1 && sampled[0] > 0 && sampled.at(-1) === 0, `sampled ${sampled.join(', ')} B`);
  assert.notEqual(allocated.status, 0);
  assert.match(allocated.stderr, /compile: sampled \d+ B in 1,000 frames/);
});
