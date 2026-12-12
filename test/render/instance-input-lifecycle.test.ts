import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const triangle = buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
const content = { meshes: [triangle] };

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: malformed instance components cannot change live records or poison later frames`, async t => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = gpu === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend });
    t.after(() => { engine.destroy(); gpu?.restore(); });
    const scene = await engine.createScene(content);
    const h = scene.spawn(0);
    const camera = engine.createCamera();
    engine.frame(scene, camera, 0);

    const dyn = scene.internal.dynamic, first = scene.slotOf(h) * 8;
    const transform = scene.transforms.slice(first, first + 8);
    const records = dyn.records.slice();
    const writes = [
      (handle: number) => scene.setPosition(handle, NaN, 0, 0),
      (handle: number) => scene.setPosition(handle, 1, 2 ** 128 - 2 ** 103, 3),
      (handle: number) => scene.setPosition(handle, 1, 2, -(2 ** 128 - 2 ** 103)),
      (handle: number) => scene.setPosition(handle, 1, '2' as unknown as number, 3),
      (handle: number) => scene.setTransform(handle, 1, 2, NaN, 0, 0, 0, 1, 1),
      (handle: number) => scene.setTransform(handle, { position: [1, Number.MAX_VALUE, 0] }),
      (handle: number) => scene.setTransformAxes(handle, 1, 2, 3, 0, NaN, 0, 1, 1, 1, 1),
      (handle: number) => scene.setTransformAxes(handle, 1, 2, 3, 0, 0, 0, 1, 1, 2, 3),
      (handle: number) => scene.setScale(handle, Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE),
      (handle: number) => scene.setTint(handle, 1, NaN, 1, 1),
      (handle: number) => scene.setTint(handle, 1, 1, 1, undefined as unknown as number),
      (handle: number) => scene.setUser(handle, 0, Infinity, 0),
      (handle: number) => scene.setUvTransform(handle, Number.MAX_VALUE, 1, 0, 0),
    ];
    for (const write of writes) assert.throws(() => write(h), EngineError);
    assert.deepEqual(scene.transforms.slice(first, first + 8), transform);
    assert.deepEqual(dyn.records, records);
    assert.equal(dyn.user, null);
    assert.equal(dyn.uvx, null);
    engine.frame(scene, camera, 16);
    engine.frame(scene, camera, 32);
    assert.deepEqual((gpu ?? gl!).misuse, []);

    const largestFiniteFloat32 = 2 ** 128 - 2 ** 104;
    scene.setPosition(h, largestFiniteFloat32, -largestFiniteFloat32, -0);
    assert.deepEqual(scene.transforms.slice(first, first + 3), Float32Array.of(largestFiniteFloat32, -largestFiniteFloat32, -0));

    scene.despawn(h);
    for (const write of writes) write(h);
    engine.frame(scene, camera, 48);
  });
}
