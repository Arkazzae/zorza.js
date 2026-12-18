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
    const h = scene.add(0);
    const camera = engine.createCamera();
    engine.frame(scene, camera, 0);

    const dyn = scene.internal.dynamic, first = h.slot * 8;
    const transform = scene.transforms.slice(first, first + 8);
    const records = dyn.records.slice();
    const writes = [
      (handle: typeof h) => handle.position.set(NaN, 0, 0),
      (handle: typeof h) => handle.position.set(1, 2 ** 128 - 2 ** 103, 3),
      (handle: typeof h) => handle.position.set(1, 2, -(2 ** 128 - 2 ** 103)),
      (handle: typeof h) => handle.position.set(1, '2' as unknown as number, 3),
      (handle: typeof h) => handle.position.set(1, 2, NaN),
      (handle: typeof h) => handle.position.y = Number.MAX_VALUE,
      (handle: typeof h) => handle.quaternion.set(0, NaN, 0, 1),
      (handle: typeof h) => handle.scale = [1, 2, 3],
      (handle: typeof h) => handle.scale.set(Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE),
      (handle: typeof h) => handle.tint = [1, NaN, 1, 1],
      (handle: typeof h) => handle.tint = [1, 1, 1, undefined as unknown as number],
      (handle: typeof h) => handle.user.set(0, Infinity, 0),
      (handle: typeof h) => handle.uvScale.set(Number.MAX_VALUE, 1),
      (handle: typeof h) => handle.uvOffset.x = -Number.MAX_VALUE,
      (handle: typeof h) => handle.uvScale.y = Number.MAX_VALUE,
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
    h.position.set(largestFiniteFloat32, -largestFiniteFloat32, -0);
    assert.deepEqual(scene.transforms.slice(first, first + 3), Float32Array.of(largestFiniteFloat32, -largestFiniteFloat32, -0));

    h.remove();
    for (const write of writes) assert.throws(() => write(h), EngineError);
    assert.throws(() => h.position.set(1, 2, 3), /removed/);
    engine.frame(scene, camera, 48);
  });
}
