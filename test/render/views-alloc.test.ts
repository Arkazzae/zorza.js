import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import v8 from 'node:v8';
import { measureFrameAllocations } from '../support/frame-allocations.ts';
import { runProbe } from '../support/probe-process.ts';

const probe = fileURLToPath(new URL('./views-alloc-probe.ts', import.meta.url));

test('WebGPU temporal views allocate nothing per frame beyond the same views without the resolve', async t => {
  const result = await runProbe([probe]);
  t.diagnostic(result.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});

test('negative growth invalidates the allocation baseline until two fresh clean windows', t => {
  // Two reads outside the windows, then four before/after pairs. The second window loses memory.
  const reads = [0, 0, 100, 102, 102, 80, 80, 84, 84, 90];
  const heap = v8.getHeapStatistics();
  let next = 0;
  const mock = t.mock.method(v8, 'getHeapStatistics', () => ({ ...heap, used_heap_size: reads[next++] }));
  syncBuiltinESMExports();
  try {
    const result = measureFrameAllocations(() => {}, 8, { frames: 2, warmups: 0, settleMs: 0 });
    assert.equal(result.settled, true);
    assert.equal(result.windows, 4);
    assert.equal(result.perFrame, 3);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
