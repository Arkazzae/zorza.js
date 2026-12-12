import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { Stepper } from '../../src/core/stepper.ts';
import { createEngine } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

test('an invalid or stale frame timestamp gives the stepper no time and preserves the reference', async t => {
  const mesh = buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  const fake = createFakeGl(), canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
  const engine = await createEngine(canvas, { backend: 'webgl2' });
  t.after(() => engine.destroy());
  const scene = await engine.createScene({ meshes: [mesh] }), camera = engine.createCamera();
  const stepper = new Stepper({ rate: 60, maxSteps: 4 }, () => {});
  const seen: number[] = [];
  const update = (dt: number): void => { stepper.advance(dt); seen.push(dt); };
  for (const now of [100, 116, 113, NaN, Infinity, -1, 132]) engine.frame(scene, camera, now, update);
  assert.deepEqual(seen, [0, 0.016, 0, 0, 0, 0, 0.016]);
  assert.equal(engine.clock.time, 0.032);
  assert.equal(engine.stats.frameMs, 16);
});

test('invalid fixed steps fail before the renderer starts', async () => {
  for (const fixedDt of [NaN, Infinity, -0.5, '0.5', null]) {
    const fake = createFakeGl(), canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
    await assert.rejects(createEngine(canvas, { backend: 'webgl2', fixedDt: fixedDt as number }), EngineError);
    assert.equal(fake.live.size, 0);
  }
});
