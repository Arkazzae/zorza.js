import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine } from '../../src/engine.ts';
import type { VolumeDesc } from '../../src/render/volume-fields.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const content = { meshes: [buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] })] };
const volume: VolumeDesc = {
  size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [1, 1, 1],
  medium: { scattering: [0, 0, 0], extinction: 0.5 }, density: new Uint8Array(8).fill(200),
};

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: volume descriptions require a medium and destroyed scenes ignore volume writes`, async t => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = gpu === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const fake = gpu ?? gl!;
    const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'medium' });
    t.after(() => { engine.destroy(); gpu?.restore(); });
    if (gpu !== null) (gpu.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
    (await engine.createScene(content, { volumes: [volume] })).destroy();
    const before = fake.live.size;
    const { medium: _medium, ...missingMedium } = volume;
    await assert.rejects(engine.createScene(content, { volumes: [missingMedium as VolumeDesc] }), { name: 'EngineError', message: /volume medium/ });
    assert.equal(fake.live.size, before);
    for (const localLightSteps of [0, 65, 1.5, NaN, Infinity]) {
      await assert.rejects(engine.createScene(content, { volumes: [{ ...volume, localLights: true, localLightSteps }] }), /localLightSteps.*integer/);
      assert.equal(fake.live.size, before);
    }
    await assert.rejects(engine.createScene(content, { volumes: [{ ...volume, localLightSteps: 16 }] }), /requires localLights/);
    assert.equal(fake.live.size, before);
    const scene = await engine.createScene(content, { volumes: [volume] });
    assert.throws(() => scene.writeVolume(1, new Uint8Array(8)), EngineError);
    scene.destroy();
    scene.writeVolume(0, new Uint8Array(8));
    scene.writeVolumeRegion(0, new Uint8Array(1), { x: 0, y: 0, z: 0, width: 1, height: 1, depth: 1 });
    scene.setVolumePose(0, { position: [1, 0, 0], halfSize: [1, 1, 1] });
    scene.setVolumeMedium(0, volume.medium);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
    assert.equal(fake.live.size, 0);
  });
}
