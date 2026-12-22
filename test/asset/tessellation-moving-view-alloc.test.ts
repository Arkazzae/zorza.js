// A camera that moves but stays inside the hysteresis band is the usual frame of a moving view, so update() must
// not allocate for it either. Same method as tessellation-alloc.test.ts. Expose gc in this file's process only:
// node --test runs every file in its own process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PerformanceObserver } from 'node:perf_hooks';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createTessellationController, plane, type MeshInput, type TessellationProjection } from '../../src/asset/geometry.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

function viewAt(x: number, scale: number, maxEdgePixels: number): TessellationProjection {
  const cam = createCamera({ near: 0.1 });
  lookAt(cam, x * scale, -4.2 * scale, 6 * scale, 0, 0, 0);
  updateCamera(cam, 640, 480);
  return { clipFromLocal: Float32Array.from(cam.viewProj), width: 640, height: 480, maxEdgePixels };
}

// A window of this many calls holds the method's noise, 12 to 24 KB whatever the count, below 1 B per call. A
// collection the load brings into a window spoils it, and so does optimised code that arrives late, so up to eight
// windows run and the first clean one decides. A real allocation per call shows in every window.
const calls = 40_000;

async function bytesPerUpdate(mesh: MeshInput, levels: number, planned: TessellationProjection, a: TessellationProjection, b: TessellationProjection) {
  const controller = createTessellationController(mesh, { levels, prepare: input => input });
  assert.equal(await controller.update(planned), true);
  assert.equal(await controller.update(a), false, 'the first view must fit the published plan');
  assert.equal(await controller.update(b), false, 'the second view must fit the published plan');
  for (let i = 0; i < 5000; i++) controller.update(i % 2 ? a : b);
  // The observer hears about a collection a few ticks after it ran.
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 10)); };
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
    for (let i = 0; i < calls; i++) controller.update(i % 2 ? a : b);
    const after = process.memoryUsage().heapUsed;
    await settle();
    observer.disconnect();
    const perCall = (after - before) / calls;
    clean = collections === 0 && perCall < 1;
    windows.push(`${perCall.toFixed(2)} B per update with ${collections} collections`);
  }
  const triangles = controller.triangles;
  controller.destroy();
  return { clean, report: `${windows.join(', ')}; ${calls} updates per window, ${triangles} triangles published` };
}

test('update() with a view nudged inside the hysteresis band allocates nothing', async t => {
  const { clean, report } = await bytesPerUpdate({ name: 'ground', ...plane(4, 4, 3, 3) }, 3,
    viewAt(0.4, 1, 8), viewAt(0.4, 1, 8), viewAt(0.401, 1, 8));
  t.diagnostic(report);
  assert.ok(clean, report);
});

test('update() with a view moved far enough inside the band that every edge is measured allocates nothing', async t => {
  // A dolly of 3% each way: the plan still fits, but no bound on the change of a projected length clears the band.
  const { clean, report } = await bytesPerUpdate({ name: 'ground', ...plane(4, 4, 1, 1) }, 4,
    viewAt(0.4, 1, 64), viewAt(0.4, 1.03, 64), viewAt(0.4, 0.97, 64));
  t.diagnostic(report);
  assert.ok(clean, report);
});
