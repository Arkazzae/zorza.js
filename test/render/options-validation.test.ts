import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, type EngineOptions, type SceneOptions } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const triangle = buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
const content = { meshes: [triangle] };

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: malformed options are reported as engine errors before GPU work`, async t => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = gpu === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const fake = gpu ?? gl!;
    const makeCanvas = () => gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas;
    t.after(() => gpu?.restore());
    const badEngine = [
      { backend, tier: 'High' }, { backend, tier: 'constructor' }, { backend, tier: null },
      { backend, onError: 'console' }, { backend, onError: null }, null,
    ];
    for (const options of badEngine) {
      await assert.rejects(createEngine(makeCanvas(), options as EngineOptions), EngineError, JSON.stringify(options));
      assert.equal(fake.live.size, 0);
    }

    const engine = await createEngine(makeCanvas(), { backend });
    t.after(() => engine.destroy());
    const badScene = [
      { dynamicCapacity: NaN }, { dynamicCapacity: -1 }, { maxInstances: 0 }, { maxInstances: 2.5 }, { maxInstances: 1 << 24 },
      { maxLights: NaN }, { maxLights: 1.5 }, { jointCapacity: NaN }, { jointCapacity: -1 }, { lightCulling: 'foo' },
      { lightCulling: null }, null,
    ];
    const before = fake.live.size;
    for (const options of badScene) {
      await assert.rejects(engine.createScene(content, options as SceneOptions), EngineError, JSON.stringify(options));
      assert.equal(fake.live.size, before);
    }
    const scene = await engine.createScene(content);
    assert.throws(() => { (scene as { lightCulling: string }).lightCulling = 'clusterd'; }, EngineError);
    assert.equal(scene.lightCulling, 'auto');
    scene.lightCulling = 'flat';
    assert.equal(scene.lightCulling, 'flat');
  });
}
