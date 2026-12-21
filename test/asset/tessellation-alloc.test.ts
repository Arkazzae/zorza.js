// An unchanged view is the documented per-frame case, so update() must not allocate for it.
// Expose gc in this file's process only: node --test runs every file in its own process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PerformanceObserver } from 'node:perf_hooks';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createTessellationController } from '../../src/asset/geometry.ts';
import { perspectiveReverseZ } from '../../src/core/math/mat4.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

test('update() with an unchanged view allocates nothing', async () => {
  const quad = { name: 'quad', positions: [0, 0, -2, 1, 0, -2, 1, 1, -2, 0, 1, -2], indices: [0, 1, 2, 0, 2, 3] };
  const controller = createTessellationController(quad, { levels: 3, prepare: mesh => mesh });
  const projection = { clipFromLocal: perspectiveReverseZ(new Float32Array(16), 1, 1, 0.1), width: 640, height: 640, maxEdgePixels: 40 };
  assert.equal(await controller.update(projection), true);
  const settled = controller.update(projection);
  for (let i = 0; i < 2000; i++) controller.update(projection);
  // The observer hears about a collection a few ticks after it ran.
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 10)); };
  const calls = 200_000;
  // As in tessellation-moving-view-alloc.test.ts: the load can spoil a window, with a collection or with optimised
  // code that arrives late; a real allocation per call shows in every one. The first clean window of up to eight decides.
  const windows: string[] = [];
  let clean = false;
  for (let window = 0; window < 8 && !clean; window++) {
    let collections = 0;
    const observer = new PerformanceObserver(list => { collections += list.getEntries().length; });
    observer.observe({ entryTypes: ['gc'] });
    gc();
    await settle();
    collections = 0;
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < calls; i++) controller.update(projection);
    const after = process.memoryUsage().heapUsed;
    await settle();
    observer.disconnect();
    const perCall = (after - before) / calls;
    clean = collections === 0 && perCall < 1;
    windows.push(`${perCall.toFixed(2)} B per unchanged update with ${collections} collections`);
  }
  assert.ok(clean, windows.join(', '));
  assert.equal(await settled, false);
  controller.destroy();
});
