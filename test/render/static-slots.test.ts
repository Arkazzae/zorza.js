// Statics a renderer spawns into the dynamic set (every static on WebGL 2, glass statics on WebGPU) take slots of
// their own, not the game's: SceneOptions.maxInstances, Scene.maxInstances, instancesAlive and the handle split are
// the same on both backends whatever the statics are.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });

/** Three statics: on WebGPU the glass ones are spawned (when the renderer draws glass), on WebGL 2 all three. */
const content = (glass: boolean): SceneContent => ({
  meshes: [panel],
  materials: [{ name: 'grey' }, glass ? { name: 'pane', glass: { transmissionFactor: 1 } } : { name: 'white' }],
  statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 0, position: [2, 0, 0], materials: [1] }, { mesh: 0, position: [4, 0, 0], materials: [1] }],
});

async function check(engine: Engine, glass: boolean, reserved: number): Promise<void> {
  const scene = await engine.createScene(content(glass), { maxInstances: 4, dynamicCapacity: 2 });
  assert.equal(scene.internal.dynamic.reserved, reserved, 'the statics the renderer spawned');
  assert.equal(scene.maxInstances, 4);
  assert.equal(scene.instancesAlive, 0, 'statics are not the game\'s instances');
  // The handle split is the game's maximum: 4 instances take 3 slot bits, as on a scene without statics.
  const bare = await engine.createScene({ meshes: [panel] }, { maxInstances: 4 });
  assert.equal(scene.generationLimit, bare.generationLimit);
  bare.destroy();
  for (let i = 0; i < 4; i++) scene.spawn('panel');
  assert.equal(scene.instancesAlive, 4);
  assert.throws(() => scene.spawn('panel'), (e: unknown) => e instanceof EngineError && /spawn: more than 4 dynamic instances/.test(e.message));
  scene.destroy();
}

test('webgl2: every static is spawned in slots of its own; the game keeps its maxInstances', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
  await check(engine, false, 3);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgpu: glass statics are spawned in slots of their own; the game keeps its maxInstances', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    await check(engine, true, 2);
    await check(engine, false, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
