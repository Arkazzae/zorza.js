// A view that moved inside the hysteresis band must cost a small part of a rebuild of the same plan, here 84,309
// triangles. Timed as interleaved pairs, so a busy machine slows both sides alike, and compared by medians.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { loadavg } from 'node:os';
import { createTessellationController, plane, type TessellationProjection } from '../../src/asset/geometry.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

const source = { name: 'ground', ...plane(4, 4, 3, 3) };
function viewAt(distance: number, x = 0.4): TessellationProjection {
  const cam = createCamera({ near: 0.1 });
  lookAt(cam, x, -0.7 * distance, distance, 0, 0, 0);
  updateCamera(cam, 1920, 1080);
  return { clipFromLocal: Float32Array.from(cam.viewProj), width: 1920, height: 1080, maxEdgePixels: 6 };
}
const median = (values: number[]) => values.slice().sort((a, b) => a - b)[values.length >> 1];

async function compare(t: TestContext, a: TessellationProjection, b: TessellationProjection) {
  const planned = viewAt(5);
  const controller = createTessellationController(source, { levels: 7, prepare: mesh => mesh });
  assert.equal(await controller.update(planned), true);
  assert.equal(controller.triangles, 84_309);
  assert.equal(await controller.update(a), false);
  assert.equal(await controller.update(b), false);
  const moving: number[] = [], rebuilding: number[] = [];
  for (let pair = 0; pair < 9; pair++) {
    let start = performance.now();
    for (let i = 0; i < 20; i++) controller.update(i % 2 ? a : b);
    moving.push((performance.now() - start) / 20);
    const fresh = createTessellationController(source, { levels: 7, prepare: mesh => mesh });
    start = performance.now();
    const published = fresh.update(planned);
    rebuilding.push(performance.now() - start);
    assert.equal(await published, true);
    fresh.destroy();
  }
  controller.destroy();
  const ratio = median(moving) / median(rebuilding);
  const report = `moving ${median(moving).toFixed(3)} ms, rebuild ${median(rebuilding).toFixed(1)} ms, ratio ${(100 * ratio).toFixed(2)}%, load ${loadavg()[0].toFixed(1)}`;
  t.diagnostic(report);
  assert.ok(ratio <= 0.1, report);
}

test('a view nudged inside the band costs at most 10% of a rebuild', { timeout: 300_000 }, async t => {
  await compare(t, viewAt(5, 0.4005), viewAt(5, 0.3995));
});

test('a dolly of 4% each way, which leaves edges to measure, costs at most 10% of a rebuild', { timeout: 300_000 }, async t => {
  await compare(t, viewAt(5 * 1.04), viewAt(5 * 0.96));
});
