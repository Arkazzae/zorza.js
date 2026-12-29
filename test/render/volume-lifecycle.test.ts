import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine } from '../../src/engine.ts';
import { addVolume } from '../../src/scene/add-volume.ts';
import type { VolumeDesc } from '../../src/render/volume-fields.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const content = { meshes: [buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] })] };
const volume: VolumeDesc = {
  size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [1, 1, 1],
  medium: { scattering: [0, 0, 0], extinction: 0.5 }, density: new Uint8Array(8).fill(200),
};

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: volume descriptions require a medium and retained volumes reject writes after teardown`, async t => {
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
    const scene = await engine.createScene(content, { volumes: { smoke: volume } });
    const retained = scene.volumes;
    const smoke = retained.smoke;
    assert.ok(smoke === scene.volumes[0]);
    assert.throws(() => scene.volumes[1].write(new Uint8Array(8)), EngineError);
    smoke.write(new Uint8Array(8));
    smoke.write(new Uint8Array(1), { x: 0, y: 0, z: 0, width: 1, height: 1, depth: 1 });
    smoke.set({ position: [1, 0, 0], halfSize: [1, 1, 1] });
    smoke.position.y = 2;
    smoke.rotation = [0, 2, 0, 0];
    assert.throws(() => smoke.set({ position: [2, 3, 4], rotation: [0, 0, 0, 0] }), EngineError);
    assert.deepEqual(Array.from(smoke.position), [1, 2, 0]);
    assert.deepEqual(smoke.rotation, [0, 1, 0, 0]);
    smoke.medium = volume.medium;
    scene.destroy();
    assert.throws(() => smoke.write(new Uint8Array(8)), EngineError);
    assert.throws(() => { smoke.position.x = 4; }, EngineError);
    assert.equal(smoke.position.x, 1);
    assert.throws(() => retained.smoke.rotation, EngineError);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
    assert.equal(fake.live.size, 0);
  });
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: a box keeps one handle and one position through addVolume`, async t => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = gpu === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'medium' });
    t.after(() => { engine.destroy(); gpu?.restore(); });
    if (gpu !== null) (gpu.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
    const scene = await engine.createScene(content, { volumes: { smoke: volume } });
    const kept = scene.volumes.smoke;
    await addVolume(scene, { ...volume, position: [5, 0, 0], name: 'second' });
    assert.ok(scene.volumes.smoke === kept);
    kept.position.set(7, 8, 9);
    assert.deepEqual(Array.from(scene.volumes.smoke.position), [7, 8, 9]);
    scene.volumes.smoke.position.x = 1;
    assert.deepEqual(Array.from(kept.position), [1, 8, 9]);
  });
}

test('webgl2: addVolume leaves no volume framebuffer of the camera views behind', async t => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const gl = fake.gl as unknown as Record<string, (o?: object) => object>;
  const live = new Set<object>();
  const create = gl.createFramebuffer, remove = gl.deleteFramebuffer;
  gl.createFramebuffer = () => { const f = create(); live.add(f); return f; };
  gl.deleteFramebuffer = f => { live.delete(f!); return remove(f); };
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  t.after(() => engine.destroy());
  const scene = await engine.createScene(content, { reserveVolumes: true, volumes: [volume] });
  const camera = engine.createCamera();
  const views = await engine.prepareViews(scene, [0, 32].map(x => ({ camera, rect: { x, y: 0, width: 32, height: 48 } })));
  engine.frameViews(scene, views, 16);
  const held: number[] = [];
  for (let i = 0; i < 4; i++) {
    await addVolume(scene, volume);
    engine.frameViews(scene, views, 32 + i * 16);
    held.push(live.size);
  }
  assert.deepEqual(held, held.map(() => held[0]));
  views.release();
  assert.deepEqual(fake.misuse, []);
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: volumes receive lamp shadows the scene asked for when the engine keeps none`, async t => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = gpu === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high', knobs: { shadowCasters: 0 } });
    t.after(() => { engine.destroy(); gpu?.restore(); });
    if (gpu !== null) (gpu.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
    const scene = await engine.createScene({ ...content, lights: [{ kind: 'point', position: [0, 2, 0], range: 6, castShadows: true }] },
      { shadowCasters: 2, volumes: [{ ...volume, localLights: true }] });
    assert.equal(scene.volumeCaps!.localLightShadows, true);
  });
}
