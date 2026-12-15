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
  let collections = 0;
  const observer = new PerformanceObserver(list => { collections += list.getEntries().length; });
  observer.observe({ entryTypes: ['gc'] });
  // The observer hears about a collection a few ticks after it ran.
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 10)); };
  gc();
  await settle();
  collections = 0;
  const calls = 200_000;
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < calls; i++) controller.update(projection);
  const after = process.memoryUsage().heapUsed;
  await settle();
  observer.disconnect();
  const perCall = (after - before) / calls;
  assert.equal(collections, 0, `${collections} collections during ${calls} unchanged updates`);
  assert.ok(perCall < 1, `${perCall.toFixed(2)} B per unchanged update`);
  assert.equal(await settled, false);
  controller.destroy();
});
