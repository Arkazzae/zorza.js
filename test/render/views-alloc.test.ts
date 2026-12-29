import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import v8 from 'node:v8';
import { initForwardPass, setClearColor } from '../../src/render/forward-pass.ts';
import { measureFrameAllocations } from '../support/frame-allocations.ts';
import { runProbe } from '../support/probe-process.ts';

const probe = fileURLToPath(new URL('./views-alloc-probe.ts', import.meta.url));

test('WebGPU temporal views allocate nothing per frame beyond the same views without the resolve', async t => {
  const result = await runProbe([probe]);
  t.diagnostic(result.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});

test('a view\'s own values allocate nothing per frame', async t => {
  const result = await runProbe([fileURLToPath(new URL('./view-values-alloc-probe.ts', import.meta.url))]);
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

test('forward and split views keep one clear record and update only changed channels', () => {
  for (const a of [0, 1]) {
    const pass = initForwardPass(undefined, a);
    const clear = pass.color.clearValue as GPUColorDict;
    assert.equal(pass.colorA.clearValue, clear);
    const writes: string[] = [];
    pass.color.clearValue = pass.colorA.clearValue = new Proxy(clear, {
      set(target, key, value) { writes.push(String(key)); return Reflect.set(target, key, value); },
    });
    setClearColor(pass, [0.1, 0.2, 0.3]);
    setClearColor(pass, [0.1, 0.2, 0.3]);
    setClearColor(pass, [0.1, 0.9, 0.3]);
    assert.deepEqual(writes, ['r', 'g', 'b', 'g']);
    assert.equal(pass.color.clearValue, pass.colorA.clearValue);
    assert.deepEqual(pass.colorA.clearValue, { r: 0.1, g: 0.9, b: 0.3, a });
  }
});
