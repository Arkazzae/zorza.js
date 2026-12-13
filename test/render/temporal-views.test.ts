// Exercise both renderer paths including real camera state and lazy post resources on the fake devices.
// examples/flight-check/?native=1 probes resolved pixels on hardware.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

function content(): SceneContent {
  return {
    textures: [{ usage: 'baseColor', target: { width: 65, height: 33 } }],
    meshes: [buildMesh({ name: 'triangle', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] })],
    materials: [{ unlit: true }, { unlit: true, baseColorTexture: 0 }],
  };
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ' temporal views isolate resets, raster sizes and single-camera stats', async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = fake?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    try {
      const scene = await engine.createScene(content());
      const camera = engine.createCamera(), portal = engine.createCamera();
      const mover = scene.spawn(0, { visibility: 1 });
      scene.spawn(0, { visibility: 2, materials: [1] });
      const parked = engine.stats.taa;
      const bytes = () => [engine.stats.bufferBytes, engine.stats.textureBytes, engine.stats.targetBytes];
      const ordinary = await engine.prepareViews(scene, [{ camera, mask: 1 }]);
      engine.frameViews(scene, ordinary, 0);
      assert.equal(ordinary.temporal(0), null);
      const baseline = bytes();
      for (const temporalScale of [NaN, Infinity, 0, 0.499, 1.01]) {
        await assert.rejects(engine.prepareViews(scene, [{ camera, destination: 0, mask: 1, temporalScale }]), /temporalScale/);
      }
      await assert.rejects(engine.prepareViews(scene, [{ camera, temporalScale: 0.5 }]), /temporalScale/);
      assert.deepEqual(bytes(), baseline);

      const views = await engine.prepareViews(scene, [
        { camera: portal, destination: 0, mask: 1, temporalScale: 0.5 },
        { camera, mask: 2, temporalScale: 1 },
      ]);
      assert.throws(() => views.temporal(2), /out of range/);
      const source = views.temporal(0)!, front = views.temporal(1)!;
      const age = () => [source.historyFrames, front.historyFrames];
      engine.frameViews(scene, views, 16);
      assert.deepEqual(age(), [0, 0]);
      assert.deepEqual([source.renderWidth, source.renderHeight], [33, 17]);
      assert.deepEqual([front.renderWidth, front.renderHeight], [canvas.width, canvas.height]);
      assert.ok(source.jitterY && front.jitterY);
      const warm = bytes();
      scene.setPosition(mover, 0.2, 0, 0);
      engine.frameViews(scene, views, 32);
      assert.deepEqual(age(), [1, 1]);
      views.cut(0);
      engine.frameViews(scene, views, 48);
      assert.deepEqual(age(), [0, 2]);
      assert.notEqual(source.jitterX, front.jitterX);
      assert.deepEqual(bytes(), warm);
      assert.equal(engine.stats.taa, parked);
      assert.equal(parked.historyFrames, 0);

      engine.resize(80, 52, 1);
      engine.frameViews(scene, views, 64);
      assert.deepEqual(age(), [1, 0]);
      assert.deepEqual([front.renderWidth, front.renderHeight], [80, 52]);
      engine.frameViews(scene, views, 80);
      assert.deepEqual(age(), [2, 1]);
      // Alternate lists. Previous transforms have advanced without these two cameras.
      engine.frameViews(scene, ordinary, 96);
      engine.frameViews(scene, views, 112);
      assert.deepEqual(age(), [0, 0]);
      portal.fovY *= 0.8;
      engine.frameViews(scene, views, 120);
      assert.deepEqual(age(), [0, 1]);
      views.release(); views.release();
      const after = bytes();
      for (const temporalScale of [0.5, 0.75, 1]) {
        const again = await engine.prepareViews(scene, [{ camera, destination: 0, mask: 1, temporalScale }]);
        engine.frameViews(scene, again, 128 + 16 * temporalScale);
        assert.equal(again.temporal(0)!.renderWidth, Math.round(65 * temporalScale));
        again.release();
        assert.deepEqual(bytes(), after);
      }
      assert.equal(engine.stats.gpuErrors, 0);
      assert.equal(engine.stats.lateCompiles, 0);
      scene.destroy();
      assert.equal(ordinary.released, true);
    } finally {
      engine.destroy(); fake?.restore();
    }
  });
}

test('WebGL 2 rejects temporal views before allocating floating-point histories without the extension', async () => {
  const engine = await createEngine(new FakeCanvas(createFakeGl({ extensions: [] }).gl, 64, 48).canvas, { backend: 'webgl2' });
  try {
    const scene = await engine.createScene({ ...content(), textures: [], materials: [{ unlit: true }] });
    await assert.rejects(engine.prepareViews(scene, [{ camera: engine.createCamera(), temporalScale: 1 }]), /EXT_color_buffer_float/);
    scene.destroy();
  } finally { engine.destroy(); }
});
