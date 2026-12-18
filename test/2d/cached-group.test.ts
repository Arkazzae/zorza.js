import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addCachedGroup, createEngine2D } from '../../src/2d/index.ts';
import { createGroupLayer } from '../../src/2d/group-layer.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

for (const backend of ['webgl2', 'webgpu'] as const) {
  for (const text of [false, true]) test(backend + ' cached group tracks visible content and writes, text=' + text, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const fake = createFakeGl(), { gl } = fake;
    Object.assign(gl, { getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }) });
    const canvas = gpu?.canvas ?? new FakeCanvas(gl, 64, 48).canvas;
    try {
      const engine = await createEngine2D(canvas, { backend, transparent: true, text });
      const texture = engine.createTexture({ width: 2, height: 2 });
      const unused = engine.createTexture({ width: 2, height: 2 });
      const before = engine.stats.targetBytes;
      const layer = createGroupLayer(engine, { width: 32, height: 16 });
      await layer.ready;
      assert.equal(engine.stats.targetBytes - before, 32 * 16 * 8);
      const child = layer.group.addGroup().addSprite({ texture });
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      child.x = 5;
      if (backend === 'webgl2') {
        const upload = gl.bufferSubData;
        gl.bufferSubData = () => { throw new Error('injected panel write failure'); };
        try { assert.throws(() => layer.update(), /injected panel write failure/); }
        finally { gl.bufferSubData = upload; }
        fake.calls.length = 0;
      }
      assert.equal(layer.update(), true);
      if (backend === 'webgl2') assert.equal(fake.named('bufferSubData').length, 1);
      assert.equal(layer.update(), false);
      engine.writeTexture(unused, new Uint8Array(16));
      assert.equal(layer.update(), false);
      engine.writeTexture(texture, new Uint8Array(16));
      assert.equal(layer.update(), true);
      engine.writeTextureRegion(texture, { x: 0, y: 1, width: 1, height: 1 }, new Uint8Array(4));
      assert.equal(layer.update(), true);
      child.texture = unused;
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      engine.writeTexture(texture, new Uint8Array(16));
      assert.equal(layer.update(), false);
      engine.writeTexture(unused, new Uint8Array(16));
      assert.equal(layer.update(), true);
      child.x = 40;
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      child.x = 5;
      assert.equal(layer.update(), true);
      child.remove();
      assert.equal(layer.update(), true);
      engine.writeTexture(texture, new Uint8Array(16));
      assert.equal(layer.update(), false);
      layer.invalidate();
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      const camera = engine.createCamera();
      const feed = engine.createRenderTarget(4, 4);
      const producer = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
      await producer.ready;
      layer.group.addSprite({ texture: feed });
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      engine.render(producer, camera, feed);
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      engine.resizeRenderTarget(feed, 8, 8);
      assert.equal(layer.update(), true);
      assert.equal(layer.update(), false);
      layer.remove();
      engine.destroyTexture(feed);
      producer.destroy();
      assert.equal(engine.stats.targetBytes, before);
      const scene = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
      const panel = addCachedGroup(scene, { width: 32, height: 16 });
      const icon = panel.group.addSprite({ texture });
      await Promise.all([scene.ready, panel.ready]);
      engine.render(scene, camera);
      const bytes = engine.stats.targetBytes;
      assert.throws(() => addCachedGroup(scene, { width: 32, height: 16 }));
      assert.equal(engine.stats.targetBytes, bytes);
      panel.group.remove();
      panel.remove();
      assert.equal(panel.sprite.alive || icon.alive, false);
      assert.equal(engine.stats.targetBytes, bytes - 32 * 16 * 8);
      const second = addCachedGroup(scene, { width: 32, height: 16 });
      second.sprite.remove();
      assert.equal(second.group.alive, false);
      assert.equal(engine.stats.targetBytes, bytes - 32 * 16 * 8);
      const third = addCachedGroup(scene, { width: 32, height: 16 });
      scene.destroy();
      assert.equal(third.group.alive, false);
      assert.equal(engine.stats.targetBytes, bytes - 32 * 16 * 8);
      engine.destroyTexture(texture);
      engine.destroy();
    } finally { gpu?.restore(); }
  });
}
