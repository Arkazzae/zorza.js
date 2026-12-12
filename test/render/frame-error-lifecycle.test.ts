import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const triangle = buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
const content = { meshes: [triangle], statics: [{ mesh: 0 }] };

for (const backend of ['webgl2', 'webgpu'] as const) {
  for (const views of [false, true]) {
    for (const destroyEngine of [false, true]) {
      test(`${backend}: ${views ? 'view list' : 'frame'} stops when onError destroys the ${destroyEngine ? 'engine' : 'scene'}`, async t => {
        const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
        const gl = gpu === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
        const fake = gpu ?? gl!;
        let engine!: Engine, scene!: Scene;
        const errors: string[] = [];
        engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, {
          backend, onError: message => {
            errors.push(message);
            if (destroyEngine) engine.destroy();
            else scene.destroy();
          },
        });
        t.after(() => { engine.destroy(); gpu?.restore(); });
        scene = await engine.createScene(content);
        const camera = engine.createCamera(), right = engine.createCamera();
        const list = views ? await engine.prepareViews(scene, [
          { camera, rect: { x: 0, y: 0, width: 32, height: 48 } },
          { camera: right, rect: { x: 32, y: 0, width: 32, height: 48 } },
        ]) : null;
        if (list === null) engine.frame(scene, camera, 0);
        else engine.frameViews(scene, list, 0);
        const before = gpu?.submits ?? gl!.named('drawArrays').length;
        scene.ambient.intensity = -1;
        if (list === null) engine.frame(scene, camera, 16);
        else engine.frameViews(scene, list, 16);
        assert.equal(scene.destroyed, true);
        assert.equal(engine.destroyed, destroyEngine);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /ambient/);
        assert.equal(gpu?.submits ?? gl!.named('drawArrays').length, before);
        assert.deepEqual(fake.misuse, []);
        engine.destroy();
        assert.equal(fake.live.size, 0);
      });
    }
  }
}

for (const problem of ['post setting', 'framebuffer'] as const) {
  test(`WebGL 2: onError can destroy the engine during a ${problem} report`, async t => {
    const fake = createFakeGl();
    const messages: string[] = [];
    let engine!: Engine;
    engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, {
      backend: 'webgl2', onError: message => { messages.push(message); engine.destroy(); },
    });
    t.after(() => engine.destroy());
    const scene = await engine.createScene(content);
    if (problem === 'post setting') {
      engine.post.bloom = 0.5;
      engine.post.taa = true;
    } else {
      fake.gl.checkFramebufferStatus = () => fake.gl.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
    }
    const before = fake.named('drawArrays').length;
    engine.frame(scene, engine.createCamera(), 0);
    assert.deepEqual(fake.misuse, []);
    assert.equal(messages.length, 1);
    assert.match(messages[0], problem === 'post setting' ? /bloom/ : /scene target.*incomplete/);
    assert.equal(fake.named('drawArrays').length, before);
    assert.equal(fake.live.size, 0);
  });
}
