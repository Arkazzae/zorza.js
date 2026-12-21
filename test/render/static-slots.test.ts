// Statics a renderer spawns into the dynamic set (every static on WebGL 2, glass statics on WebGPU) take slots of
// their own, not the game's: SceneOptions.maxInstances, Scene.maxInstances, instancesAlive and the handle split are
// the same on both backends, unless so many statics would take over half the game's maximum that the handle widens.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { createDynamicSetOn } from '../../src/render/dynamic-draws.ts';
import { MAX_HANDLE_SLOTS } from '../../src/core/handle.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });

/** Three statics: on WebGPU the glass ones are spawned (when the renderer draws glass), on WebGL 2 all three. */
const content = (glass: boolean): SceneContent => ({
  meshes: [panel],
  materials: [{ name: 'grey' }, glass ? { name: 'pane', glass: { transmission: 1 } } : { name: 'white' }],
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
  for (let i = 0; i < 4; i++) scene.add('panel');
  assert.equal(scene.instancesAlive, 4);
  assert.throws(() => scene.add('panel'), (e: unknown) => e instanceof EngineError && /spawn: more than 4 dynamic instances/.test(e.message));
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

// maxInstances 4 has a handle of 3 slot bits, 7 slots. Five statics leave the game 2 of its 4; six would leave 1,
// less than half, so the handle takes the bits for 4 + 6 = 10 slots and the game keeps all 4.
for (const backend of ['webgl2', 'webgpu'] as const) test(`${backend}: statics that would take most of the game's slots get handle bits of their own`, async () => {
  const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
  const gpu = gl === null ? installFakeWebGpu() : null;
  try {
    const engine = gpu === null ? await createEngine(new FakeCanvas(gl!.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' })
      : await createEngine(gpu.canvas, { tier: 'high' });
    // Glass panes are spawned into the dynamic set by both renderers.
    const panes = (count: number): SceneContent => ({
      ...content(true), statics: Array.from({ length: count }, (_, i) => ({ mesh: 0, position: [i % 300, 0, -Math.floor(i / 300)], materials: [1] })),
    });
    const bare = await engine.createScene({ meshes: [panel] });
    const check = async (count: number, maxInstances: number | undefined, most: number): Promise<void> => {
      const scene = await engine.createScene(panes(count), maxInstances === undefined ? { mergeStatics: false } : { mergeStatics: false, maxInstances });
      assert.equal(scene.internal.dynamic.reserved, count);
      assert.equal(scene.maxInstances, most, `${count} statics, maxInstances ${maxInstances}`);
      for (let i = 0; i < Math.min(most, 8); i++) scene.add('panel');
      if (most <= 8) assert.throws(() => scene.add('panel'), new RegExp(`spawn: more than ${most} dynamic instances`));
      scene.destroy();
    };
    await check(5, 4, 2);
    await check(6, 4, 4);
    await check(20, 4, 4);
    // The default maximum, with more statics than its 65 535 slots.
    await check(70_000, undefined, bare.maxInstances);
    engine.destroy();
    assert.deepEqual((gl ?? gpu!).misuse, []);
  } finally {
    gpu?.restore();
  }
});

test('statics beyond what a handle can name are refused by name', () => {
  assert.throws(() => createDynamicSetOn(() => assert.fail('no storage is made'), 1, 1, 65535, null, null, MAX_HANDLE_SLOTS),
    /createScene: 16777215 static instances; a scene holds 16777214/);
});
